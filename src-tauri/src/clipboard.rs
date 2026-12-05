//! 剪贴板历史（P0）。
//!
//! 三件事：**采集**（Windows 剪贴板 → 归一化成一条记录）、**落库**（自己的 SQLite
//! 文件）、**给前端用**（命令 + `clipboard:new` 事件）。
//!
//! 设计上刻意与 TieZ（`jimuzhe/tiez-clipboard`，GPL-3.0）保持「同技术、同表结构语义、
//! 不同文件」：表名/列名对齐它的 `clipboard_history`，方便以后做**只读导入/导出**；
//! 但我们写自己的 `clipboard.db`，绝不与它的库共用同一文件（两边同时写会锁冲突，
//! 而且它的迁移版本会把我们的行结构改掉）。
//!
//! 采集判定顺序（与 TieZ 的 `capture_clipboard_snapshot` 一致）：先是文件/文件夹
//! （`CF_HDROP`），其次富文本（`HTML Format`），再次纯文本（`CF_UNICODETEXT`），
//! 最后才是图片（`CF_DIB`）。图片只在前三者都没有时才记 —— 浏览器「复制图片」
//! 往往同时带 `HTML Format` 和一行 alt 文本，这时更合理的是记富文本而不是一张图。
//!
//! 轮询用 `GetClipboardSequenceNumber()`（廉价、无需建消息窗口）：序号没变就什么都不做。

use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder,
};
// 键盘钩子的回调签名（HookProc）用的是 Foundation 里的裸类型。
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};

// `dimensions()` 来自这个 trait（image 0.25 把 DynamicImage 的宽高查询放在 trait 上）。
use image::GenericImageView;

/// 单条文本上限：再大就不是「复制一段字」而是搬数据集了，跳过免得库被撑爆。
const MAX_TEXT_BYTES: usize = 512 * 1024;
/// 富文本上限：CF_HTML 常见几 KB，Word/浏览器有时带整页样式。
const MAX_HTML_BYTES: usize = 1024 * 1024;
/// 一次复制的文件数上限。
const MAX_FILES: usize = 200;
/// 预览行字符上限。
const PREVIEW_CHARS: usize = 160;
/// 轮询间隔（ms）。
const POLL_MS: u64 = 250;

const CF_TEXT: u32 = 1;
const CF_DIB: u32 = 8;
const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;
const CF_DIBV5: u32 = 17;

static DB: OnceLock<Mutex<Connection>> = OnceLock::new();
static CONFIG: OnceLock<Mutex<Config>> = OnceLock::new();
static ATTACH_DIR: OnceLock<PathBuf> = OnceLock::new();
static DB_PATH: OnceLock<PathBuf> = OnceLock::new();

/// 记录哪些、去不去重 —— 由前端设置页下发（`clipboard_configure`）。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub enabled: bool,
    pub capture_files: bool,
    pub capture_rich_text: bool,
    pub dedupe: bool,
    pub ignore_password_managers: bool,
    pub exclude_apps: Vec<String>,
    /// Win+V 双向开关：吞掉系统的 Win+V，改成「打开 / 收起剪贴板页」。
    /// 默认关闭 —— 打开后 Windows 自带的剪贴板历史（Win+V）就不弹了。
    pub win_v_shortcut: bool,
    /// Ctrl+Space：Win+V 没被接管时的替代键（也顺便给不想动系统 Win+V 的人用）。
    /// 默认开启；它由同一个键盘钩子处理，不需要管理员权限。
    pub ctrl_space_shortcut: bool,
    /// 用户自定义的打开快捷键（Tauri 的 accelerator 写法，例如 `Ctrl+Shift+V`）。
    pub hook_accelerator: String,
    /// 持久化存储：关掉后只保留本次运行期间的记录（退出即清空）。
    pub persistent: bool,
    /// 存储上限（条数）。0 = 不限；前端限制到 99999。
    /// 超出时从最旧的**未置顶**条目开始删（置顶条目永远保留）。
    pub max_entries: i64,
    /// 重复内容合并：同一内容再次复制时不再新增一条，而是把旧记录挪到最前。
    /// 取代旧的 `dedupe`（那个只合并「连续两次」）。
    pub merge_duplicates: bool,
    /// 粘贴后自动删除（置顶条目不受影响）。
    pub delete_after_paste: bool,
    /// 粘贴后置顶到第一条。
    pub pin_after_paste: bool,
    /// 系统里 Ctrl+C 复制（被采集进历史）时也弹提示。
    /// 默认关闭 —— 打开后每次外部复制都会弹一下，属于打扰型选项。
    pub notify_copy: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            // 默认**关闭**：这是隐私敏感能力，且真源是前端的设置。
            // 前端在岛挂载时把磁盘里的设置下发过来，没下发就不采集 ——
            // 防止「前端还没起来 / 崩溃后重启」时先偷偷记一堆。
            enabled: false,
            capture_files: true,
            capture_rich_text: true,
            dedupe: true,
            ignore_password_managers: true,
            exclude_apps: Vec::new(),
            win_v_shortcut: false,
            ctrl_space_shortcut: true,
            hook_accelerator: "Ctrl+Space".to_string(),
            persistent: true,
            max_entries: 0,
            merge_duplicates: true,
            delete_after_paste: false,
            pin_after_paste: false,
            notify_copy: false,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: i64,
    /// `text` / `rich_text` / `image` / `file`
    pub kind: String,
    pub content: String,
    pub preview: String,
    pub html: Option<String>,
    pub source_app: String,
    pub source_path: Option<String>,
    pub timestamp: i64,
    pub pinned: bool,
    pub size_bytes: u64,
    /// 图片条目的绝对路径（库里只存相对附件名）。
    pub image_path: Option<String>,
    /// 用户打的标签（库里是 TieZ 同款 JSON 数组文本）。
    pub tags: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub total: i64,
    pub text: i64,
    pub rich_text: i64,
    pub image: i64,
    pub file: i64,
    pub attachment_bytes: u64,
    pub db_path: String,
}

/// 采集结果：要么是一条记录，要么明确「跳过」（被排除的应用、空内容、不认识的格式）。
enum Capture {
    Entry(Captured, SourceApp),
    Skip,
}

struct Captured {
    kind: &'static str,
    content: String,
    html: Option<String>,
    preview: String,
}

#[derive(Default, Clone)]
struct SourceApp {
    /// 进程名（带扩展名），如 `QQ.exe`；取不到时为空。
    app: String,
    path: Option<String>,
    title: Option<String>,
}

// ---------------------------------------------------------------------------
// 数据库
// ---------------------------------------------------------------------------

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 语义与 TieZ 的 `init_db` 对齐：WAL + 不 fsync 每次提交 + 5s 忙等。
/// 剪贴板写入是「一次一条、随时可能来」，WAL 能让读（设置页列历史）不被写卡住。
fn tune_conn(conn: &Connection) -> rusqlite::Result<()> {
    conn.busy_timeout(Duration::from_millis(5000))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;",
    )?;
    Ok(())
}

/// 建表。列名与 TieZ 的 `clipboard_history` 保持一致（多出来的列先建好，省得以后
/// 做导入/导出时再补迁移）。
fn ensure_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS clipboard_history (
            id INTEGER PRIMARY KEY,
            content_type TEXT NOT NULL,
            content TEXT NOT NULL,
            html_content TEXT,
            source_app TEXT NOT NULL,
            source_app_path TEXT,
            timestamp INTEGER NOT NULL,
            preview TEXT NOT NULL,
            is_pinned INTEGER NOT NULL DEFAULT 0,
            content_hash INTEGER NOT NULL DEFAULT 0,
            tags TEXT NOT NULL DEFAULT '[]',
            note TEXT NOT NULL DEFAULT '',
            use_count INTEGER NOT NULL DEFAULT 0,
            last_used_at INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT 0,
            sort_at INTEGER NOT NULL DEFAULT 0,
            is_external INTEGER NOT NULL DEFAULT 0,
            pinned_order INTEGER NOT NULL DEFAULT 0,
            tags_updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        -- 标签库：与 TieZ 同名的 saved_tags 表。条目上的标签仍存在
        -- clipboard_history.tags（JSON 数组文本），这张表只记「有这个标签」与颜色。
        CREATE TABLE IF NOT EXISTS saved_tags (
            name TEXT PRIMARY KEY,
            color TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_clipboard_history_timestamp
            ON clipboard_history (timestamp);",
    )?;

    // 老库补列：`CREATE TABLE IF NOT EXISTS` 不会给已存在的表加列，
    // 而 INSERT 里已经写了 `tags_updated_at` —— 不补列的话「新增条目」会直接报
    // `no such column: tags_updated_at`（用户实测就是这个现象）。
    // 顺序很重要：索引要用到 content_hash / sort_at，必须**先补列再建索引**，
    // 否则老库上建索引会失败、整个初始化返回错误、剪贴板功能直接不可用。
    ensure_column(conn, "clipboard_history", "tags_updated_at", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(conn, "clipboard_history", "tags", "TEXT NOT NULL DEFAULT '[]'")?;
    ensure_column(conn, "clipboard_history", "note", "TEXT NOT NULL DEFAULT ''")?;
    ensure_column(conn, "clipboard_history", "created_at", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(conn, "clipboard_history", "sort_at", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(conn, "clipboard_history", "source_app_path", "TEXT")?;
    ensure_column(conn, "clipboard_history", "content_hash", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(conn, "clipboard_history", "html_content", "TEXT")?;
    ensure_column(conn, "clipboard_history", "is_pinned", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(conn, "clipboard_history", "use_count", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(conn, "clipboard_history", "pinned_order", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(conn, "clipboard_history", "is_external", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(conn, "clipboard_history", "last_used_at", "INTEGER NOT NULL DEFAULT 0")?;

    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_clipboard_history_type_hash
            ON clipboard_history (content_type, content_hash);
        CREATE INDEX IF NOT EXISTS idx_clipboard_history_sort
            ON clipboard_history (sort_at DESC, id DESC);",
    )?;
    Ok(())
}

/// 给已存在的表补一列（存在就什么也不做）。
fn ensure_column(conn: &Connection, table: &str, column: &str, decl: &str) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let exists = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(Result::ok)
        .any(|name| name == column);
    drop(stmt);
    if !exists {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"))?;
    }
    Ok(())
}

fn open_conn(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(path)?;
    tune_conn(&conn)?;
    ensure_schema(&conn)?;
    Ok(conn)
}

fn db() -> Result<MutexGuard<'static, Connection>, String> {
    let mutex = DB.get().ok_or_else(|| "剪贴板存储尚未初始化".to_string())?;
    mutex
        .lock()
        .map_err(|_| "剪贴板存储锁被污染".to_string())
}

fn config_snapshot() -> Config {
    CONFIG
        .get()
        .and_then(|m| m.lock().ok().map(|c| c.clone()))
        .unwrap_or_default()
}

/// FNV-1a 64：只做「同一条内容」判定，不需要密码学强度。
fn fnv1a64(parts: &[&[u8]]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for byte in *part {
            hash ^= *byte as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    hash
}

fn hash_content(kind: &str, content: &str) -> i64 {
    // 与 SQLite INTEGER 对齐（有符号 64 位）。
    fnv1a64(&[kind.as_bytes(), &[0], content.as_bytes()]) as i64
}

fn preview_of_text(text: &str) -> String {
    let mut out = String::with_capacity(PREVIEW_CHARS);
    let mut last_space = false;
    for ch in text.chars() {
        if out.chars().count() >= PREVIEW_CHARS {
            out.push('…');
            break;
        }
        if ch.is_whitespace() {
            if !last_space && !out.is_empty() {
                out.push(' ');
            }
            last_space = true;
        } else {
            out.push(ch);
            last_space = false;
        }
    }
    out.trim_end().to_string()
}

/// 剪贴板里的纯文本是不是一段代码。
///
/// 只做保守判断：宁可把代码当普通文字，也不要把一段散文/日志误标成代码。
/// 先用「结构信号」投票（花括号块、连续分号、缩进层级、箭头、import/include、
/// shell 提示符、成片注释），两个以上信号才算；否则再看关键字密度。
fn looks_like_code(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.chars().count() < 20 {
        return false;
    }
    let lines: Vec<&str> = trimmed.lines().collect();
    let mut signals = 0u32;
    if trimmed.contains('{') && trimmed.contains('}') {
        signals += 2;
    }
    if lines.iter().filter(|l| l.trim_end().ends_with(';')).count() >= 2 {
        signals += 2;
    }
    if lines
        .iter()
        .filter(|l| l.starts_with("  ") || l.starts_with('\t'))
        .count()
        >= 2
    {
        signals += 2;
    }
    if trimmed.contains("=>") || trimmed.contains("->") {
        signals += 1;
    }
    if trimmed.contains("#include")
        || lines.iter().take(3).any(|l| {
            l.starts_with("import ") || l.starts_with("use ") || l.starts_with("from ")
        })
    {
        signals += 2;
    }
    if trimmed.starts_with("$ ") || trimmed.starts_with("PS>") || trimmed.starts_with("sudo ") {
        signals += 2;
    }
    if lines.len() >= 3
        && lines
            .iter()
            .filter(|l| {
                let t = l.trim_start();
                t.starts_with("//") || t.starts_with('#') || t.starts_with("/*")
            })
            .count()
            >= 2
    {
        signals += 1;
    }
    if signals >= 2 {
        return true;
    }
    const KEYWORDS: [&str; 16] = [
        "fn ", "function ", "def ", "class ", "const ", "let ", "var ", "public ", "private ",
        "return ", "impl ", "struct ", "export ", "async ", "await ", "SELECT ",
    ];
    KEYWORDS.iter().filter(|kw| trimmed.contains(*kw)).count() >= 3
}

fn preview_of_files(paths: &[String]) -> String {
    let first = paths
        .first()
        .map(|p| {
            let name = Path::new(p)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| p.clone());
            let is_dir = std::fs::metadata(p)
                .map(|m| m.is_dir())
                .unwrap_or_else(|_| !name.contains('.'));
            if is_dir {
                format!("{name}/")
            } else {
                name
            }
        })
        .unwrap_or_default();
    if paths.len() > 1 {
        format!("{first} 等 {} 项", paths.len())
    } else {
        first
    }
}

fn human_size(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    let b = bytes as f64;
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", b / MB)
    } else if bytes >= 1024 {
        format!("{:.0} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

/// 写一条记录。去重开启且最新一条就是同内容时，只把它顶到最前面（与 TieZ 的
/// 「重复复制 = 移动而不是新增」一致）。
fn insert_entry(
    conn: &Connection,
    captured: Captured,
    source: &SourceApp,
    cfg: &Config,
) -> rusqlite::Result<bool> {
    let now = now_ms();
    let hash = hash_content(captured.kind, &captured.content);

    // 合并策略：`merge_duplicates` 找全库里同内容的最新一条（TieZ 口径）；
    // 否则退回旧的「只有连续两次相同才合并」。
    let mut merge_existing: Option<i64> = None;
    if cfg.merge_duplicates || cfg.dedupe {
        let matched: Option<i64> = conn
            .query_row(
                "SELECT id FROM clipboard_history
                 WHERE content_type = ?1 AND content_hash = ?2
                 ORDER BY sort_at DESC, id DESC LIMIT 1",
                params![captured.kind, hash],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(id) = matched {
            let merge = cfg.merge_duplicates || {
                // 连续复制合并：命中的必须是「最新一条」。
                let latest: Option<i64> = conn
                    .query_row(
                        "SELECT id FROM clipboard_history ORDER BY sort_at DESC, id DESC LIMIT 1",
                        [],
                        |row| row.get(0),
                    )
                    .optional()?;
                latest == Some(id)
            };
            if merge {
                merge_existing = Some(id);
            }
        }
    }

    if let Some(id) = merge_existing {
        conn.execute(
            "UPDATE clipboard_history
             SET timestamp = ?1, sort_at = ?1, use_count = use_count + 1
             WHERE id = ?2",
            params![now, id],
        )?;
        enforce_limit(conn, cfg)?;
        return Ok(true);
    }

    conn.execute(
        "INSERT INTO clipboard_history (
            content_type, content, html_content, source_app, source_app_path,
            timestamp, preview, content_hash, created_at, sort_at, last_used_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?6, ?6, 0)",
        params![
            captured.kind,
            captured.content,
            captured.html,
            source.app,
            source.path,
            now,
            captured.preview,
            hash,
        ],
    )?;
    enforce_limit(conn, cfg)?;
    Ok(true)
}

/// 按 `max_entries` 裁剪：只删**未置顶**的最旧条目（置顶的永远保留）。
fn enforce_limit(conn: &Connection, cfg: &Config) -> rusqlite::Result<()> {
    if cfg.max_entries <= 0 {
        return Ok(());
    }
    let over: i64 = conn.query_row(
        "SELECT COUNT(*) - ?1 FROM clipboard_history WHERE is_pinned = 0",
        params![cfg.max_entries],
        |row| row.get(0),
    )?;
    if over <= 0 {
        return Ok(());
    }
    conn.execute(
        "DELETE FROM clipboard_history WHERE id IN (
            SELECT id FROM clipboard_history WHERE is_pinned = 0
            ORDER BY sort_at ASC, id ASC LIMIT ?1
         )",
        params![over],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Windows 采集
// ---------------------------------------------------------------------------

fn is_password_manager(app: &str) -> bool {
    const NAMES: [&str; 9] = [
        "keepass.exe",
        "keepassxc.exe",
        "1password.exe",
        "bitwarden.exe",
        "lastpass.exe",
        "enpass.exe",
        "dashlane.exe",
        "keyguard.exe",
        "protonpass.exe",
    ];
    let lower = app.to_ascii_lowercase();
    NAMES.iter().any(|n| lower == *n)
}

fn is_excluded(source: &SourceApp, cfg: &Config) -> bool {
    if source.app.is_empty() {
        return false;
    }
    // 自己复制出来的内容不要再记一遍（以后「点历史即粘贴」会回写剪贴板）。
    if let Ok(exe) = std::env::current_exe() {
        if let Some(name) = exe.file_name() {
            if name.to_string_lossy().eq_ignore_ascii_case(&source.app) {
                return true;
            }
        }
    }
    if cfg.ignore_password_managers && is_password_manager(&source.app) {
        return true;
    }
    let lower = source.app.to_ascii_lowercase();
    cfg.exclude_apps
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .any(|pattern| lower.contains(&pattern))
}

/// 前台窗口的进程名/路径/标题。拿不到任何一部分都不是错误（受限进程很常见）。
unsafe fn foreground_app() -> SourceApp {
    use windows::Win32::Foundation::{CloseHandle, HWND};
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId};
    use windows::core::PWSTR;

    let mut info = SourceApp::default();
    let hwnd: HWND = GetForegroundWindow();
    if hwnd.is_invalid() {
        return info;
    }

    let mut title = vec![0u16; 256];
    let len = GetWindowTextW(hwnd, &mut title);
    if len > 0 {
        info.title = Some(
            String::from_utf16_lossy(&title[..len as usize])
                .trim()
                .to_string(),
        );
    }

    let mut pid = 0u32;
    if GetWindowThreadProcessId(hwnd, Some(&mut pid)) == 0 || pid == 0 {
        return info;
    }

    let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
        return info;
    };

    let mut buffer = vec![0u16; 1024];
    let mut size = buffer.len() as u32;
    if QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut size).is_ok() {
        let path = String::from_utf16_lossy(&buffer[..size as usize]);
        if let Some(name) = Path::new(&path).file_name() {
            info.app = name.to_string_lossy().to_string();
        }
        if !path.is_empty() {
            info.path = Some(path);
        }
    }
    let _ = CloseHandle(handle);
    info
}

/// 把 HGLOBAL 内容整体拷出来（剪贴板的每种格式都是这个形状）。
unsafe fn hglobal_bytes(handle: windows::Win32::Foundation::HANDLE) -> Option<Vec<u8>> {
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    if handle.is_invalid() {
        return None;
    }
    let h = HGLOBAL(handle.0 as *mut _);
    let ptr = GlobalLock(h);
    if ptr.is_null() {
        return None;
    }
    let size = GlobalSize(h);
    if size == 0 || size > 256 * 1024 * 1024 {
        let _ = GlobalUnlock(h);
        return None;
    }
    let mut out = vec![0u8; size];
    std::ptr::copy_nonoverlapping(ptr as *const u8, out.as_mut_ptr(), size);
    let _ = GlobalUnlock(h);
    Some(out)
}

/// 打开剪贴板做一次只读操作。别的进程正持有它时重试几次（复制瞬间很常见）。
unsafe fn with_clipboard<T>(f: impl FnOnce() -> Option<T>) -> Option<T> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::DataExchange::{CloseClipboard, OpenClipboard};

    for attempt in 0..4 {
        // 0 表示「没有所有者窗口」；0.58 的 `Param<HWND>` 只接受 HWND 本身，不接受 Option。
        let opened = OpenClipboard(HWND::default()).is_ok();
        if opened {
            let result = f();
            let _ = CloseClipboard();
            return result;
        }
        if attempt < 3 {
            std::thread::sleep(Duration::from_millis(30));
        }
    }
    None
}

unsafe fn read_unicode_text() -> Option<String> {
    use windows::Win32::System::DataExchange::GetClipboardData;

    let raw = hglobal_bytes(GetClipboardData(CF_UNICODETEXT).ok()?)?;
    if raw.len() < 2 {
        return None;
    }
    let mut units: Vec<u16> = Vec::with_capacity(raw.len() / 2);
    for i in (0..raw.len().saturating_sub(1)).step_by(2) {
        let unit = u16::from_le_bytes([raw[i], raw[i + 1]]);
        if unit == 0 {
            break;
        }
        units.push(unit);
    }
    if units.is_empty() {
        return None;
    }
    Some(String::from_utf16_lossy(&units))
}

/// 老式 `CF_TEXT`（ANSI）兜底：只取 ASCII，够用于不会发 Unicode 的老程序。
unsafe fn read_ansi_text() -> Option<String> {
    use windows::Win32::System::DataExchange::GetClipboardData;

    let raw = hglobal_bytes(GetClipboardData(CF_TEXT).ok()?)?;
    let end = raw.iter().position(|b| *b == 0).unwrap_or(raw.len());
    let text: String = raw[..end]
        .iter()
        .map(|b| if *b < 0x80 { *b as char } else { '?' })
        .collect();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn html_format_id() -> u32 {
    use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
    unsafe { RegisterClipboardFormatW(windows::core::w!("HTML Format")) }
}

unsafe fn read_cf_html() -> Option<String> {
    use windows::Win32::System::DataExchange::GetClipboardData;

    let format = html_format_id();
    if format == 0 {
        return None;
    }
    let raw = hglobal_bytes(GetClipboardData(format).ok()?)?;
    if raw.len() > MAX_HTML_BYTES {
        return None;
    }
    parse_cf_html(&raw)
}

/// `HTML Format` 是「头 + 正文」：头里 `StartHTML/EndHTML/StartFragment/EndFragment`
/// 是**字节偏移**，正文从 `StartHTML` 开始。只取 `[StartFragment, EndFragment)`，
/// 并剥掉 Office 会塞进片段的注释标记。
fn parse_cf_html(raw: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(raw);
    let header_end = text
        .find("<!--StartFragment-->")
        .or_else(|| text.find('<'))
        .unwrap_or(0);

    let field = |name: &str| -> Option<usize> {
        let idx = text[..header_end.max(name.len())].find(name)?;
        let rest = &text[idx + name.len()..];
        let digits: String = rest
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if digits.is_empty() {
            None
        } else {
            digits.parse().ok()
        }
    };

    let start = field("StartFragment:").or_else(|| field("StartHTML:"));
    let end = field("EndFragment:").or_else(|| field("EndHTML:"));

    let (start, end) = match (start, end) {
        (Some(s), Some(e)) if e > s && e <= text.len() => (s, e),
        _ => {
            // 头字段缺失：退化成「整段当 HTML」，只剥标记。
            let without_markers = text
                .replace("<!--StartFragment-->", "")
                .replace("<!--EndFragment-->", "");
            let trimmed = without_markers.trim();
            return if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
    };

    let fragment = text[start..end]
        .replace("<!--StartFragment-->", "")
        .replace("<!--EndFragment-->", "");
    let trimmed = fragment.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

unsafe fn read_files() -> Option<Vec<String>> {
    use windows::Win32::System::DataExchange::GetClipboardData;
    use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

    let handle = GetClipboardData(CF_HDROP).ok()?;
    if handle.is_invalid() {
        return None;
    }
    let hdrop = HDROP(handle.0 as _);
    let count = DragQueryFileW(hdrop, u32::MAX, None);
    if count == 0 {
        return None;
    }
    let mut paths = Vec::new();
    for index in 0..count.min(MAX_FILES as u32) {
        let len = DragQueryFileW(hdrop, index, None) as usize;
        if len == 0 {
            continue;
        }
        let mut buf = vec![0u16; len + 1];
        let copied = DragQueryFileW(hdrop, index, Some(&mut buf)) as usize;
        if copied > 0 {
            let path = String::from_utf16_lossy(&buf[..copied]);
            if !path.is_empty() {
                paths.push(path);
            }
        }
    }
    if paths.is_empty() {
        None
    } else {
        Some(paths)
    }
}

fn read_u32_le(data: &[u8], offset: usize) -> Option<u32> {
    let bytes = data.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn read_u16_le(data: &[u8], offset: usize) -> Option<u16> {
    let bytes = data.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

/// 裸 `CF_DIB` 缺 14 字节 `BITMAPFILEHEADER`。补一个头再交给 `image` 的 BMP 解码器，
/// 就不必自己写 1/4/8/16/24/32bpp + BI_BITFIELDS 的像素解码（那是 TieZ 里 400 行的活）。
fn dib_to_png(dib: &[u8]) -> Option<(Vec<u8>, u32, u32)> {
    let header_size = read_u32_le(dib, 0)? as usize;
    if header_size < 40 || dib.len() < header_size {
        return None;
    }
    let bit_count = read_u16_le(dib, 14)?;
    let compression = read_u32_le(dib, 16)?;
    let width = read_u32_le(dib, 4)? as i32;
    let height = read_u32_le(dib, 8)? as i32;
    if width <= 0 || height == 0 || width > 16384 || height.abs() > 16384 {
        return None;
    }

    let clr_used = read_u32_le(dib, 32).unwrap_or(0) as usize;
    let palette_entries = if bit_count <= 8 {
        if clr_used > 0 {
            clr_used
        } else {
            1usize << bit_count
        }
    } else {
        0
    };
    // BI_BITFIELDS(3) = 3 个 DWORD 掩码在头后；BI_ALPHABITFIELDS(6) = 4 个。
    let mask_bytes = match compression {
        3 => 12,
        6 => 16,
        _ => 0,
    };
    let pixel_offset = 14 + header_size + palette_entries * 4 + mask_bytes;

    let mut bmp = Vec::with_capacity(dib.len() + 14);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&((dib.len() + 14) as u32).to_le_bytes());
    bmp.extend_from_slice(&[0u8; 4]);
    bmp.extend_from_slice(&(pixel_offset as u32).to_le_bytes());
    bmp.extend_from_slice(dib);

    let image = image::load_from_memory_with_format(&bmp, image::ImageFormat::Bmp).ok()?;
    let (w, h) = image.dimensions();
    let mut png = Vec::new();
    image
        .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
        .ok()?;
    if png.is_empty() {
        return None;
    }
    Some((png, w, h))
}

unsafe fn read_image_png() -> Option<(Vec<u8>, u32, u32, usize)> {
    use windows::Win32::System::DataExchange::GetClipboardData;

    // PNG 直接可用（部分浏览器/截图工具会额外登记 `PNG` 格式）。
    let png_format = windows::Win32::System::DataExchange::RegisterClipboardFormatW(windows::core::w!("PNG"));
    if png_format != 0 {
        if let Ok(handle) = GetClipboardData(png_format) {
            if let Some(bytes) = hglobal_bytes(handle) {
                if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
                    if let Ok(img) = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png) {
                        let (w, h) = img.dimensions();
                        let size = bytes.len();
                        return Some((bytes, w, h, size));
                    }
                }
            }
        }
    }

    for format in [CF_DIB, CF_DIBV5] {
        let Ok(handle) = GetClipboardData(format) else {
            continue;
        };
        let Some(dib) = hglobal_bytes(handle) else {
            continue;
        };
        if let Some((png, w, h)) = dib_to_png(&dib) {
            let size = png.len();
            return Some((png, w, h, size));
        }
    }
    None
}

fn write_attachment(png: &[u8]) -> Option<String> {
    let dir = ATTACH_DIR.get()?;
    let name = format!("img_{:016x}.png", fnv1a64(&[png]));
    let path = dir.join(&name);
    if !path.exists() {
        std::fs::write(&path, png).ok()?;
    }
    Some(format!("attachments/{name}"))
}

/// 任意图片格式（导入 TieZ 库时用）：按内容寻址存进附件目录。
///
/// 扩展名先认源文件名，再按文件头兜底 —— TieZ 的附件名带 `.png/.jpg`，
/// 但它早期版本的附件名不一定带扩展名。
fn write_attachment_bytes(bytes: &[u8], source: &Path) -> Option<String> {
    let dir = ATTACH_DIR.get()?;
    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .filter(|e| matches!(e.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp"))
        .unwrap_or_else(|| {
            if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
                "jpg".to_string()
            } else if bytes.starts_with(b"GIF8") {
                "gif".to_string()
            } else if bytes.len() > 12 && &bytes[8..12] == b"WEBP" {
                "webp".to_string()
            } else {
                "png".to_string()
            }
        });
    let name = format!("img_{:016x}.{ext}", fnv1a64(&[bytes]));
    let path = dir.join(&name);
    if !path.exists() {
        std::fs::write(&path, bytes).ok()?;
    }
    Some(format!("attachments/{name}"))
}

// ---------- 写回剪贴板 + 模拟粘贴 ----------

/// 我们自己刚写进剪贴板的序号：监听线程看到它必须跳过。
///
/// 不跳过的后果很具体——「点条历史去粘贴」会把同一份内容再记一次，去重逻辑
/// 于是把它挪到最前，用户看到的是「点了没反应，但列表顺序变了」。
static SUPPRESS_SEQ: AtomicU32 = AtomicU32::new(0);

fn clipboard_bytes(format: u32, bytes: &[u8]) -> Result<(), String> {
    use windows::Win32::Foundation::{GlobalFree, HANDLE};
    use windows::Win32::System::DataExchange::SetClipboardData;
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    if bytes.is_empty() {
        return Err("内容为空".into());
    }
    unsafe {
        let handle = GlobalAlloc(GMEM_MOVEABLE, bytes.len())
            .map_err(|e| format!("申请剪贴板内存失败: {e}"))?;
        let ptr = GlobalLock(handle);
        if ptr.is_null() {
            let _ = GlobalFree(handle);
            return Err("锁定剪贴板内存失败".into());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr as *mut u8, bytes.len());
        let _ = GlobalUnlock(handle);
        // 成功后内存归系统所有，不能再 Free。
        SetClipboardData(format, HANDLE(handle.0))
            .map_err(|e| format!("写入剪贴板失败: {e}"))?;
    }
    Ok(())
}

fn set_text(text: &str) -> Result<(), String> {
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    wide.push(0);
    let mut bytes = Vec::with_capacity(wide.len() * 2);
    for unit in &wide {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    clipboard_bytes(CF_UNICODETEXT, &bytes)
}

/// `HTML Format` 的 CF_HTML 头：偏移量必须按**字节**精确给出，且是固定宽度十进制。
fn build_cf_html(fragment: &str) -> String {
    const PREFIX: &str = "<html><body><!--StartFragment-->";
    const SUFFIX: &str = "<!--EndFragment--></body></html>";
    let document = format!("{PREFIX}{fragment}{SUFFIX}");
    // 先用 0 生成一次，只为拿到头的固定长度（所有数字都是 10 位）。
    let placeholder = "Version:0.9\r\nStartHTML:0000000000\r\nEndHTML:0000000000\r\nStartFragment:0000000000\r\nEndFragment:0000000000\r\n";
    let start_html = placeholder.len();
    let start_fragment = start_html + PREFIX.len();
    let end_fragment = start_fragment + fragment.len();
    let end_html = start_html + document.len();
    format!(
        "Version:0.9\r\nStartHTML:{start_html:010}\r\nEndHTML:{end_html:010}\r\nStartFragment:{start_fragment:010}\r\nEndFragment:{end_fragment:010}\r\n{document}"
    )
}

fn set_html(html: &str) -> Result<(), String> {
    use windows::Win32::System::DataExchange::RegisterClipboardFormatW;

    let format = unsafe { RegisterClipboardFormatW(windows::core::w!("HTML Format")) };
    if format == 0 {
        return Err("注册 HTML Format 失败".into());
    }
    clipboard_bytes(format, build_cf_html(html).as_bytes())
}

/// `CF_HDROP` = 20 字节 `DROPFILES` + 以双 NUL 结尾的宽字符路径表。
fn set_files(paths: &[String]) -> Result<(), String> {
    const DROPFILES_SIZE: usize = 20;
    let mut names: Vec<u16> = Vec::new();
    for path in paths {
        names.extend(path.encode_utf16());
        names.push(0);
    }
    names.push(0);

    let mut bytes = vec![0u8; DROPFILES_SIZE + names.len() * 2];
    bytes[0..4].copy_from_slice(&(DROPFILES_SIZE as u32).to_le_bytes());
    // fWide = TRUE 放在 DROPFILES 第 16 字节（前 12 字节是 pFiles/pt）。
    bytes[16..20].copy_from_slice(&1i32.to_le_bytes());
    for (index, unit) in names.iter().enumerate() {
        let offset = DROPFILES_SIZE + index * 2;
        bytes[offset..offset + 2].copy_from_slice(&unit.to_le_bytes());
    }
    clipboard_bytes(CF_HDROP, &bytes)
}

/// PNG 解码成 `CF_DIB`（32bpp `BI_RGB`、自底向上的 BGRA）。
fn set_image(path: &Path) -> Result<(), String> {
    let image = image::open(path)
        .map_err(|e| format!("读取图片失败: {e}"))?
        .to_rgba8();
    let (width, height) = image.dimensions();
    if width == 0 || height == 0 {
        return Err("图片尺寸为 0".into());
    }
    let stride = (width as usize) * 4;
    let pixel_bytes = stride * height as usize;

    let mut dib = Vec::with_capacity(40 + pixel_bytes);
    dib.extend_from_slice(&40u32.to_le_bytes()); // biSize
    dib.extend_from_slice(&(width as i32).to_le_bytes());
    dib.extend_from_slice(&(height as i32).to_le_bytes()); // 正数＝自底向上
    dib.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    dib.extend_from_slice(&32u16.to_le_bytes()); // biBitCount
    dib.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
    dib.extend_from_slice(&(pixel_bytes as u32).to_le_bytes());
    dib.extend_from_slice(&[0u8; 16]); // 分辨率 + 调色板 + 重要色数

    for y in (0..height).rev() {
        for x in 0..width {
            let pixel = image.get_pixel(x, y);
            dib.extend_from_slice(&[pixel[2], pixel[1], pixel[0], pixel[3]]);
        }
    }
    clipboard_bytes(CF_DIB, &dib)
}

fn write_clipboard(kind: &str, content: &str, html: Option<&str>) -> Result<(), String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, GetClipboardSequenceNumber, OpenClipboard};

    for attempt in 0..4 {
        let opened = unsafe { OpenClipboard(HWND::default()).is_ok() };
        if !opened {
            if attempt < 3 {
                std::thread::sleep(Duration::from_millis(30));
                continue;
            }
            return Err("剪贴板被其他程序占用".into());
        }

        let result = (|| -> Result<(), String> {
            unsafe { EmptyClipboard().map_err(|e| format!("清空剪贴板失败: {e}"))? };
            match kind {
                "image" => {
                    let path = resolve_attachment(content);
                    set_image(Path::new(&path))?;
                }
                "file" => {
                    // 采集时多个路径用换行拼接（见 capture 里的 `paths.join("\n")`）。
                    let paths: Vec<String> = content
                        .lines()
                        .map(|line| line.trim().to_string())
                        .filter(|line| !line.is_empty())
                        .collect();
                    if paths.is_empty() {
                        return Err("没有可粘贴的路径".into());
                    }
                    set_files(&paths)?;
                }
                "rich_text" => {
                    set_text(content)?;
                    if let Some(html) = html {
                        if !html.trim().is_empty() {
                            // HTML 写失败不算致命：纯文本已经进去了。
                            let _ = set_html(html);
                        }
                    }
                }
                _ => set_text(content)?,
            }
            Ok(())
        })();

        unsafe {
            let _ = CloseClipboard();
        }

        if result.is_ok() {
            let seq = unsafe { GetClipboardSequenceNumber() };
            SUPPRESS_SEQ.store(seq, Ordering::SeqCst);
        }
        return result;
    }
    Err("剪贴板被其他程序占用".into())
}

/// 把一条历史放回剪贴板（不粘贴）。
///
/// `rich` 为假时只放纯文本（`html_content` 丢掉）——「单击粘贴纯文本」走这条。
fn copy_entry_inner(id: i64, rich: bool) -> Result<(), String> {
    let conn = db()?;
    let row = conn
        .query_row(
            "SELECT content_type, content, html_content FROM clipboard_history WHERE id = ?1",
            params![id],
            |row| {
                let kind: String = row.get(0)?;
                let content: String = row.get(1)?;
                let html: Option<String> = row.get(2)?;
                Ok((kind, content, html))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((kind, content, html)) = row else {
        return Err("这条历史不存在".into());
    };
    drop(conn);
    let html = if rich { html.as_deref() } else { None };
    write_clipboard(&kind, &content, html)
}

/// 复制（hover 的「复制」按钮）：保留格式，粘到富文本编辑器里仍带样式。
fn copy_entry(id: i64) -> Result<(), String> {
    copy_entry_inner(id, true)
}

/// 最近一次「不是我们」的前台窗口。
///
/// 岛的窗口启动时 `set_focus()`，用户点历史条目时前台已经是岛了 —— 直接发
/// Ctrl+V 会把内容粘进岛自己。所以后台线程持续记下最后一个外部前台窗口，
/// 粘贴前先把焦点还回去。
static LAST_EXTERNAL: AtomicIsize = AtomicIsize::new(0);

fn spawn_foreground_tracker() {
    std::thread::Builder::new()
        .name("clipboard-fg".into())
        .spawn(|| {
            use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

            let own_pid = std::process::id();
            loop {
                std::thread::sleep(Duration::from_millis(300));
                unsafe {
                    let hwnd = GetForegroundWindow();
                    if hwnd.0.is_null() {
                        continue;
                    }
                    let mut pid = 0u32;
                    GetWindowThreadProcessId(hwnd, Some(&mut pid));
                    if pid != 0 && pid != own_pid {
                        LAST_EXTERNAL.store(hwnd.0 as isize, Ordering::SeqCst);
                    }
                }
            }
        })
        .ok();
}

fn restore_foreground() -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{IsWindow, SetForegroundWindow};

    let raw = LAST_EXTERNAL.load(Ordering::SeqCst);
    if raw == 0 {
        return false;
    }
    unsafe {
        let hwnd = HWND(raw as *mut _);
        // 目标可能已经关掉了；先校验，免得对着野句柄调 SetForegroundWindow。
        if !IsWindow(hwnd).as_bool() {
            LAST_EXTERNAL.store(0, Ordering::SeqCst);
            return false;
        }
        SetForegroundWindow(hwnd).as_bool()
    }
}

fn send_ctrl_v() -> Result<(), String> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
        VIRTUAL_KEY, VK_CONTROL, VK_V,
    };

    let key = |vk: VIRTUAL_KEY, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let inputs = [
        key(VK_CONTROL, false),
        key(VK_V, false),
        key(VK_V, true),
        key(VK_CONTROL, true),
    ];
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err("模拟 Ctrl+V 被拦截（目标窗口可能是管理员权限，UIPI 会挡住普通进程）".into());
    }
    Ok(())
}

/// 用 `SendInput` 的 UNICODE 通道把文字逐字打出去（UTF-16 编码，支持中文/符号）。
///
/// 一批最多 64 个字符：`SendInput` 一次能塞的 `INPUT` 有上限，
/// 长文本分批发；每批之后睡一下，给目标程序处理消息的机会。
fn send_unicode_text(text: &str) -> Result<(), String> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
        KEYEVENTF_UNICODE,
    };

    let units: Vec<u16> = text.encode_utf16().collect();
    for chunk in units.chunks(64) {
        let mut inputs: Vec<INPUT> = Vec::with_capacity(chunk.len() * 2);
        for unit in chunk {
            let down = KEYBDINPUT {
                wScan: *unit,
                dwFlags: KEYEVENTF_UNICODE,
                ..Default::default()
            };
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 { ki: down },
            });

            let up = KEYBDINPUT {
                wScan: *unit,
                dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                ..Default::default()
            };
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 { ki: up },
            });
        }
        let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
        if sent as usize != inputs.len() {
            return Err(
                "模拟输入被拦截（目标窗口可能是管理员权限，UIPI 会挡住普通进程）".to_string(),
            );
        }
        let _ = KEYBD_EVENT_FLAGS(0);
        std::thread::sleep(std::time::Duration::from_millis(12));
    }
    Ok(())
}

fn capture(cfg: &Config) -> Capture {
    let source = unsafe { foreground_app() };    if is_excluded(&source, cfg) {
        return Capture::Skip;
    }

    let snapshot = unsafe {
        with_clipboard(|| {
            let files = if cfg.capture_files { read_files() } else { None };
            if files.is_some() {
                return Some((files, None, None, None));
            }
            let text = read_unicode_text().or_else(|| read_ansi_text());
            let html = if cfg.capture_rich_text { read_cf_html() } else { None };
            let image = if text.is_none() && html.is_none() {
                read_image_png()
            } else {
                None
            };
            Some((None, text, html, image))
        })
    };

    let Some((files, text, html, image)) = snapshot else {
        return Capture::Skip;
    };

    if let Some(paths) = files {
        let content = paths.join("\n");
        return Capture::Entry(
            Captured {
                kind: "file",
                preview: preview_of_files(&paths),
                content,
                html: None,
            },
            source,
        );
    }

    if let Some(html) = html {
        if html.len() > MAX_HTML_BYTES {
            return Capture::Skip;
        }
        let text_content = text.unwrap_or_default();
        if text_content.len() > MAX_TEXT_BYTES {
            return Capture::Skip;
        }
        let preview_source = if text_content.trim().is_empty() {
            strip_tags(&html)
        } else {
            text_content.clone()
        };
        return Capture::Entry(
            Captured {
                kind: "rich_text",
                preview: preview_of_text(&preview_source),
                content: text_content,
                html: Some(html),
            },
            source,
        );
    }

    if let Some(text) = text {
        let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
        if normalized.trim().is_empty() || normalized.len() > MAX_TEXT_BYTES {
            return Capture::Skip;
        }
        return Capture::Entry(
            Captured {
                // 代码单独成一类（TieZ 也是这样分的）：筛选「代码」时不希望混进散文。
                kind: if looks_like_code(&normalized) { "code" } else { "text" },
                preview: preview_of_text(&normalized),
                content: normalized,
                html: None,
            },
            source,
        );
    }

    if let Some((png, width, height, size)) = image {
        let Some(rel) = write_attachment(&png) else {
            return Capture::Skip;
        };
        return Capture::Entry(
            Captured {
                kind: "image",
                preview: format!("图片 {width}×{height} · {}", human_size(size as u64)),
                content: rel,
                html: None,
            },
            source,
        );
    }

    Capture::Skip
}

/// 富文本没有纯文本时的预览：剥标签 + 压空白。
fn strip_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len().min(4096));
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

/// 打开自己的 `clipboard.db`，准备附件目录。失败不致命：应用照常启动，
/// 只是设置页会显示「剪贴板存储不可用」。
pub fn init(app: &AppHandle) -> Result<(), String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("拿不到应用数据目录: {e}"))?;
    let attach = data_dir.join("clipboard").join("attachments");
    std::fs::create_dir_all(&attach).map_err(|e| format!("建附件目录失败: {e}"))?;
    let _ = ATTACH_DIR.set(attach);

    let db_path = data_dir.join("clipboard.db");
    let conn = open_conn(&db_path).map_err(|e| format!("打开剪贴板库失败: {e}"))?;
    let _ = DB_PATH.set(db_path);
    let _ = DB.set(Mutex::new(conn));
    let _ = CONFIG.set(Mutex::new(Config::default()));
    // 默认配置也要发布一次：Ctrl+Space 默认是开的，前端没下发前它就该能用。
    publish_hook_flags(&Config::default());
    Ok(())
}

/// 常驻监听线程。用序号轮询而不是 `AddClipboardFormatListener`：
/// 后者要建消息窗口 + 窗口过程，收益只是省一次 250ms 的 syscall。
pub fn spawn_listener(app: AppHandle) {
    std::thread::Builder::new()
        .name("clipboard-watch".into())
        .spawn(move || {
            use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;

            // 启动时先记住当前序号：用户开机时剪贴板里已有的内容不算「刚复制」。
            let mut last = unsafe { GetClipboardSequenceNumber() };
            loop {
                std::thread::sleep(Duration::from_millis(POLL_MS));
                let cfg = config_snapshot();
                let seq = unsafe { GetClipboardSequenceNumber() };
                // 我们自己刚写回剪贴板的那一次不记：否则「点一条历史去粘贴」会再记一条，
                // 去重又把它挪到最前，用户看起来就是「点了没反应，但顺序变了」。
                if seq == SUPPRESS_SEQ.load(Ordering::SeqCst) {
                    last = seq;
                    continue;
                }
                if !cfg.enabled {
                    last = seq;
                    continue;
                }
                if seq == 0 || seq == last {
                    continue;
                }
                last = seq;

                // 少数程序在释放剪贴板前仍持有它，重试几次（with_clipboard 内部也会重试）。
                let mut captured: Option<(Captured, SourceApp)> = None;
                for attempt in 0..3 {
                    match capture(&cfg) {
                        Capture::Entry(entry, source) => {
                            captured = Some((entry, source));
                            break;
                        }
                        Capture::Skip => {
                            if attempt < 2 {
                                std::thread::sleep(Duration::from_millis(40));
                            }
                        }
                    }
                }
                let Some((entry, source)) = captured else {
                    continue;
                };
                // 复制提示要用的内容：`insert_entry` 会把 entry 吃掉，先留一份。
                let (notify_kind, notify_preview) = (entry.kind.to_string(), entry.preview.clone());
                if let Ok(conn) = db() {
                    match insert_entry(&conn, entry, &source, &cfg) {
                        Ok(true) => {
                            let _ = app.emit("clipboard:new", ());
                            // 「系统里 Ctrl+C 也弹提示」是可选项（默认关）。
                            // 这里只报事件，标题与样式由前端决定：提示样式有两种
                            // （岛内通知提醒 / 2.5 秒悬浮小窗），Rust 不该替它选。
                            if cfg.notify_copy {
                                let _ = app.emit(
                                    "clipboard://captured",
                                    CapturedPayload {
                                        kind: notify_kind,
                                        preview: notify_preview,
                                    },
                                );
                            }
                        }
                        Ok(false) => {}
                        Err(err) => {
                            crate::boot_log::warn("clipboard", &format!("写入剪贴板历史失败: {err}"));
                        }
                    }
                }
            }
        })
        .ok();

    spawn_foreground_tracker();
}

/// 已安装的钩子句柄（`HHOOK` 当指针存；0 = 没装上）。
static HOOK_HANDLE: AtomicIsize = AtomicIsize::new(0);
/// 自定义快捷键上次触发时间（ms）：同一次按下可能收到多条回调，去抖用。
static LAST_ACCEL_MS: AtomicU64 = AtomicU64::new(0);

/// 钩子里能读的东西只允许是**无锁原子**。
///
/// 低级键盘钩子跑在系统输入链上：回调一旦阻塞（等互斥锁、等事件循环），
/// 整台机器的键鼠都会卡住 —— 表现出来就是「应用无响应，任务管理器都点不动」。
/// 所以这里把配置提前编译成一个 `u64`（低 32 位虚拟键，高位修饰键标志），
/// 回调里只做一次原子读 + 一次 `try_send`，把真正的 `emit` 丢给普通线程。
const ACCEL_NONE: u64 = u64::MAX;
static ACCEL_CODE: AtomicU64 = AtomicU64::new(ACCEL_NONE);
static WIN_V_ON: AtomicBool = AtomicBool::new(false);
static CTRL_SPACE_ON: AtomicBool = AtomicBool::new(false);
/// 触发事件队列：钩子线程只做 `try_send`，永不阻塞。
/// 钩子线程只投递「发生了什么」，真正的 UI 动作交给派发线程。
#[derive(Clone, Copy)]
enum HookSignal {
    /// 打开/收起剪贴板页（Win+V 或自定义快捷键）
    Toggle,
    /// 用户在别的应用里按了 Ctrl+V：给一条「已粘贴」提示
    Paste,
}

static TOGGLE_TX: OnceLock<std::sync::mpsc::SyncSender<HookSignal>> = OnceLock::new();
/// 「外部粘贴时提示」开关（与复制提示共用设置里的那一项）。
static PASTE_HINT_ON: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 悬浮提示的自增序号：后一条提示会顶掉前一条的自动收起定时器。
static TOAST_SEQ: AtomicU64 = AtomicU64::new(0);

/// 最近一次预览/提示的内容。
///
/// 独立窗口是懒创建的：第一次 `show()` 时页面可能还没加载完、`listen` 还没注册，
/// 直接 `emit` 会丢（用户反馈「启动后第一次悬停没有文字」）。窗口挂载时先来取一次
/// 这份最新的 payload 补画，之后再由事件更新。
static LAST_PREVIEW: std::sync::Mutex<Option<PreviewPayload>> = std::sync::Mutex::new(None);

/// 把解析结果压进 `ACCEL_CODE`（低 32 位 vk，32..36 位是修饰键）。
fn accel_code(accel: &Accel) -> u64 {
    let mut code = accel.vk as u64;
    if accel.ctrl {
        code |= 1 << 32;
    }
    if accel.shift {
        code |= 1 << 33;
    }
    if accel.alt {
        code |= 1 << 34;
    }
    if accel.win {
        code |= 1 << 35;
    }
    // 36..44：四个修饰键的左右侧别（0 不分、1 左、2 右）
    code |= (accel.ctrl_side as u64 & 0b11) << 36;
    code |= (accel.shift_side as u64 & 0b11) << 38;
    code |= (accel.alt_side as u64 & 0b11) << 40;
    code |= (accel.win_side as u64 & 0b11) << 42;
    code
}

fn accel_from_code(code: u64) -> Option<Accel> {
    if code == ACCEL_NONE {
        return None;
    }
    Some(Accel {
        vk: (code & 0xFFFF_FFFF) as u32,
        ctrl: code & (1 << 32) != 0,
        shift: code & (1 << 33) != 0,
        alt: code & (1 << 34) != 0,
        win: code & (1 << 35) != 0,
        ctrl_side: ((code >> 36) & 0b11) as u8,
        shift_side: ((code >> 38) & 0b11) as u8,
        alt_side: ((code >> 40) & 0b11) as u8,
        win_side: ((code >> 42) & 0b11) as u8,
    })
}

/// 配置变化时同步钩子读到的原子量（调用方必须已持有新配置）。
fn publish_hook_flags(cfg: &Config) {
    WIN_V_ON.store(cfg.win_v_shortcut, Ordering::SeqCst);
    PASTE_HINT_ON.store(cfg.notify_copy, Ordering::SeqCst);
    CTRL_SPACE_ON.store(cfg.ctrl_space_shortcut, Ordering::SeqCst);
    let code = if cfg.ctrl_space_shortcut {
        parse_accel(&cfg.hook_accelerator)
            .map(|a| accel_code(&a))
            .unwrap_or(ACCEL_NONE)
    } else {
        ACCEL_NONE
    };
    ACCEL_CODE.store(code, Ordering::SeqCst);
}

/// 解析后的快捷键：主键 + 修饰键。
pub struct Accel {
    pub vk: u32,
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
    pub win: bool,
    /// 左右区分：0 = 不分左右，1 = 左，2 = 右。
    ///
    /// 设置里「区分左右修饰键」打开时，前端把 `LCtrl+Space` 这种写法直接存进来，
    /// 这样和「退出应用」「显示/隐藏灵动岛」两个热键的存储格式完全一致。
    pub ctrl_side: u8,
    pub shift_side: u8,
    pub alt_side: u8,
    pub win_side: u8,
}

/// 把 `Ctrl+Shift+V` 这类写法解析成虚拟键 + 修饰键。
///
/// 只支持「修饰键 + 一个主键」：这是给「打开剪贴板」用的，组合再复杂意义不大，
/// 而解析失败的代价是用户以为设好了却没反应 —— 所以宁严勿宽。
pub fn parse_accel(text: &str) -> Option<Accel> {
    let mut ctrl = false;
    let mut shift = false;
    let mut alt = false;
    let mut win = false;
    let mut ctrl_side = 0u8;
    let mut shift_side = 0u8;
    let mut alt_side = 0u8;
    let mut win_side = 0u8;
    let mut main: Option<u32> = None;

    for raw in text.split('+') {
        let part = raw.trim();
        if part.is_empty() {
            continue;
        }
        let lower = part.to_ascii_lowercase();
        // 先认带侧别的写法（LCtrl / RCtrl / LShift / RAlt / LWin …），
        // 前端「区分左右修饰键」打开时存的就是这个格式。
        let (side, base) = if let Some(rest) = lower.strip_prefix('l') {
            (1u8, rest)
        } else if let Some(rest) = lower.strip_prefix('r') {
            (2u8, rest)
        } else {
            (0u8, lower.as_str())
        };
        let modifier = match base {
            "ctrl" | "control" => Some(0),
            "shift" => Some(1),
            "alt" | "menu" => Some(2),
            "win" | "super" | "meta" | "cmd" => Some(3),
            _ => None,
        };
        if let Some(kind) = modifier {
            match kind {
                0 => {
                    ctrl = true;
                    ctrl_side = ctrl_side.max(side);
                }
                1 => {
                    shift = true;
                    shift_side = shift_side.max(side);
                }
                2 => {
                    alt = true;
                    alt_side = alt_side.max(side);
                }
                _ => {
                    win = true;
                    win_side = win_side.max(side);
                }
            }
            continue;
        }
        if main.is_some() {
            return None;
        }
        main = Some(vk_for_name(part)?);
    }

    let vk = main?;
    // 至少要有一个修饰键：单键全局拦截会把打字吃掉。
    if !(ctrl || shift || alt || win) {
        return None;
    }
    Some(Accel {
        vk,
        ctrl,
        shift,
        alt,
        win,
        ctrl_side,
        shift_side,
        alt_side,
        win_side,
    })
}

/// 修饰键是否按下（`side`：0 不分左右，1 只认左，2 只认右）。
fn side_down(generic: i32, left: i32, right: i32, side: u8) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    let down = |vk: i32| unsafe { GetAsyncKeyState(vk) as u16 & 0x8000 != 0 };
    match side {
        1 => down(left),
        2 => down(right),
        _ => down(generic) || down(left) || down(right),
    }
}

/// 名字 → 虚拟键码（只覆盖常用键）。
fn vk_for_name(name: &str) -> Option<u32> {
    let upper = name.to_ascii_uppercase();
    if upper.len() == 1 {
        let ch = upper.as_bytes()[0];
        if ch.is_ascii_alphanumeric() {
            return Some(ch as u32);
        }
        return None;
    }
    if let Some(num) = upper.strip_prefix('F') {
        if let Ok(n) = num.parse::<u32>() {
            if (1..=24).contains(&n) {
                // VK_F1 = 0x70
                return Some(0x70 + n - 1);
            }
        }
    }
    let vk = match upper.as_str() {
        "SPACE" => 0x20,
        "TAB" => 0x09,
        "ENTER" | "RETURN" => 0x0D,
        "ESC" | "ESCAPE" => 0x1B,
        "BACKSPACE" => 0x08,
        "DELETE" | "DEL" => 0x2E,
        "INSERT" | "INS" => 0x2D,
        "HOME" => 0x24,
        "END" => 0x23,
        "PAGEUP" | "PGUP" => 0x21,
        "PAGEDOWN" | "PGDN" => 0x22,
        "UP" | "ARROWUP" => 0x26,
        "DOWN" | "ARROWDOWN" => 0x28,
        "LEFT" | "ARROWLEFT" => 0x25,
        "RIGHT" | "ARROWRIGHT" => 0x27,
        _ => return None,
    };
    Some(vk)
}

/// 当前修饰键状态是否和解析结果一致（Win/Alt 必须精确匹配，Ctrl/Shift 只要求按着）。
fn accel_matches(accel: &Accel) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU, VK_RMENU, VK_RSHIFT, VK_RWIN, VK_SHIFT,
    };
    // VK_CONTROL = 0x11，VK_LCONTROL = 0xA2，VK_RCONTROL = 0xA3
    let ctrl_down = side_down(0x11, 0xA2, 0xA3, accel.ctrl_side);
    let shift_down = side_down(
        VK_SHIFT.0 as i32,
        VK_LSHIFT.0 as i32,
        VK_RSHIFT.0 as i32,
        accel.shift_side,
    );
    let alt_down = side_down(
        VK_MENU.0 as i32,
        VK_LMENU.0 as i32,
        VK_RMENU.0 as i32,
        accel.alt_side,
    );
    let win_down = side_down(
        VK_LWIN.0 as i32,
        VK_LWIN.0 as i32,
        VK_RWIN.0 as i32,
        accel.win_side,
    );

    if accel.ctrl != ctrl_down || accel.shift != shift_down {
        return false;
    }
    if accel.alt != alt_down || accel.win != win_down {
        return false;
    }
    true
}

/// 低级键盘钩子：Win+V → 发 `clipboard:toggle` 并吞掉这次按键。
///
/// 为什么不用 `RegisterHotKey`：Win+V 已经被系统剪贴板历史占着，注册会直接
/// `ERROR_HOTKEY_ALREADY_REGISTERED`；低级钩子是在消息到达系统之前拦截，能把它抢过来。
/// 代价是**必须**有个开关（默认关），否则系统的 Win+V 剪贴板历史就没了。
unsafe extern "system" fn win_v_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_LWIN, VK_RWIN, VK_V,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, LLKHF_INJECTED, WM_KEYDOWN, WM_SYSKEYDOWN,
    };

    // code < 0 表示系统要求直接交给下一个钩子（MSDN 的硬性约定）。
    if code >= 0 {
        let msg = wparam.0 as u32;
        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        if is_down {
            let kb = &*(lparam.0 as *const windows::Win32::UI::WindowsAndMessaging::KBDLLHOOKSTRUCT);
            // 只认物理按键：注入事件不拦，否则我们自己 send_ctrl_v 之类的输入也可能被打断。
            let injected = kb.flags.0 & LLKHF_INJECTED.0 != 0;
            if !injected {
                // Win+V：用户显式开了才接管。
                if kb.vkCode == VK_V.0 as u32 && WIN_V_ON.load(Ordering::Relaxed) {
                    let win_down = unsafe { GetAsyncKeyState(VK_LWIN.0 as i32) as u16 & 0x8000 != 0 }
                        || unsafe { GetAsyncKeyState(VK_RWIN.0 as i32) as u16 & 0x8000 != 0 };
                    if win_down {
                        fire_toggle();
                        // 返回非零 = 吞掉：系统剪贴板历史不会弹出来。
                        return LRESULT(1);
                    }
                }
                // 外部 Ctrl+V：只发提示，不吞键（粘贴照常发生）。
                if kb.vkCode == 0x56 && PASTE_HINT_ON.load(Ordering::Relaxed) {
                    use windows::Win32::UI::Input::KeyboardAndMouse::{
                        VK_LMENU, VK_LWIN, VK_RMENU, VK_RWIN,
                    };
                    let down = |vk: i32| unsafe { GetAsyncKeyState(vk) as u16 & 0x8000 != 0 };
                    let ctrl_down = down(0x11) || down(0xA2) || down(0xA3);
                    let win_down = down(VK_LWIN.0 as i32) || down(VK_RWIN.0 as i32);
                    let alt_down = down(VK_LMENU.0 as i32) || down(VK_RMENU.0 as i32);
                    if ctrl_down && !win_down && !alt_down {
                        fire_paste_hint();
                    }
                }
                // 自定义快捷键（默认 Ctrl+Space）：Win+V 没被接管时的替代键。
                if CTRL_SPACE_ON.load(Ordering::Relaxed) {
                    if let Some(accel) = accel_from_code(ACCEL_CODE.load(Ordering::Relaxed)) {
                        if accel.vk == kb.vkCode && accel_matches(&accel) {
                            let now = now_ms().max(0) as u64;
                            // 同一次按下会收到重复事件，去抖一下。
                            if now.saturating_sub(LAST_ACCEL_MS.load(Ordering::Relaxed)) > 350 {
                                LAST_ACCEL_MS.store(now, Ordering::Relaxed);
                                fire_toggle();
                                return LRESULT(1);
                            }
                        }
                    }
                }
            }
        }
    }
    let handle =
        windows::Win32::UI::WindowsAndMessaging::HHOOK(HOOK_HANDLE.load(Ordering::SeqCst) as *mut _);
    CallNextHookEx(handle, code, wparam, lparam)
}

/// 钩子线程里唯一允许做的事：把「要开合剪贴板」这件事塞进队列。
///
/// 绝不在这里 `emit`：`emit` 要跨线程派发给 webview，一旦主线程忙/卡，
/// 钩子回调就会被一起拖住，整机输入跟着停摆。`try_send` 永不阻塞；
/// 队列满（用户狂按）时直接丢弃，比卡住键盘好。
fn fire_toggle() {
    if let Some(tx) = TOGGLE_TX.get() {
        let _ = tx.try_send(HookSignal::Toggle);
    }
}

/// 外部 Ctrl+V：只入队，不在这里读剪贴板（读剪贴板可能被别的进程占住）。
fn fire_paste_hint() {
    if let Some(tx) = TOGGLE_TX.get() {
        let _ = tx.try_send(HookSignal::Paste);
    }
}

/// 装上 Win+V 钩子。线程常驻（钩子必须活在有消息循环的线程里）。
///
/// 失败只记日志：钩子被别的程序抢先 / 会话限制时，Win+V 退回系统行为，
/// 不该影响剪贴板采集本身。
pub fn spawn_win_v_hook(app: AppHandle) {
    // 事件派发线程：钩子回调只入队，真正的 emit 在这里做，主线程卡住也拖不住键盘。
    let (tx, rx) = std::sync::mpsc::sync_channel::<HookSignal>(16);
    let _ = TOGGLE_TX.set(tx);
    let dispatcher = app.clone();
    std::thread::Builder::new()
        .name("clipboard-toggle".into())
        .spawn(move || {
            while let Ok(signal) = rx.recv() {
                match signal {
                    HookSignal::Toggle => {
                        let _ = dispatcher.emit("clipboard:toggle", ());
                    }
                    HookSignal::Paste => {
                        // 「已粘贴」提示带上把什么粘了出去：优先读当前剪贴板纯文本，
                        // 读不到（图像、被别的进程占住、权限）就退回家里的最新一条 ——
                        // 用户刚按 Ctrl+V，要看的本来就是「刚才那条」。
                        let mut preview = unsafe { read_unicode_text() }
                            .map(|text| preview_of_text(&text))
                            .unwrap_or_default();
                        if preview.is_empty() {
                            preview = latest_preview().unwrap_or_default();
                        }
                        crate::boot_log::debug(
                            "clipboard",
                            &format!("外部粘贴提示 preview_len={}", preview.chars().count()),
                        );
                        let _ = dispatcher.emit("clipboard://paste", PastePayload { preview });
                    }
                }
            }
        })
        .ok();

    std::thread::Builder::new()
        .name("clipboard-winv".into())
        .spawn(|| {
            use windows::Win32::UI::WindowsAndMessaging::{
                DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage, MSG,
                WH_KEYBOARD_LL,
            };

            let hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(win_v_hook_proc), None, 0) };
            match hook {
                Ok(h) => {
                    HOOK_HANDLE.store(h.0 as isize, Ordering::SeqCst);
                    let mut msg = MSG::default();
                    // 消息循环只为了让钩子进程活着；钩子回调本身在系统线程上下文里跑。
                    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {
                        unsafe {
                            let _ = TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                    }
                }
                Err(err) => {
                    crate::boot_log::warn(
                        "clipboard",
                        &format!("Win+V 钩子安装失败（保留系统行为）: {err}"),
                    );
                }
            }
        })
        .ok();
}

/// 把一条历史放回剪贴板（不触发粘贴）。
#[tauri::command]
pub async fn clipboard_copy(id: i64) -> Result<(), String> {
    copy_entry(id)
}

/// 放回剪贴板并模拟 Ctrl+V。
///
/// 先把焦点还给用户原先在用的窗口（岛自己是前台），再等一拍让焦点切换生效。
/// 普通权限进程也粘不进管理员窗口（UIPI），那种情况下 `SendInput` 返回 0。
///
/// `rich` 决定要不要把 HTML 一起放进剪贴板：单击 = 纯文本（粘到哪都是字），
/// 右键 = 带格式（Word/邮件里保留加粗、颜色）。见设置里「捕获带格式文本」。
#[tauri::command]
pub async fn clipboard_paste(id: i64, rich: Option<bool>) -> Result<(), String> {
    let rich = rich.unwrap_or(false);
    copy_entry_inner(id, rich)?;
    if !restore_foreground() {
        // 内容已经进剪贴板了，如实告诉用户「没粘成」，别让他以为成功。
        return Err("已复制到剪贴板；没找到刚才在用的窗口，请点一下目标窗口再 Ctrl+V".into());
    }
    // 等前台真正切过去；没切过去就说明会打进岛里，宁可报错也不吞字。
    if !wait_for_foreground(800) {
        return Err("已复制到剪贴板；切换焦点失败，请点一下目标窗口再 Ctrl+V".into());
    }
    let sent = send_ctrl_v();
    if sent.is_ok() {
        apply_paste_side_effects(id);
    }
    sent
}

/// 等前台窗口真正切到目标窗口。
///
/// `SetForegroundWindow` 是**请求**而不是同步结果：调用返回 true 时前台可能还是我们
/// 自己的岛窗口，这时立刻 `SendInput` 就会把符号/粘贴打进岛里（用户看到的是
/// 「点了没反应，偶尔又能用」）。所以必须轮询 `GetForegroundWindow` 直到切过去，
/// 超时就如实报错，别假装成功。
fn wait_for_foreground(timeout_ms: u64) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    let raw = LAST_EXTERNAL.load(Ordering::SeqCst);
    if raw == 0 {
        return false;
    }
    let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        let current = unsafe { GetForegroundWindow() }.0 as isize;
        if current == raw {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

/// 最新一条历史的正文预览（读不到剪贴板时的兜底）。
fn latest_preview() -> Option<String> {
    let conn = db().ok()?;
    conn.query_row(
        "SELECT preview FROM clipboard_history ORDER BY sort_at DESC, id DESC LIMIT 1",
        [],
        |row| row.get::<_, String>(0),
    )
    .ok()
}

/// 粘贴成功后的附加动作：自动删除 / 移到「除置顶外的第一行」。
fn apply_paste_side_effects(id: i64) {
    let cfg = config_snapshot();
    if !cfg.delete_after_paste && !cfg.pin_after_paste {
        return;
    }
    let Ok(conn) = db() else { return };
    let pinned: i64 = conn
        .query_row(
            "SELECT is_pinned FROM clipboard_history WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if cfg.pin_after_paste {
        // 「粘贴后置顶」= 把它挪到**除置顶外的第一行**（用户 2026-12-05 定的语义）：
        // 只把排序时间推到最新，不改 `is_pinned`。真的置顶是用户手动点图钉，
        // 两者混在一起会让人以为粘贴自动给自己打上了「置顶」徽标。
        let _ = conn.execute(
            "UPDATE clipboard_history
                SET sort_at = ?1, last_used_at = ?1, use_count = use_count + 1
              WHERE id = ?2",
            rusqlite::params![now_ms(), id],
        );
    }
    if cfg.delete_after_paste && pinned == 0 {
        // 置顶的条目不当场删（用户钉住的要留着）。
        let _ = conn.execute(
            "DELETE FROM clipboard_history WHERE id = ?1 AND is_pinned = 0",
            rusqlite::params![id],
        );
    }
}

// ---------------------------------------------------------------------------
// 命令
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn clipboard_configure(config: Config) -> Result<(), String> {
    let mutex = CONFIG.get().ok_or_else(|| "剪贴板存储尚未初始化".to_string())?;
    let mut guard = mutex.lock().map_err(|_| "配置锁被污染".to_string())?;
    *guard = config;
    // 钩子线程不碰互斥锁：配置一改就同步进原子量。
    publish_hook_flags(&guard);
    Ok(())
}

/// 把一段文字「打」到当前焦点窗口（符号面板用）。
///
/// 为什么不是「复制 + Ctrl+V」：用户明确要「点符号直接在文本框里出现」。
/// 走 `SendInput` 的 UNICODE 通道，不碰剪贴板、不覆盖用户剪贴板内容。
#[tauri::command]
pub async fn clipboard_type_text(text: String) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    // 符号/文字是「直接输入」，目标窗口必须是刚才那个应用：切不过去就不要打，
    // 否则字符会落进岛自己的窗口（表现就是「随机可用」）。
    if !restore_foreground() || !wait_for_foreground(800) {
        return Err("没找到刚才在用的窗口；请先点一下要输入的窗口，再点符号".into());
    }
    send_unicode_text(&text)
}

/// `kind` 过滤值：`all` / `text` / `code` / `rich_text` / `image` / `file` / `url` / `pinned`。
///
/// `url` 不单开一列——TieZ 也是把链接当文本存，靠内容前缀区分。
fn kind_filter_sql(kind: &str) -> Option<&'static str> {
    match kind {
        "text" => Some("content_type = 'text'"),
        "code" => Some("content_type = 'code'"),
        "rich_text" => Some("content_type = 'rich_text'"),
        "image" => Some("content_type = 'image'"),
        "file" => Some("content_type = 'file'"),
        "url" => Some(
            "content_type = 'text' AND (content LIKE 'http://%' OR content LIKE 'https://%' \
             OR content LIKE 'www.%')",
        ),
        "pinned" => Some("is_pinned <> 0"),
        _ => None,
    }
}

#[tauri::command]
pub async fn clipboard_list(
    limit: Option<u32>,
    offset: Option<u32>,
    query: Option<String>,
    kind: Option<String>,
    tags: Option<Vec<String>>,
) -> Result<Vec<Item>, String> {
    use rusqlite::types::Value;

    let conn = db()?;
    let limit = limit.unwrap_or(50).clamp(1, 500) as i64;
    let offset = offset.unwrap_or(0) as i64;
    let needle = query.unwrap_or_default().trim().to_string();
    let kind = kind.unwrap_or_else(|| "all".into());

    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Item> {
        let content: String = row.get(2)?;
        let row_kind: String = row.get(1)?;
        let rel_image = if row_kind == "image" {
            Some(content.clone())
        } else {
            None
        };
        let tags: String = row.get(10)?;
        Ok(Item {
            id: row.get(0)?,
            kind: row_kind,
            content,
            preview: row.get(3)?,
            html: row.get(4)?,
            source_app: row.get(5)?,
            source_path: row.get(6)?,
            timestamp: row.get(7)?,
            pinned: row.get::<_, i64>(8)? != 0,
            size_bytes: row.get::<_, i64>(9)? as u64,
            image_path: rel_image.map(|rel| resolve_attachment(&rel)),
            tags: serde_json::from_str(&tags).unwrap_or_default(),
        })
    };

    let mut sql = String::from(
        "SELECT id, content_type, content, preview, html_content, source_app,
                source_app_path, timestamp, is_pinned, length(content), tags
         FROM clipboard_history WHERE 1 = 1",
    );
    let mut args: Vec<Value> = Vec::new();
    if let Some(clause) = kind_filter_sql(&kind) {
        sql.push_str(" AND ");
        sql.push_str(clause);
    }
    if !needle.is_empty() {
        // 搜索范围按用户要求扩到「来源应用名」与「标签」。
        sql.push_str(
            " AND (content LIKE ?1 OR preview LIKE ?1 OR source_app LIKE ?1 \
             OR tags LIKE ?1 OR IFNULL(source_app_path, '') LIKE ?1)",
        );
        args.push(Value::Text(format!("%{needle}%")));
    }
    // 标签视图：多选时取**并集**（TieZ 的标签页也是「任一选中标签命中」）。
    // tags 列是 `["a","b"]` JSON 文本，所以按 `"a"` 做 LIKE 足够精确。
    let tag_filter: Vec<String> = tags
        .unwrap_or_default()
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    if !tag_filter.is_empty() {
        sql.push_str(" AND (");
        let mut first = true;
        for tag in &tag_filter {
            if !first {
                sql.push_str(" OR ");
            }
            first = false;
            args.push(Value::Text(format!("%\"{}\"%", tag.replace('"', ""))));
            sql.push_str(&format!("tags LIKE ?{}", args.len()));
        }
        sql.push(')');
    }
    sql.push_str(" ORDER BY is_pinned DESC, sort_at DESC, id DESC");
    let limit_index = args.len() + 1;
    sql.push_str(&format!(" LIMIT ?{limit_index}"));
    args.push(Value::Integer(limit));
    let offset_index = args.len() + 1;
    sql.push_str(&format!(" OFFSET ?{offset_index}"));
    args.push(Value::Integer(offset));

    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), map_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

fn resolve_attachment(rel: &str) -> String {
    ATTACH_DIR
        .get()
        .and_then(|dir| dir.parent().map(|base| base.join(rel)))
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| rel.to_string())
}

/// 把一张历史图片读成 data URL。
///
/// 没有走 `asset://` 自定义协议：那要在 `tauri.conf.json` 里开 assetProtocol
/// 并把附件目录加进 scope，等于给整个路径树开读权限；而这里只需读自己写的
/// 那几张 PNG，命令层读文件更窄。前端按 id 缓存，不重复请求。
#[tauri::command]
pub async fn clipboard_image_data(id: i64) -> Result<String, String> {
    use base64::Engine;
    let conn = db()?;
    let rel: Option<String> = conn
        .query_row(
            "SELECT content FROM clipboard_history WHERE id = ?1 AND content_type = 'image'",
            params![id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(rel) = rel else {
        return Err("这条记录不是图片".into());
    };
    let bytes = std::fs::read(resolve_attachment(&rel)).map_err(|e| format!("读附件失败: {e}"))?;
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

#[tauri::command]
pub async fn clipboard_delete(ids: Vec<i64>) -> Result<u32, String> {
    if ids.is_empty() {
        return Ok(0);
    }
    let conn = db()?;
    let mut removed = 0u32;
    for id in ids {
        // 图片条目在库里只是一行相对路径，删记录时顺手删附件，否则库越删越大。
        let attachment: Option<String> = conn
            .query_row(
                "SELECT content FROM clipboard_history
                 WHERE id = ?1 AND content_type = 'image'",
                params![id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        removed += conn
            .execute("DELETE FROM clipboard_history WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())? as u32;
        if let Some(rel) = attachment {
            let _ = std::fs::remove_file(resolve_attachment(&rel));
        }
    }
    Ok(removed)
}

#[tauri::command]
pub async fn clipboard_clear() -> Result<u32, String> {
    let conn = db()?;
    // 置顶的、以及打过标签的条目保留：前者是用户钉住的，后者多是用户整理过的。
    let removed = conn
        .execute(
            "DELETE FROM clipboard_history
             WHERE is_pinned = 0 AND (tags IS NULL OR tags = '[]' OR tags = '')",
            [],
        )
        .map_err(|e| e.to_string())? as u32;
    Ok(removed)
}

/// 置顶 / 取消置顶。
#[tauri::command]
pub async fn clipboard_set_pinned(id: i64, pinned: bool) -> Result<bool, String> {
    let conn = db()?;
    let order = now_ms();
    let rows = conn
        .execute(
            "UPDATE clipboard_history SET is_pinned = ?1, pinned_order = ?2 WHERE id = ?3",
            rusqlite::params![if pinned { 1 } else { 0 }, order, id],
        )
        .map_err(|e| e.to_string())?;
    crate::boot_log::info(
        "clipboard",
        &format!("置顶 id={id} pinned={pinned} rows={rows}"),
    );
    if rows == 0 {
        // 条目不在了（被清空/合并掉）却说「置顶成功」，用户看到的就是「点了一下又变回去」。
        return Err("这条记录已经不在了，刷新一下列表再试".into());
    }
    Ok(pinned)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagInfo {
    pub name: String,
    pub color: Option<String>,
    /// 用到这个标签的条目数。
    pub count: i64,
}

/// 规整用户输入的标签：去空白、去重、限长限个数。
fn normalize_tags(tags: Vec<String>) -> Vec<String> {
    const MAX_TAGS: usize = 8;
    const MAX_CHARS: usize = 24;
    let mut out: Vec<String> = Vec::new();
    for tag in tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() {
            continue;
        }
        let clipped: String = trimmed.chars().take(MAX_CHARS).collect();
        if !out.iter().any(|t| t == &clipped) {
            out.push(clipped);
        }
        if out.len() >= MAX_TAGS {
            break;
        }
    }
    out
}

fn read_tags(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}

/// 把一份标签写回条目，同时把新出现的标签登记到 `saved_tags`（没有颜色）。
fn write_tags(conn: &Connection, id: i64, tags: &[String]) -> Result<(), String> {
    let json = serde_json::to_string(tags).map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE clipboard_history SET tags = ?1 WHERE id = ?2",
        params![json, id],
    )
    .map_err(|e| e.to_string())?;
    for tag in tags {
        conn.execute(
            "INSERT OR IGNORE INTO saved_tags (name, color) VALUES (?1, NULL)",
            params![tag],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn clipboard_set_tags(id: i64, tags: Vec<String>) -> Result<Vec<String>, String> {
    let conn = db()?;
    let tags = normalize_tags(tags);
    write_tags(&conn, id, &tags)?;
    Ok(tags)
}

/// 标签库 + 每个标签的命中数。
///
/// 命中数在 Rust 侧算：条目量本来就小，比在 SQL 里对 JSON 文本做 LIKE 更准。
#[tauri::command]
pub fn clipboard_tags() -> Result<Vec<TagInfo>, String> {
    let conn = db()?;
    let mut counts: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::new();
    let mut stmt = conn
        .prepare("SELECT tags FROM clipboard_history")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let raw = row.map_err(|e| e.to_string())?;
        for tag in read_tags(&raw) {
            *counts.entry(tag).or_insert(0) += 1;
        }
    }

    let mut colors: std::collections::BTreeMap<String, Option<String>> = Default::default();
    let mut stmt = conn
        .prepare("SELECT name, color FROM saved_tags")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (name, color) = row.map_err(|e| e.to_string())?;
        colors.insert(name, color);
    }

    let mut names: Vec<String> = colors.keys().cloned().collect();
    names.extend(counts.keys().cloned());
    names.sort();
    names.dedup();
    Ok(names
        .into_iter()
        .map(|name| TagInfo {
            count: counts.get(&name).copied().unwrap_or(0),
            color: colors.get(&name).cloned().flatten(),
            name,
        })
        .collect())
}

#[tauri::command]
pub fn clipboard_tag_create(name: String, color: Option<String>) -> Result<Vec<TagInfo>, String> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() {
        return Err("标签名不能为空".into());
    }
    let conn = db()?;
    conn.execute(
        "INSERT OR REPLACE INTO saved_tags (name, color) VALUES (?1, ?2)",
        params![trimmed, color],
    )
    .map_err(|e| e.to_string())?;
    drop(conn);
    clipboard_tags()
}

#[tauri::command]
pub fn clipboard_tag_rename(old_name: String, new_name: String) -> Result<Vec<TagInfo>, String> {
    let old_name = old_name.trim().to_string();
    let new_name = new_name.trim().to_string();
    if old_name.is_empty() || new_name.is_empty() {
        return Err("标签名不能为空".into());
    }
    let conn = db()?;
    let color: Option<String> = conn
        .query_row(
            "SELECT color FROM saved_tags WHERE name = ?1",
            params![old_name],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();
    conn.execute("DELETE FROM saved_tags WHERE name = ?1", params![old_name])
        .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO saved_tags (name, color) VALUES (?1, ?2)",
        params![new_name, color],
    )
    .map_err(|e| e.to_string())?;

    let mut stmt = conn
        .prepare("SELECT id, tags FROM clipboard_history")
        .map_err(|e| e.to_string())?;
    let rows: Vec<(i64, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    for (id, raw) in rows {
        let mut tags = read_tags(&raw);
        if let Some(slot) = tags.iter_mut().find(|t| **t == old_name) {
            *slot = new_name.clone();
            write_tags(&conn, id, &tags)?;
        }
    }
    drop(conn);
    clipboard_tags()
}

#[tauri::command]
pub fn clipboard_tag_delete(name: String) -> Result<Vec<TagInfo>, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("标签名不能为空".into());
    }
    let conn = db()?;
    conn.execute("DELETE FROM saved_tags WHERE name = ?1", params![name])
        .map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT id, tags FROM clipboard_history")
        .map_err(|e| e.to_string())?;
    let rows: Vec<(i64, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    for (id, raw) in rows {
        let mut tags = read_tags(&raw);
        let before = tags.len();
        tags.retain(|t| t != &name);
        if tags.len() != before {
            write_tags(&conn, id, &tags)?;
        }
    }
    drop(conn);
    clipboard_tags()
}

/// 手动新增一条文字条目（标签管理页的「+」）。
///
/// 与系统剪贴板无关：不进剪贴板、不触发粘贴，只落库。来源记为「手动」，
/// 这样列表里能看出它不是复制来的。
#[tauri::command]
pub async fn clipboard_create_entry(text: String, tags: Vec<String>) -> Result<i64, String> {
    let body = text.replace("\r\n", "\n").replace('\r', "\n");
    if body.trim().is_empty() {
        return Err("内容不能为空".into());
    }
    let content: String = body.trim().chars().take(MAX_TEXT_BYTES).collect();
    let kind = if looks_like_code(&content) { "code" } else { "text" };
    let conn = db()?;
    let now = now_ms();
    insert_manual_entry(&conn, kind, &content, &normalize_tags(tags), now)
        .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

/// 手动新增一条文字条目（抽出来便于测试：`last_used_at` 曾是 NULL 触发过
/// `NOT NULL constraint failed`，这类列必须显式给值）。
fn insert_manual_entry(
    conn: &Connection,
    kind: &str,
    content: &str,
    tags: &[String],
    now: i64,
) -> rusqlite::Result<()> {
    let hash = hash_content(kind, content);
    let preview = preview_of_text(content);
    conn.execute(
        "INSERT INTO clipboard_history
           (content_type, content, html_content, source_app, source_app_path,
            timestamp, preview, is_pinned, content_hash, tags, note, use_count,
            last_used_at, created_at, sort_at, is_external, pinned_order, tags_updated_at)
         VALUES (?1, ?2, NULL, '手动', NULL, ?3, ?4, 0, ?5, ?6, '', 0, 0, ?3, ?3, 0, 0, ?3)",
        params![
            kind,
            content,
            now,
            preview,
            hash,
            serde_json::to_string(tags).unwrap_or_else(|_| "[]".into()),
        ],
    )?;
    Ok(())
}

/// 编辑一条已有条目（标签管理页的铅笔按钮）。
///
/// 只允许改**文字类**条目：图片是附件、文件是路径列表、富文本改文本会和
/// html_content 脱节，这三类一律拒绝并给出可读原因。
#[tauri::command]
pub async fn clipboard_update_entry(id: i64, text: String, tags: Vec<String>) -> Result<Vec<String>, String> {
    let body = text.replace("\r\n", "\n").replace('\r', "\n");
    if body.trim().is_empty() {
        return Err("内容不能为空".into());
    }
    let content: String = body.trim().chars().take(MAX_TEXT_BYTES).collect();
    let conn = db()?;
    let kind: String = conn
        .query_row(
            "SELECT content_type FROM clipboard_history WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .map_err(|_| "这条已经不在库里了".to_string())?;
    if !matches!(kind.as_str(), "text" | "code" | "url") {
        return Err("图片、文件与富文本条目不支持编辑".into());
    }
    let next_kind = if looks_like_code(&content) { "code" } else { "text" };
    let tags = normalize_tags(tags);
    let preview = preview_of_text(&content);
    let hash = hash_content(next_kind, &content);
    let now = now_ms();
    conn.execute(
        "UPDATE clipboard_history
            SET content_type = ?1, content = ?2, preview = ?3, content_hash = ?4,
                tags = ?5, tags_updated_at = ?6
          WHERE id = ?7",
        params![
            next_kind,
            content,
            preview,
            hash,
            serde_json::to_string(&tags).map_err(|e| e.to_string())?,
            now,
            id
        ],
    )
    .map_err(|e| e.to_string())?;
    for tag in &tags {
        let _ = conn.execute(
            "INSERT OR IGNORE INTO saved_tags (name, color) VALUES (?1, NULL)",
            params![tag],
        );
    }
    Ok(tags)
}

/// 从 TieZ 的库**复制**进我们自己的库（只读打开源库，绝不改它）。
///
/// 导入后条目就是普通条目：可编辑、可打标签、可删除，与 TieZ 再无关系。
/// 图片会按内容寻址复制进我们的 `attachments/`，源文件不动。
#[derive(serde::Serialize)]
pub struct TiezImportReport {
    pub path: String,
    pub imported: usize,
    pub skipped: usize,
    pub attachments: usize,
    pub saved_tags: usize,
    pub errors: Vec<String>,
}

/// TieZ 可能的库位置（按优先级）。
///
/// TieZ 除了默认的 `%APPDATA%\com.tiez.app\clipboard.db`，还支持把数据目录
/// 改到别处：它会在**数据目录**里留一个 `datapath.txt`，里面写着新的目录。
/// 所以这里除了默认目录，还要跟着这个重定向走一遍（用户自定义过位置时才找得到）。
fn tiez_db_candidates() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for base in ["APPDATA", "LOCALAPPDATA"] {
        let Some(root) = std::env::var_os(base) else {
            continue;
        };
        let root = PathBuf::from(root);
        for name in ["com.tiez.app", "TieZ", "tiez"] {
            dirs.push(root.join(name));
        }
    }

    let mut out: Vec<PathBuf> = Vec::new();
    for dir in &dirs {
        // 1. datapath.txt 重定向（内容是自定义数据目录）。
        if let Ok(text) = std::fs::read_to_string(dir.join("datapath.txt")) {
            let custom = text.trim();
            if !custom.is_empty() {
                let db = PathBuf::from(custom).join("clipboard.db");
                if db.exists() {
                    out.push(db);
                }
            }
        }
        // 2. 默认位置。
        let db = dir.join("clipboard.db");
        if db.exists() && !out.contains(&db) {
            out.push(db);
        }
    }
    out
}

fn default_tiez_db() -> Option<PathBuf> {
    tiez_db_candidates().into_iter().next()
}

#[tauri::command]
pub async fn clipboard_import_tiez(path: Option<String>) -> Result<TiezImportReport, String> {
    let src = match path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => default_tiez_db().ok_or_else(|| {
            "没找到 TieZ 的库（%APPDATA%\\com.tiez.app\\clipboard.db）。可以先打开一次 TieZ，或手动填路径。"
                .to_string()
        })?,
    };
    if !src.exists() {
        return Err(format!("文件不存在: {}", src.display()));
    }
    let src_conn = Connection::open_with_flags(&src, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("打不开 TieZ 的库: {e}"))?;
    let conn = db()?;
    import_tiez_rows(&conn, &src_conn, &src.display().to_string())
}

/// 把 TieZ 库里的标签与条目搬进 `conn`（抽出来是为了能对着临时库做测试）。
fn import_tiez_rows(
    conn: &Connection,
    src_conn: &Connection,
    src_label: &str,
) -> Result<TiezImportReport, String> {
    let mut report = TiezImportReport {
        path: src_label.to_string(),
        imported: 0,
        skipped: 0,
        attachments: 0,
        saved_tags: 0,
        errors: Vec::new(),
    };

    // saved_tags 先搬（颜色也带过来）。
    {
        let mut stmt = match src_conn.prepare("SELECT name, color FROM saved_tags") {
            Ok(stmt) => stmt,
            Err(_) => return Err("这个库里没有 saved_tags 表，确认选的是 TieZ 的 clipboard.db".into()),
        };
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows.flatten() {
            let changed = conn
                .execute(
                    "INSERT INTO saved_tags (name, color) VALUES (?1, ?2)
                     ON CONFLICT(name) DO NOTHING",
                    params![row.0, row.1],
                )
                .unwrap_or(0);
            report.saved_tags += changed;
        }
    }

    // 条目：按列名取，缺列用默认值（TieZ 各版本的列不完全一样）。
    let mut stmt = src_conn
        .prepare(
            "SELECT content_type, content, html_content, source_app, source_app_path,
                    timestamp, preview, is_pinned, tags, use_count
               FROM clipboard_history
              ORDER BY id ASC",
        )
        .map_err(|e| format!("读 TieZ 的条目失败: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(TiezRow {
                kind: row.get(0)?,
                content: row.get(1)?,
                html: row.get(2)?,
                app: row.get::<_, Option<String>>(3)?.unwrap_or_else(|| "TieZ".into()),
                app_path: row.get(4)?,
                timestamp: row.get(5)?,
                preview: row.get::<_, Option<String>>(6)?.unwrap_or_default(),
                pinned: row.get::<_, Option<i64>>(7)?.unwrap_or(0),
                tags: row.get::<_, Option<String>>(8)?.unwrap_or_else(|| "[]".into()),
                use_count: row.get::<_, Option<i64>>(9)?.unwrap_or(0),
            })
        })
        .map_err(|e| e.to_string())?;

    for row in rows.flatten() {
        let mut content = row.content;
        let kind = match row.kind.as_str() {
            "url" => "text".to_string(),
            other if matches!(other, "text" | "code" | "rich_text" | "file") => other.to_string(),
            "image" => {
                // 源库里图片存的是绝对路径；复制进我们的附件目录并改写成相对路径。
                let source = PathBuf::from(&content);
                match std::fs::read(&source)
                    .ok()
                    .and_then(|bytes| write_attachment_bytes(&bytes, &source))
                {
                    Some(rel) => {
                        report.attachments += 1;
                        content = rel;
                        "image".to_string()
                    }
                    None => {
                        report.errors.push(format!("跳过一张图片（源文件读不到）: {content}"));
                        continue;
                    }
                }
            }
            other => {
                report.errors.push(format!("跳过未知类型 {other}"));
                continue;
            }
        };

        let dup: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM clipboard_history
                  WHERE content_type = ?1 AND content = ?2 AND timestamp = ?3",
                params![kind, content, row.timestamp],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if dup > 0 {
            report.skipped += 1;
            continue;
        }

        let tags = normalize_tags(read_tags(&row.tags));
        let hash = hash_content(&kind, &content);
        let preview = if row.preview.trim().is_empty() {
            match kind.as_str() {
                "image" => "图片".to_string(),
                _ => preview_of_text(&content),
            }
        } else {
            row.preview
        };
        let created = row.timestamp;
        let inserted = conn.execute(
            "INSERT INTO clipboard_history
               (content_type, content, html_content, source_app, source_app_path,
                timestamp, preview, is_pinned, content_hash, tags, note, use_count,
                last_used_at, created_at, sort_at, is_external, pinned_order, tags_updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, '', ?11, 0, ?12, ?12, 0, 0, 0)",
            params![
                kind,
                content,
                row.html,
                row.app,
                row.app_path,
                row.timestamp,
                preview,
                if row.pinned != 0 { 1 } else { 0 },
                hash,
                serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into()),
                row.use_count,
                created
            ],
        );
        match inserted {
            Ok(_) => {
                report.imported += 1;
                for tag in &tags {
                    let _ = conn.execute(
                        "INSERT OR IGNORE INTO saved_tags (name, color) VALUES (?1, NULL)",
                        params![tag],
                    );
                }
            }
            Err(e) => report.errors.push(format!("插入失败: {e}")),
        }
    }

    Ok(report)
}

struct TiezRow {
    kind: String,
    content: String,
    html: Option<String>,
    app: String,
    app_path: Option<String>,
    timestamp: i64,
    preview: String,
    pinned: i64,
    tags: String,
    use_count: i64,
}

/// 导出成 TieZ 能直接打开的库（`<目录>/clipboard.db` + `<目录>/attachments/`）。
///
/// 只写一个新文件，不动我们的库、也不动 TieZ 原来的库。图片按**绝对路径**写进
/// `content`（TieZ 就是这么存的），所以把导出的附件一起拷走即可。
#[derive(serde::Serialize)]
pub struct TiezExportReport {
    pub path: String,
    pub exported: usize,
    pub attachments: usize,
    pub saved_tags: usize,
}

/// TieZ 到 v20 为止的最终表结构（列名与顺序不重要，名字必须齐）。
const TIEZ_SCHEMA: [&str; 12] = [
    "CREATE TABLE IF NOT EXISTS clipboard_history (
        id INTEGER PRIMARY KEY,
        content_type TEXT NOT NULL,
        content TEXT NOT NULL,
        source_app TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        preview TEXT NOT NULL,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        tags TEXT NOT NULL DEFAULT '[]',
        use_count INTEGER NOT NULL DEFAULT 0,
        pinned_order INTEGER NOT NULL DEFAULT 0,
        content_hash INTEGER NOT NULL DEFAULT 0,
        html_content TEXT,
        is_external INTEGER NOT NULL DEFAULT 0,
        source_app_path TEXT,
        note TEXT NOT NULL DEFAULT '',
        item_hotkey TEXT NOT NULL DEFAULT '',
        item_hotkey_global INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        sort_at INTEGER NOT NULL DEFAULT 0,
        move_to_group_hotkey TEXT NOT NULL DEFAULT '',
        move_to_group_hotkey_global INTEGER NOT NULL DEFAULT 0,
        tags_updated_at INTEGER NOT NULL DEFAULT 0
     )",
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS saved_tags (name TEXT PRIMARY KEY, color TEXT)",
    "CREATE TABLE IF NOT EXISTS entry_tags (
        entry_id INTEGER NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (entry_id, tag)
     )",
    "CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     )",
    "CREATE INDEX IF NOT EXISTS idx_clipboard_history_sort ON clipboard_history(sort_at DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_clipboard_history_pinned ON clipboard_history(is_pinned DESC, pinned_order DESC)",
    "CREATE INDEX IF NOT EXISTS idx_clipboard_history_type ON clipboard_history(content_type)",
    "CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag)",
    "CREATE TABLE IF NOT EXISTS cloud_sync_tombstones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_uuid TEXT NOT NULL,
        deleted_at INTEGER NOT NULL
     )",
    "CREATE TABLE IF NOT EXISTS cloud_sync_local_index (
        entry_uuid TEXT PRIMARY KEY,
        entry_id INTEGER NOT NULL
     )",
    "PRAGMA user_version = 0",
];

#[tauri::command]
pub async fn clipboard_export_tiez(path: Option<String>) -> Result<TiezExportReport, String> {
    let dir = {
        let raw = path.unwrap_or_default();
        let raw = raw.trim();
        if raw.is_empty() {
            // 没给目录就导到剪贴板目录下的 `export-<时间戳>`：
            // 设置页没有目录选择器（没装 plugin-dialog），而「打开文件夹」
            // 打的正是剪贴板目录，用户点一下就能看到导出的库。
            let base = DB_PATH
                .get()
                .and_then(|p| p.parent().map(|p| p.to_path_buf()))
                .ok_or_else(|| "剪贴板目录还没准备好".to_string())?;
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            base.join(format!("export-{stamp}"))
        } else {
            PathBuf::from(raw)
        }
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目录失败: {e}"))?;
    let attach_dir = dir.join("attachments");
    std::fs::create_dir_all(&attach_dir).map_err(|e| format!("建附件目录失败: {e}"))?;
    let db_path = dir.join("clipboard.db");
    if db_path.exists() {
        // 不覆盖已有文件：TieZ 的库可能是用户真正在用的那个。
        return Err(format!("{} 已存在，换一个目录", db_path.display()));
    }

    let conn = db()?;
    let out = Connection::open(&db_path).map_err(|e| format!("建库失败: {e}"))?;
    tune_conn(&out).map_err(|e| e.to_string())?;
    for sql in TIEZ_SCHEMA {
        out.execute(sql, []).map_err(|e| format!("建表失败: {e}"))?;
    }
    // 标成「已经迁移到最新」，否则 TieZ 启动时会按版本再跑一遍迁移。
    for version in 1..=20 {
        let _ = out.execute(
            "INSERT OR IGNORE INTO schema_migrations (version) VALUES (?1)",
            rusqlite::params![version],
        );
    }

    let mut exported = 0usize;
    let mut attachments = 0usize;
    {
        let mut stmt = conn
            .prepare(
                "SELECT content_type, content, html_content, source_app, source_app_path,
                        timestamp, preview, is_pinned, tags, use_count, pinned_order,
                        created_at, sort_at, last_used_at, note
                   FROM clipboard_history
                  ORDER BY sort_at ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let kind: String = row.get(0).map_err(|e| e.to_string())?;
            let mut content: String = row.get(1).map_err(|e| e.to_string())?;
            if kind == "image" {
                // 我们的库里是相对路径，TieZ 读绝对路径：把文件拷到导出目录再写绝对路径。
                let src = resolve_attachment(&content);
                if let Ok(bytes) = std::fs::read(&src) {
                    let name = Path::new(&src)
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| format!("img_{:016x}.png", fnv1a64(&[content.as_bytes()])));
                    let dst = attach_dir.join(&name);
                    if std::fs::write(&dst, &bytes).is_ok() {
                        content = dst.to_string_lossy().to_string();
                        attachments += 1;
                    }
                }
            }
            let written = out.execute(
                "INSERT INTO clipboard_history (
                    content_type, content, html_content, source_app, source_app_path,
                    timestamp, preview, is_pinned, tags, use_count, pinned_order,
                    created_at, sort_at, last_used_at, note, content_hash
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
                rusqlite::params![
                    kind,
                    content,
                    row.get::<_, Option<String>>(2).map_err(|e| e.to_string())?,
                    row.get::<_, String>(3).map_err(|e| e.to_string())?,
                    row.get::<_, Option<String>>(4).map_err(|e| e.to_string())?,
                    row.get::<_, i64>(5).map_err(|e| e.to_string())?,
                    row.get::<_, String>(6).map_err(|e| e.to_string())?,
                    row.get::<_, i64>(7).map_err(|e| e.to_string())?,
                    row.get::<_, String>(8).map_err(|e| e.to_string())?,
                    row.get::<_, i64>(9).map_err(|e| e.to_string())?,
                    row.get::<_, i64>(10).map_err(|e| e.to_string())?,
                    row.get::<_, i64>(11).map_err(|e| e.to_string())?,
                    row.get::<_, i64>(12).map_err(|e| e.to_string())?,
                    row.get::<_, i64>(13).map_err(|e| e.to_string())?,
                    row.get::<_, String>(14).map_err(|e| e.to_string())?,
                    hash_content(&kind, &content),
                ],
            );
            if written.is_ok() {
                exported += 1;
            }
        }
    }

    let mut saved = 0usize;
    if let Ok(mut stmt) = conn.prepare("SELECT name, color FROM saved_tags") {
        if let Ok(mut rows) = stmt.query([]) {
            while let Ok(Some(row)) = rows.next() {
                let name: String = row.get(0).unwrap_or_default();
                let color: Option<String> = row.get(1).ok();
                if out
                    .execute(
                        "INSERT OR REPLACE INTO saved_tags (name, color) VALUES (?1, ?2)",
                        rusqlite::params![name, color],
                    )
                    .is_ok()
                {
                    saved += 1;
                }
            }
        }
    }

    Ok(TiezExportReport {
        path: db_path.to_string_lossy().to_string(),
        exported,
        attachments,
        saved_tags: saved,
    })
}

/// 在资源管理器里打开剪贴板数据目录（设置页「打开文件夹」按钮）。
#[tauri::command]
pub async fn clipboard_open_folder() -> Result<String, String> {
    let dir = ATTACH_DIR
        .get()
        .and_then(|dir| dir.parent())
        .map(|p| p.to_path_buf())
        .ok_or_else(|| "剪贴板存储尚未初始化".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目录失败: {e}"))?;
    // explorer.exe 对已存在的目录会直接打开；用 spawn 避免阻塞命令线程。
    std::process::Command::new("explorer.exe")
        .arg(&dir)
        .spawn()
        .map_err(|e| format!("打开文件夹失败: {e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn clipboard_stats() -> Result<Stats, String> {
    let conn = db()?;
    let count = |kind: &str| -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM clipboard_history WHERE content_type = ?1",
            params![kind],
            |row| row.get(0),
        )
        .unwrap_or(0)
    };
    let total = conn
        .query_row("SELECT COUNT(*) FROM clipboard_history", [], |row| row.get(0))
        .unwrap_or(0);

    let attachment_bytes = ATTACH_DIR
        .get()
        .and_then(|dir| std::fs::read_dir(dir).ok())
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .filter_map(|e| e.metadata().ok())
                .filter(|m| m.is_file())
                .map(|m| m.len())
                .sum::<u64>()
        })
        .unwrap_or(0);

    Ok(Stats {
        total,
        text: count("text"),
        rich_text: count("rich_text"),
        image: count("image"),
        file: count("file"),
        attachment_bytes,
        db_path: DB_PATH
            .get()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
    })
}

// ---------------------------------------------------------------------------
// 悬停预览窗
// ---------------------------------------------------------------------------

/// 悬停预览窗的内容。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPayload {
    pub text: String,
    /// 右上角那行灰色小字：类型 + 来源应用。
    pub meta: String,
    /// 图片条目的缩略 data URL；有图时前端先画图、再画文字（图片的 content 是附件路径，
    /// 光显示路径没有意义）。
    pub image: Option<String>,
    /// 调用方（岛）自己的主题（`dark` / `light`）：独立窗口拿它铺变量，
    /// 避免本窗口的 settings store 只在创建时 hydrate 一次、切主题后串色。
    pub theme: Option<String>,
    /// `preview`（悬停预览）或 `toast`（复制/粘贴提示）。
    pub mode: String,
}

/// 复制/粘贴提示的内容：交给岛自己的「新通知提醒」窗展示。
///
/// 之前用 `clip-preview` 自建了一个固定时长的提示窗，实测在别人的应用里粘贴时
/// 那个窗口既抢不到焦点、也容易被自己隐藏；用户直接点出「调用当前已有的通知窗口最简单」
/// —— 岛的通知提醒本来就是「短暂展开显示内容」的成熟形态，复用它可以顺带继承
/// 主题、圆角、动画与停留时长。
/// 外部粘贴事件的载荷（钩子线程 → 岛）。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PastePayload {
    /// 这次粘出去的纯文本预览（读不到剪贴板时为空串）。
    pub preview: String,
}

/// 外部复制（Ctrl+C）被采集时的负载：只给内容与类型，
/// 标题文案与提示样式（岛内提醒 / 悬浮小窗）都由前端按设置决定。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedPayload {
    pub kind: String,
    pub preview: String,
}

/// 去掉 Windows 11 给无边框窗口画的那圈 1px 边框。
///
/// `decorations(false)` + `transparent(true)` 之后 DWM 仍会画一条系统边框，
/// 它正好落在窗口矩形上 —— 用户看到的就是「一圈和窗口一样大的矩形边框」。
/// `DWMWA_BORDER_COLOR` 设成 `DWMWA_COLOR_NONE` 可以让 DWM 不画它。
#[cfg(windows)]
fn kill_window_border(window: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_BORDER_COLOR};
    let Ok(handle) = window.hwnd() else {
        return;
    };
    // DWMWA_COLOR_NONE = 0xFFFFFFFE：明确要求不画边框。
    let none: u32 = 0xFFFF_FFFE;
    unsafe {
        let _ = DwmSetWindowAttribute(
            HWND(handle.0),
            DWMWA_BORDER_COLOR,
            &none as *const u32 as *const core::ffi::c_void,
            4,
        );
    }
}

#[cfg(not(windows))]
fn kill_window_border(_window: &tauri::WebviewWindow) {}
/// 用窗口区域把四个角真正切圆。
///
/// 透明窗口的圆角依赖逐像素 alpha，WebView2 在部分 DPI/显卡组合下会把边角
/// 合成成直角（用户反复看到「矩形直角」）。`SetWindowRgn` 由系统裁剪窗口本身，
/// 不依赖合成层 —— 这条路一定生效。
#[cfg(windows)]
fn apply_round_corners(window: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{CreateRoundRectRgn, SetWindowRgn};
    
    let Ok(handle) = window.hwnd() else {
        return;
    };
    let Ok(size) = window.inner_size() else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    // 这里用**比 CSS 圆角更小**的半径（CSS 是 12）。
    //
    // SetWindowRgn 是 1 位掩码、不做抗锯齿，圆角处会出现阶梯锯齿轮廓。若区域半径
    // 与 CSS 相同，这条硬边正好落在卡片描边上、看得一清二楚；半径取小一点，
    // 硬边就整体落进卡片圆角**外侧的透明区**（那段像素本来就没画东西），
    // 于是用户看到的是 CSS 那圈平滑边缘，锯齿被藏掉了。
    let radius = (6.0 * scale).max(4.0) as i32;
    unsafe {
        let region = CreateRoundRectRgn(
            0,
            0,
            size.width as i32 + 1,
            size.height as i32 + 1,
            radius * 2,
            radius * 2,
        );
        if !region.is_invalid() {
            let _ = SetWindowRgn(HWND(handle.0), region, true);
        }
    }
}

#[cfg(not(windows))]
fn apply_round_corners(_window: &tauri::WebviewWindow) {}
fn preview_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(window) = app.get_webview_window("clip-preview") {
        return Ok(window);
    }
    let window = WebviewWindowBuilder::new(app, "clip-preview", WebviewUrl::App("index.html".into()))
        .title("剪贴板预览")
        .inner_size(320.0, 160.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(false)
        // WebView2 默认给白色底：透明窗里它会在圆角外侧露成一圈白框
        // （用户说的「亮色主题有矩形边框 / 暗色主题是亮窗口」）。
        // 建窗时就把它设成全透明，首帧才是圆的。
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .build()
        .map_err(|e| format!("预览窗创建失败: {e}"))?;

    // 建完立刻掐掉系统边框，否则圆角外会多出一圈矩形线。
    kill_window_border(&window);
    Ok(window)
}

/// 把窗口放到鼠标附近（右下优先，贴边时翻到左上）。
fn place_near_cursor(app: &AppHandle, window: &tauri::WebviewWindow, width: f64, height: f64) {
    // 坐标与尺寸**统一用逻辑像素**。
    //
    // `cursor_position()` 给的是物理像素，而 `set_position/set_size` 会按监视器
    // 缩放再换算一次；混用（物理位置 + 逻辑尺寸）在 125%/150% 缩放下窗口实际只有
    // 算出高度的一半多一点 —— 正文最后一行就被下边框切掉了，正是用户说的
    // 「下边框遮挡文字」「短文本底部留了大边距」的同一个根因。
    let monitor = window.current_monitor().ok().flatten();
    let scale = monitor
        .as_ref()
        .map(|m| m.scale_factor())
        .filter(|s| *s > 0.0)
        .unwrap_or(1.0);
    let cursor_phys = app
        .cursor_position()
        .unwrap_or(PhysicalPosition::new(200.0, 200.0));
    let cursor_x = cursor_phys.x / scale;
    let cursor_y = cursor_phys.y / scale;
    let mut x = cursor_x + 16.0;
    let mut y = cursor_y + 20.0;
    if let Some(monitor) = monitor {
        let size = monitor.size();
        let max_x = size.width as f64 / scale;
        let max_y = size.height as f64 / scale;
        if x + width > max_x {
            x = (cursor_x - width - 16.0).max(0.0);
        }
        if y + height > max_y {
            y = (cursor_y - height - 20.0).max(0.0);
        }
    }
    let _ = window.set_position(LogicalPosition::new(x, y));
}

/// 在鼠标附近弹出预览窗。
///
/// 用户明确要求它可以超出岛体范围 —— 岛是 530×280 的小窗，长文本根本放不下，
/// 所以这里单独开一个无边框置顶窗，跟着光标走。
#[tauri::command]
pub async fn clipboard_preview(
    app: AppHandle,
    text: String,
    meta: String,
    image: Option<String>,
    theme: Option<String>,
) -> Result<(), String> {
    let window = preview_window(&app)?;
    // 窗口自带底色：WebView2 首帧之前是白的，只靠 CSS 会闪一下；
    // 圆角外侧也可能露出这层底。前端按主题传 `#rrggbb`，这里直接设上。
    // 透明窗**不能**设置不透明底色：那会把圆角外侧也涂满，窗口就变回方块
    // （用户反馈「暗色只圆角化了左上角」正是上一版设了不透明底色的后果）。
    // 这里显式设成全透明，保证 CSS 画出的圆角真正生效。
    let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));

    let width = 344.0_f64;
    let height = if image.is_some() {
        // 图片条目：别把图裁成一条缝。344 宽下按 4:3 给到 240 高，
        // 再加上标题行与上下内边距 —— 用户反馈「图片预览窗太小、展示不清楚」。
        312.0
    } else {
        // 文本：344 宽减去左右内边距 20 与滚动条 ≈ 324px；10.5px 字号的汉字
        // 约 10.5px 宽，一行也就是 30 个。之前按 32 估会少算行数，
        // 最后一行正好被下边框切掉（用户反馈「下边框遮挡文字」）。
        // 15.75 = 10.5px × 1.5 行高；23 是标题行；16 是正文上下内边距；+4 是余量。
        // 下限压到 58：短文本（一行）时窗口刚好包住内容，不再留一大块空白；
        // 长文本最多 420，再多就在窗口内部滚动。
        let chars = text.chars().count() as f64;
        let lines = (chars / 30.0).ceil().max(1.0);
        (23.0 + 16.0 + lines * 15.75 + 4.0).clamp(58.0, 420.0)
    };

    let _ = window.set_size(LogicalSize::new(width, height));
    place_near_cursor(&app, &window, width, height);

    let payload = PreviewPayload { text, meta, image, theme, mode: "preview".into() };
    if let Ok(mut slot) = LAST_PREVIEW.lock() {
        *slot = Some(payload.clone());
    }
    window
        .emit("clip-preview:show", payload)
        .map_err(|e| e.to_string())?;
    let _ = window.show();
    let _ = window.set_always_on_top(true);
    apply_round_corners(&window);
    Ok(())
}

/// 图片加载完之后再定一次尺寸。
///
/// 图片是异步解码的，弹出窗口那一刻还不知道它的宽高比，只能先给一个占位高度；
/// 太矮会看不清，太高就留出一大片没有内容的底色（用户反馈「图片预览窗有大的无内容区」）。
/// 前端拿到 `naturalWidth/naturalHeight` 后按比例算好高度再调这里，窗口贴着图片收身。
#[tauri::command]
pub async fn clipboard_preview_resize(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    let Some(window) = app.get_webview_window("clip-preview") else {
        return Ok(());
    };
    let width = width.clamp(120.0, 720.0);
    let height = height.clamp(60.0, 720.0);
    let _ = window.set_size(LogicalSize::new(width, height));
    place_near_cursor(&app, &window, width, height);
    apply_round_corners(&window);
    Ok(())
}

/// 2.5 秒悬浮小窗提示（提示样式的「悬浮小窗」，用户在设置里选）。
///
/// 贴在鼠标旁边、不碰岛 —— 适合岛收起、正在别的应用里连续复制粘贴的时刻。
/// 另一种「通知提醒」样式由前端直接投到岛里，不走这里。
#[tauri::command]
pub async fn clipboard_popup_toast(
    app: AppHandle,
    title: String,
    text: String,
    image: Option<String>,
    theme: Option<String>,
) -> Result<(), String> {
    let window = preview_window(&app)?;
    // 透明窗**不能**设置不透明底色：那会把圆角外侧也涂满，窗口就变回方块
    // （用户反馈「暗色只圆角化了左上角」正是上一版设了不透明底色的后果）。
    // 这里显式设成全透明，保证 CSS 画出的圆角真正生效。
    let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));

    let width = 320.0_f64;
    // 有图时给到 240：与预览窗里的 `maxHeight: 240` 对齐，不然图片被裁。
    let height = if image.is_some() { 240.0 } else { 62.0 };
    let _ = window.set_size(LogicalSize::new(width, height));
    place_near_cursor(&app, &window, width, height);

    // 连续复制两次时，前一次的定时器不能把后一次的提示提前收走。
    let seq = TOAST_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let payload = PreviewPayload { text, meta: title, image, theme, mode: "toast".into() };
    if let Ok(mut slot) = LAST_PREVIEW.lock() {
        *slot = Some(payload.clone());
    }
    window
        .emit("clip-preview:show", payload)
        .map_err(|e| e.to_string())?;
    let _ = window.show();
    let _ = window.set_always_on_top(true);
    apply_round_corners(&window);

    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(2500));
        if TOAST_SEQ.load(Ordering::SeqCst) == seq {
            if let Some(win) = handle.get_webview_window("clip-preview") {
                let _ = win.hide();
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub fn clipboard_preview_last() -> Option<PreviewPayload> {
    LAST_PREVIEW.lock().ok().and_then(|slot| slot.clone())
}

/// 收起预览窗（鼠标离开条目时由前端调用）。
#[tauri::command]
pub async fn clipboard_preview_hide(app: AppHandle) {
    if let Some(window) = app.get_webview_window("clip-preview") {
        let _ = window.hide();
    }
}

/// 关窗（应用退出）时调用：没开「持久化存储」就把历史清掉。
pub fn clear_on_exit_if_needed() {
    let cfg = config_snapshot();
    if cfg.persistent {
        return;
    }
    if let Ok(conn) = db() {
        let _ = conn.execute("DELETE FROM clipboard_history", []);
    }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        ensure_schema(&conn).unwrap();
        conn
    }

    fn sample(kind: &'static str, content: &str) -> Captured {
        Captured {
            kind,
            content: content.to_string(),
            html: None,
            preview: preview_of_text(content),
        }
    }

    #[test]
    fn schema_is_compatible_with_tiez_columns() {
        let conn = memory_conn();
        let mut stmt = conn.prepare("PRAGMA table_info(clipboard_history)").unwrap();
        let columns: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        for expected in [
            "content_type",
            "content",
            "html_content",
            "source_app",
            "source_app_path",
            "timestamp",
            "preview",
            "is_pinned",
            "content_hash",
            "created_at",
            "sort_at",
        ] {
            assert!(columns.iter().any(|c| c == expected), "缺列 {expected}");
        }
    }

    #[test]
    fn inserts_and_reads_back() {
        let conn = memory_conn();
        let source = SourceApp {
            app: "explorer.exe".into(),
            ..Default::default()
        };
        assert!(insert_entry(&conn, sample("text", "hello"), &source, &Config::default()).unwrap());
        let (content, kind, pinned): (String, String, i64) = conn
            .query_row(
                "SELECT content, content_type, is_pinned FROM clipboard_history",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(content, "hello");
        assert_eq!(kind, "text");
        assert_eq!(pinned, 0);
    }

    #[test]
    fn dedupe_moves_instead_of_duplicating() {
        let conn = memory_conn();
        let source = SourceApp::default();
        insert_entry(&conn, sample("text", "same"), &source, &Config::default()).unwrap();
        insert_entry(&conn, sample("text", "same"), &source, &Config::default()).unwrap();
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM clipboard_history", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 1);
        // 换成不同内容应新增一条。
        insert_entry(&conn, sample("text", "other"), &source, &Config::default()).unwrap();
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM clipboard_history", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 2);
    }

    #[test]
    fn parses_cf_html_fragment_offsets() {
        let body = "<!--StartFragment--><b>Hi</b><!--EndFragment-->";
        let header = format!(
            "Version:0.9\r\nStartHTML:{:010}\r\nEndHTML:{:010}\r\nStartFragment:{:010}\r\nEndFragment:{:010}\r\n",
            0, 0, 0, 0
        );
        // 先拼一次拿到真实长度，再按长度把偏移写回去。
        let placeholder = format!("{header}{body}");
        let start_html = header.len();
        let end_html = placeholder.len();
        let start_frag = start_html + "<!--StartFragment-->".len();
        let end_frag = end_html - "<!--EndFragment-->".len();
        let header = format!(
            "Version:0.9\r\nStartHTML:{start_html:010}\r\nEndHTML:{end_html:010}\r\nStartFragment:{start_frag:010}\r\nEndFragment:{end_frag:010}\r\n"
        );
        let raw = format!("{header}{body}");
        let html = parse_cf_html(raw.as_bytes()).expect("应解析出片段");
        assert_eq!(html, "<b>Hi</b>");
    }

    #[test]
    fn decodes_minimal_dib_to_png() {
        // 2×1 32bpp BI_RGB：左红右绿（BGRA 顺序）。
        let mut dib = vec![0u8; 40];
        dib[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib[4..8].copy_from_slice(&2i32.to_le_bytes());
        dib[8..12].copy_from_slice(&1i32.to_le_bytes());
        dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib[14..16].copy_from_slice(&32u16.to_le_bytes());
        dib.extend_from_slice(&[0, 0, 255, 0, 0, 255, 0, 0]);
        let (png, w, h) = dib_to_png(&dib).expect("应能解出 PNG");
        assert_eq!((w, h), (2, 1));
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));
    }

    #[test]
    fn preview_collapses_whitespace_and_truncates() {
        let long = "word ".repeat(100);
        let preview = preview_of_text(&long);
        assert!(preview.ends_with('…'));
        assert!(!preview.contains("  "));
        assert_eq!(preview_of_text("  a\n b  "), "a b");
    }

    /// 老库（缺 `tags_updated_at` 等后加列）必须在启动时被补齐，
    /// 否则新增/编辑条目会报 `no such column: tags_updated_at` —— 用户实测就是这一条。
    #[test]
    fn migrates_old_database_schema() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE clipboard_history (
                id INTEGER PRIMARY KEY,
                content_type TEXT NOT NULL,
                content TEXT NOT NULL,
                source_app TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                preview TEXT NOT NULL
            );",
        )
        .unwrap();
        ensure_schema(&conn).unwrap();
        let mut stmt = conn.prepare("PRAGMA table_info(clipboard_history)").unwrap();
        let columns: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        for expected in ["tags_updated_at", "tags", "created_at", "sort_at", "source_app_path"] {
            assert!(columns.iter().any(|c| c == expected), "老库补列失败：{expected}");
        }
    }

    /// 手动新增条目：所有 NOT NULL 列都要有值（回归 `last_used_at` 那次报错）。
    #[test]
    fn manual_entry_inserts_with_all_not_null_columns() {
        let conn = memory_conn();
        let tags = normalize_tags(vec!["API".into(), "API".into(), " ".into()]);
        insert_manual_entry(&conn, "text", "hello@example.com", &tags, 1234).unwrap();
        let (content, tags_text, last_used, created, sort): (String, String, i64, i64, i64) = conn
            .query_row(
                "SELECT content, tags, last_used_at, created_at, sort_at FROM clipboard_history",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(content, "hello@example.com");
        assert_eq!(tags_text, "[\"API\"]");
        assert_eq!(last_used, 0);
        assert_eq!((created, sort), (1234, 1234));
    }

    #[test]
    fn password_managers_are_excluded() {
        let cfg = Config::default();
        let keepass = SourceApp {
            app: "KeePassXC.exe".into(),
            ..Default::default()
        };
        assert!(is_excluded(&keepass, &cfg));
        let editor = SourceApp {
            app: "Code.exe".into(),
            ..Default::default()
        };
        assert!(!is_excluded(&editor, &cfg));
    }

    /// 对着「TieZ 形状」的库跑导入：url 归一成 text、标签一起搬、重复导入不重复。
    #[test]
    fn imports_tiez_shape_database() {
        let dir = std::env::temp_dir().join(format!("clip-tiez-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("tiez.db");
        let _ = std::fs::remove_file(&path);
        {
            let src = Connection::open(&path).unwrap();
            src.execute_batch(
                "CREATE TABLE clipboard_history (
                    id INTEGER PRIMARY KEY,
                    content_type TEXT NOT NULL,
                    content TEXT NOT NULL,
                    source_app TEXT NOT NULL,
                    timestamp INTEGER NOT NULL,
                    preview TEXT NOT NULL,
                    is_pinned INTEGER NOT NULL DEFAULT 0,
                    tags TEXT NOT NULL DEFAULT '[]',
                    use_count INTEGER NOT NULL DEFAULT 0,
                    pinned_order INTEGER NOT NULL DEFAULT 0,
                    content_hash INTEGER NOT NULL DEFAULT 0,
                    html_content TEXT,
                    is_external INTEGER NOT NULL DEFAULT 0,
                    source_app_path TEXT
                );
                CREATE TABLE saved_tags (name TEXT PRIMARY KEY, color TEXT);
                INSERT INTO saved_tags VALUES ('Codex', '#7EA6FF');
                INSERT INTO clipboard_history
                    (content_type, content, source_app, timestamp, preview, tags)
                VALUES
                    ('text', 'hello', 'chrome.exe', 1000, 'hello', '[\"API\"]'),
                    ('url', 'https://example.com', 'chrome.exe', 2000, 'https://example.com', '[]'),
                    ('code', 'fn main() {}', 'Code.exe', 3000, 'fn main() {}', '[\"Codex\"]');",
            )
            .unwrap();
        }

        let dst = memory_conn();
        let src = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let report = import_tiez_rows(&dst, &src, "tiez.db").unwrap();
        assert_eq!(report.imported, 3, "三条都应导入: {:?}", report.errors);
        assert_eq!(report.skipped, 0);

        // url 归一成 text（我们只有 text/code/rich_text/image/file 五类）。
        let url_kind: String = dst
            .query_row(
                "SELECT content_type FROM clipboard_history WHERE content = 'https://example.com'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(url_kind, "text");

        // 标签在导入后被登记，条目上也还在。
        let tag_count: i64 = dst
            .query_row("SELECT COUNT(*) FROM saved_tags", [], |r| r.get(0))
            .unwrap();
        assert!(tag_count >= 2, "saved_tags 应包含 Codex 与 API，实际 {tag_count}");

        // 再导一次：全部跳过，不重复。
        let again = import_tiez_rows(&dst, &src, "tiez.db").unwrap();
        assert_eq!(again.imported, 0);
        assert_eq!(again.skipped, 3);
        let total: i64 = dst
            .query_row("SELECT COUNT(*) FROM clipboard_history", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 3);

        drop(src);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

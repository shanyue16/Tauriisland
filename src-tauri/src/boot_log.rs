//! 启动期日志（release 版没有控制台，出了问题只能看文件）。
//!
//! 症状背景：非提权启动时窗口完全不出现、也不报错；提权启动却正常。
//! release 构建的 `windows_subsystem = "windows"` 把 stderr 全部丢掉了，
//! 所以启动前几步必须自己落盘，否则只能靠猜。
//!
//! 日志位置按优先级探测（每处都要真的写一次才算可用）：
//!   1. `%LOCALAPPDATA%\Tauriisland\logs\startup.log`
//!   2. exe 同目录 `startup.log`
//!   3. `%TEMP%\Tauriisland-logs\startup.log`
//!
//! 为什么要多条：用户侧那次失败**连一行日志都没写出来**，说明当时的进程连
//! `%LOCALAPPDATA%` 都写不了 —— 这与 http 插件初始化报的 `os error 5`（同一个
//! 目录建 cache/.cookies）是同一个根因。单点写日志等于对最要紧的那种故障失明。

use std::collections::VecDeque;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

const MAX_BYTES: u64 = 512 * 1024;

/// 前端「开发者」页最多能看多少行 —— 内存里留这么多，避免每次都读盘。
const RING_CAP: usize = 600;

static LOG_FILE: OnceLock<Option<PathBuf>> = OnceLock::new();

/// 内存环形缓冲：设置页要能实时看到日志，而「写入本地文件」是可以关掉的
/// （有些人不希望应用往磁盘上留痕迹），关掉之后仍要能在界面上看到本次运行的日志。
static RING: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

/// 是否把日志追加到磁盘。默认开；可在设置页「开发者」里关掉。
static PERSIST: AtomicBool = AtomicBool::new(true);

fn candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(v) = std::env::var_os("LOCALAPPDATA") {
        out.push(PathBuf::from(v).join("Tauriisland").join("logs"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.to_path_buf());
        }
    }
    out.push(std::env::temp_dir().join("Tauriisland-logs"));
    out
}

/// 挑一个真的能写的日志文件；全程只挑一次。
fn resolve() -> Option<&'static PathBuf> {
    LOG_FILE
        .get_or_init(|| {
            for dir in candidates() {
                if std::fs::create_dir_all(&dir).is_err() {
                    continue;
                }
                let file = dir.join("startup.log");
                let probe = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&file);
                if probe.is_ok() {
                    // 把上一次运行留下的尾部读进内存缓冲，设置页一打开就有历史，
                    // 而不是只有本次启动这几行。
                    if let Ok(text) = std::fs::read_to_string(&file) {
                        let all: Vec<String> = text.lines().map(|s| s.to_string()).collect();
                        let start = all.len().saturating_sub(RING_CAP);
                        if let Ok(mut ring) = RING.lock() {
                            for line in &all[start..] {
                                ring.push_back(line.clone());
                            }
                        }
                    }
                    return Some(file);
                }
            }
            None
        })
        .as_ref()
}

/// 当前实际使用的日志文件（前端「开发者」页要显示）。
pub fn log_path() -> Option<PathBuf> {
    resolve().cloned()
}

/// 日志文件的人类可读位置，日志不可用时说明原因。
pub fn log_hint() -> String {
    match log_path() {
        Some(p) => p.display().to_string(),
        None => "（日志文件不可写：%LOCALAPPDATA% / exe 目录 / %TEMP% 全部写入失败）".to_string(),
    }
}

/// 追加一行启动日志。任何失败都静默 —— 日志本身绝不能拖垮启动。
pub fn log(msg: &str) {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let line = format!("[{ms}] [pid {}] {msg}", std::process::id());
    push_ring(line.clone());

    if !persist() {
        return;
    }
    let Some(file) = resolve() else {
        return;
    };
    if let Some(dir) = file.parent() {
        if let Ok(meta) = std::fs::metadata(file) {
            if meta.len() > MAX_BYTES {
                let _ = std::fs::rename(file, dir.join("startup.old.log"));
            }
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
    {
        let _ = writeln!(f, "{line}");
    }
}

fn push_ring(line: String) {
    if let Ok(mut ring) = RING.lock() {
        if ring.len() >= RING_CAP {
            ring.pop_front();
        }
        ring.push_back(line);
    }
}

/// 当前是否把日志写入磁盘。
pub fn persist() -> bool {
    PERSIST.load(Ordering::Relaxed)
}

/// 开关磁盘日志。关掉只影响**之后**的行，已经写下的不动。
/// 值没变时直接返回 —— 前端多处会重复下发，别把日志刷成噪音。
pub fn set_persist(enabled: bool) {
    if persist() == enabled {
        return;
    }
    PERSIST.store(enabled, Ordering::Relaxed);
    log(&format!("log persist -> {enabled}"));
}

/// 环境自检：把「用户侧到底哪个目录不可写」一次性记清楚。
///
/// 这一步镜像 http 插件 setup 里做的事（`app_cache_dir` → `create_dir_all` →
/// 打开 `.cookies`），失败只记不拦 —— 但失败原因会留在日志里。
pub fn self_check(identifier: &str) {
    log(&format!(
        "self-check: exe={:?} cwd={:?}",
        std::env::current_exe().ok(),
        std::env::current_dir().ok()
    ));
    log(&format!(
        "self-check: LOCALAPPDATA={:?} TEMP={:?} log={}",
        std::env::var_os("LOCALAPPDATA"),
        std::env::var_os("TEMP"),
        log_hint()
    ));

    let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) else {
        log("self-check: LOCALAPPDATA 未定义");
        return;
    };

    for dir in [local.join(identifier), local.join(identifier).join("cache")] {
        match std::fs::create_dir_all(&dir) {
            Ok(()) => log(&format!("self-check: mkdir ok {}", dir.display())),
            Err(e) => log(&format!(
                "self-check: mkdir FAILED {} -> {e} (raw={:?})",
                dir.display(),
                e.raw_os_error()
            )),
        }
    }

    let cookie = local.join(identifier).join("cache").join(".cookies");
    match std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .open(&cookie)
    {
        Ok(f) => {
            log(&format!("self-check: open ok {}", cookie.display()));
            drop(f);
        }
        Err(e) => log(&format!(
            "self-check: open FAILED {} -> {e} (raw={:?})",
            cookie.display(),
            e.raw_os_error()
        )),
    }

    let log_dir = local.join("Tauriisland").join("logs");
    let probe = log_dir.join("write-probe.tmp");
    match std::fs::write(&probe, b"ok") {
        Ok(()) => {
            log(&format!("self-check: log dir writable {}", log_dir.display()));
            let _ = std::fs::remove_file(&probe);
        }
        Err(e) => log(&format!(
            "self-check: log dir NOT writable {} -> {e} (raw={:?})",
            log_dir.display(),
            e.raw_os_error()
        )),
    }

    // 完整性级别是这类故障的分水岭：Low(0x1000) 说明进程被某个受限沙箱启动
    // （DSH 沙箱、部分安全软件），它写自己用户的 AppData 也会被拒；
    // Medium(0x2000) 才是资源管理器双击的正常结果。
    match integrity_rid() {
        Some(rid) => log(&format!(
            "self-check: integrity={} (0x{rid:X}) {}",
            integrity_name(rid),
            if rid < 0x2000 {
                "→ 进程运行在受限/低完整性环境，AppData 写入必被拒"
            } else {
                ""
            }
        )),
        None => log("self-check: integrity=未知（GetTokenInformation 失败）"),
    }
}

/// 当前进程令牌的完整性级别 RID（0x1000=Low，0x2000=Medium，0x3000=High…）。
#[cfg(windows)]
pub fn integrity_rid() -> Option<u32> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Security::{
        GetTokenInformation, TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token = windows::Win32::Foundation::HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;

        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed);
        if needed == 0 {
            let _ = CloseHandle(token);
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        let ok = GetTokenInformation(
            token,
            TokenIntegrityLevel,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            needed,
            &mut needed,
        );
        let _ = CloseHandle(token);
        ok.ok()?;

        let label = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
        let sid = label.Label.Sid;
        if sid.is_invalid() {
            return None;
        }
        // SID: RevisionCount(1) + SubAuthorityCount(1) + IdentifierAuthority(6) + SubAuthority[n*4]
        let count = *((sid.0 as *const u8).add(1)) as usize;
        if count == 0 {
            return None;
        }
        let base = (sid.0 as *const u8).add(8);
        let rid = *(base.add((count - 1) * 4) as *const u32);
        Some(rid)
    }
}

#[cfg(not(windows))]
pub fn integrity_rid() -> Option<u32> {
    None
}

pub fn integrity_name(rid: u32) -> &'static str {
    match rid {
        0x0000 => "Untrusted",
        0x1000 => "Low",
        0x2000 => "Medium",
        0x2100 => "Medium-Plus",
        0x3000 => "High",
        0x4000 => "System",
        _ => "Other",
    }
}

/// 读最近 `max_lines` 行（前端「开发者」页用）。
///
/// 优先用内存环形缓冲：关掉磁盘日志时界面也要能看到；缓冲为空（比如刚启动、
/// 或日志被清空）才回去读文件补一次历史。
pub fn tail(max_lines: usize) -> Vec<String> {
    if let Ok(ring) = RING.lock() {
        if !ring.is_empty() {
            let start = ring.len().saturating_sub(max_lines);
            return ring.iter().skip(start).cloned().collect();
        }
    }
    let Some(file) = log_path() else {
        return Vec::new();
    };
    let Ok(text) = std::fs::read_to_string(&file) else {
        return Vec::new();
    };
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].iter().map(|s| s.to_string()).collect()
}

/// 清空当前日志（内存缓冲 + 磁盘文件）。
pub fn clear() -> std::io::Result<()> {
    if let Ok(mut ring) = RING.lock() {
        ring.clear();
    }
    if let Some(file) = log_path() {
        if file.exists() {
            std::fs::write(&file, b"")?;
        }
    }
    Ok(())
}

/// 把当前可见的日志导出成一个独立文件，返回落盘路径。
///
/// 不给用户选目录（不想为此再拉一个 dialog 插件）：优先 `Downloads`，
/// 退到 `%LOCALAPPDATA%\Tauriisland\logs`。
pub fn export() -> Result<PathBuf, String> {
    let lines = tail(RING_CAP);
    if lines.is_empty() {
        return Err("当前没有日志可导出".into());
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let name = format!("tauriisland-log-{stamp}.txt");
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE") {
        dirs.push(PathBuf::from(home).join("Downloads"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local).join("Tauriisland").join("logs"));
    }
    dirs.push(std::env::temp_dir().join("Tauriisland-logs"));

    let mut last_err = String::from("没有可写目录");
    for dir in dirs {
        if std::fs::create_dir_all(&dir).is_err() {
            continue;
        }
        let path = dir.join(&name);
        match std::fs::write(&path, lines.join("\n") + "\n") {
            Ok(()) => return Ok(path),
            Err(e) => last_err = format!("{}: {e}", path.display()),
        }
    }
    Err(last_err)
}

/// 用资源管理器定位到日志文件（设置页「打开所在文件夹」）。
pub fn reveal(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 0x0800_0000 = CREATE_NO_WINDOW：不要为此弹一个黑色控制台
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", path.display()))
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let dir = path.parent().unwrap_or(path);
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// panic 落盘：setup 里 panic 在 release 里是完全静默的（没有控制台）。
pub fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = info.to_string();
        log(&format!("PANIC: {msg}"));
        // 静默消失对用户是最坏的结果：弹一次框告诉他去哪儿看日志。
        let hint = match integrity_rid() {
            Some(rid) if rid < 0x2000 => format!(
                "\n\n⚠️ 当前进程完整性={}（0x{rid:X}）：它是在受限/沙箱环境里被启动的，\
                 写 %LOCALAPPDATA% 会被拒绝。请用资源管理器直接双击 exe（不要从聊天窗口/预览里点开）。",
                integrity_name(rid)
            ),
            _ => String::new(),
        };
        fail_dialog(&format!(
            "Tauriisland 启动失败：\n\n{}\n\n日志：{}{hint}",
            truncate(&msg, 600),
            log_hint()
        ));
        prev(info);
    }));
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

/// 出错时给一个用户看得见的错误框 —— release 构建没有控制台，
/// 「双击没反应」用户完全无从判断。
#[cfg(windows)]
pub fn fail_dialog(msg: &str) {
    use windows::core::HSTRING;
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let text = HSTRING::from(msg);
    let title = HSTRING::from("Tauriisland");
    unsafe {
        let _ = MessageBoxW(None, &text, &title, MB_OK | MB_ICONERROR);
    }
    log(&format!("fail_dialog shown: {msg}"));
}

#[cfg(not(windows))]
pub fn fail_dialog(_msg: &str) {}

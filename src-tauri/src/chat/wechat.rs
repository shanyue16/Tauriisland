//! 微信会话列表读取（Phase 2）。
//!
//! 数据源：主窗口（`Qt51514QWindowIcon`）里的 `mmui::ChatSessionCell` 列表项。
//! 每个列表项的 UIA `Name` 大致是「标题 / 未读标记 / 摘要 / 时间」堆出来的若干行，
//! 末尾可能带「消息免打扰」。**分行结构是解析的主要依据**，所以这里用的是
//! `uia::Row::raw_name`（保留换行），不是扁平化后的 `name`。
//!
//! 判定规则（与 Atrium 一致，见交接文档 §8.4）：
//! - 首次读取只建基线，不发提醒；
//! - 只有**未读数上升**才算新消息（未读下降、行消失、滚动加载都不算）；
//! - 免打扰会话不发；
//! - 新出现的行只记进基线（滚动会带出更早的会话，否则一滚就刷一串假卡）。

// Phase 4（接 `push_external` / `set_chat_watch`）之前这些 API 还没有调用方，
// 先整体放行，免得每次 `cargo check` 都刷一屏 never used。
#![allow(dead_code)]

use serde::Serialize;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Accessibility::IUIAutomation;
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetWindow, GetWindowLongW, GetWindowThreadProcessId,
    SetForegroundWindow, ShowWindow, GA_ROOTOWNER, GWL_EXSTYLE, GW_OWNER, SW_HIDE, SW_MINIMIZE,
    SW_RESTORE, SW_SHOW, WS_EX_DLGMODALFRAME,
};

use super::uia::{self, WindowInfo};

/// 会话列表项的类名（微信 4.2.0.53 实测：11 行）。
pub const CELL_CLASS: &str = "mmui::ChatSessionCell";

/// 免打扰标记，出现在 Name 末尾。
pub const MUTE_SUFFIX: &str = "消息免打扰";

/// 置顶标记，出现在标题后面。
pub const PIN_TOKEN: &str = "已置顶";

/// 一次最多取回多少行。会话列表远小于这个数，取全量是为了不漏底座。
const ROW_LIMIT: usize = 256;

/// 一行会话。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ChatRow {
    /// 稳定标识：优先用 AutomationId（`session_item_<会话名>`），没有就用标题。
    pub key: String,
    pub title: String,
    pub preview: String,
    /// 时间原文（`12:38` / `昨天 22:27` / `星期三`），不解析成时间戳。
    pub time: String,
    pub unread: u32,
    /// Name 里带 `[有人@我]`。
    pub at_me: bool,
    pub muted: bool,
    pub pinned: bool,
    /// UIA 的 AutomationId 原文，Phase 4 用它做通知去重。
    pub automation_id: String,
}

// ── 解析 ────────────────────────────────────────────────────

/// 解析一个会话单元的 Name。
pub fn parse_row(raw: &str, automation_id: &str) -> ChatRow {
    let mut row = ChatRow {
        automation_id: automation_id.trim().to_string(),
        ..ChatRow::default()
    };

    // 1. 免打扰：Name 末尾（可能隔着空白，理论上不会重复，重复也照剥）
    let mut body = raw.trim().to_string();
    while let Some(rest) = body.strip_suffix(MUTE_SUFFIX) {
        row.muted = true;
        body = rest.trim_end().to_string();
    }

    // 2. 时间：末尾那个词；`昨天 22:27` 是两个词
    let (without_time, time) = take_trailing_time(&body);
    row.time = time;

    // 3. 未读标记与置顶：散在正文里，扫掉并换成换行（也就顺手把标题与摘要分开）
    let (cleaned, unread, at_me, pinned) = strip_markers(&without_time);
    row.unread = unread;
    row.at_me = at_me;
    row.pinned = pinned;

    // 4. 标题 / 摘要
    let lines: Vec<&str> = cleaned
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let (title, preview) = match lines.as_slice() {
        [] => (String::new(), String::new()),
        [only] => split_single_segment(only),
        [first, rest @ ..] => (first.to_string(), rest.join(" ")),
    };
    row.title = strip_rich_text(title.trim());
    row.preview = strip_rich_text(preview.trim());
    row.key = if row.automation_id.is_empty() {
        row.title.clone()
    } else {
        row.automation_id.clone()
    };
    row
}

/// 从末尾取时间标签，返回 (剩下的正文, 时间原文)。
fn take_trailing_time(text: &str) -> (String, String) {
    let trimmed = text.trim_end();
    if let Some((head, last)) = rsplit_word(trimmed) {
        // 「昨天 22:27」「今天 09:05」：先看前面那个词
        if is_hhmm(last) {
            if let Some((head2, prev)) = rsplit_word(head) {
                if prev == "昨天" || prev == "今天" {
                    return (head2.trim_end().to_string(), format!("{prev} {last}"));
                }
            }
        }
        if is_time_token(last) {
            return (head.trim_end().to_string(), last.to_string());
        }
    }
    (trimmed.to_string(), String::new())
}

fn rsplit_word(text: &str) -> Option<(&str, &str)> {
    let trimmed = text.trim_end();
    // 分隔符是「任何空白」：真实 Name 里时间在独立一行，用空格当分隔会漏掉。
    let idx = trimmed.rfind(char::is_whitespace)?;
    let head = &trimmed[..idx];
    let tail = trimmed[idx + 1..].trim();
    if tail.is_empty() {
        None
    } else {
        Some((head, tail))
    }
}

fn is_time_token(token: &str) -> bool {
    is_hhmm(token) || is_weekday(token) || is_month_day(token) || is_year_month_day(token)
}

/// `H:mm` / `HH:mm`
fn is_hhmm(token: &str) -> bool {
    match token.find(':') {
        Some(idx) if idx == 1 || idx == 2 => {
            let (hour, rest) = (&token[..idx], &token[idx + 1..]);
            !hour.is_empty()
                && hour.chars().all(|c| c.is_ascii_digit())
                && rest.len() == 2
                && rest.chars().all(|c| c.is_ascii_digit())
        }
        _ => false,
    }
}

/// `星期三` / `星期天`
fn is_weekday(token: &str) -> bool {
    token
        .strip_prefix("星期")
        .map(|rest| matches!(rest, "一" | "二" | "三" | "四" | "五" | "六" | "日" | "天"))
        .unwrap_or(false)
}

/// `9月30日`
fn is_month_day(token: &str) -> bool {
    let Some((month, rest)) = token.split_once('月') else {
        return false;
    };
    let Some(day) = rest.strip_suffix('日') else {
        return false;
    };
    !month.is_empty()
        && month.chars().all(|c| c.is_ascii_digit())
        && !day.is_empty()
        && day.chars().all(|c| c.is_ascii_digit())
}

/// `2024/9/30`
fn is_year_month_day(token: &str) -> bool {
    let parts: Vec<&str> = token.split('/').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 4 && p.chars().all(|c| c.is_ascii_digit()))
}

/// 扫掉未读标记与置顶标记，返回 (处理后的文本, 未读数, 是否@我, 是否置顶)。
///
/// 认的标记只有三种：`[N条]`（未读）、`[有人@我]`、`[99+]`；`[图片]`/`[视频]`/`[文件]`
/// 这类是摘要内容，原样保留。标记所在位置换成换行，正好把标题与摘要分开。
fn strip_markers(text: &str) -> (String, u32, bool, bool) {
    let mut out = String::with_capacity(text.len());
    let mut unread = 0u32;
    let mut at_me = false;
    let mut rest = text;

    while let Some(open) = rest.find('[') {
        let Some(close_rel) = rest[open..].find(']') else {
            break;
        };
        let close = open + close_rel;
        let token = &rest[open + 1..close];
        out.push_str(&rest[..open]);

        let mut marker = true;
        if token == "有人@我" {
            at_me = true;
            unread = unread.max(1);
        } else if token == "99+" {
            unread = unread.max(99);
        } else if let Some(digits) = token.strip_suffix('条') {
            match digits.parse::<u32>() {
                Ok(n) => unread = unread.max(n),
                Err(_) => marker = false,
            }
        } else {
            marker = false;
        }

        if marker {
            out.push('\n');
        } else {
            out.push_str(&rest[open..=close]);
        }
        rest = &rest[close + 1..];
    }
    out.push_str(rest);

    let pinned = out.contains(PIN_TOKEN);
    let cleaned = if pinned {
        out.replace(PIN_TOKEN, "\n")
    } else {
        out
    };
    (cleaned, unread, at_me, pinned)
}

/// 拿不到分行结构时的兜底：标记被换成换行之后，剩下还在一行的多半是「标题 摘要」。
/// 单个空格的标题（如「铭一 3楼旭宁自选菜🧧」）不会被切坏，只有连续空格才当分隔。
fn split_single_segment(text: &str) -> (String, String) {
    match text.find("  ") {
        Some(idx) => (
            text[..idx].trim().to_string(),
            text[idx..].trim().to_string(),
        ),
        None => (text.trim().to_string(), String::new()),
    }
}

/// 微信偶尔把富文本标记塞进 Name：实测有一条摘要长这样
/// `<span style="color: var(--g-normal-font-color);">行测，申论范文</span>…`。
/// 直接拿去当通知正文很难看，所以剥掉标签、还原常见实体、压掉多余空白。
fn strip_rich_text(text: &str) -> String {
    if !text.contains('<') && !text.contains('&') {
        return text.to_string();
    }

    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' if !in_tag => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if in_tag => {}
            _ => out.push(ch),
        }
    }

    let unwrapped = out
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");

    unwrapped.split_whitespace().collect::<Vec<_>>().join(" ")
}

// ── 读取 ────────────────────────────────────────────────────

/// 找微信主窗口。
///
/// 与 Atrium 的 `ShouldReadWeChatWindow` 对齐：不看可见性（收进托盘也要能读），
/// 但要求「本进程以外的、同一进程里最可信的那个 Qt 窗口」。同进程可能有多个
/// `QWindowIcon` 窗口（主窗 + 独立聊天窗），标题会变，所以按「标题等于微信」
/// 优先、面积次之的顺序挑。
pub fn find_window() -> Option<WindowInfo> {
    let me = std::process::id();
    let candidates: Vec<WindowInfo> = uia::enum_windows()
        .into_iter()
        .filter(|w| w.pid != me && w.class_name.contains("QWindowIcon"))
        .filter(|w| !w.owned && !w.tool_window && w.enabled && !w.hung)
        .collect();

    let by_area = |list: Vec<&WindowInfo>| -> Option<WindowInfo> {
        list.into_iter()
            .max_by_key(|w| (w.width() as i64) * (w.height() as i64))
            .cloned()
    };

    let exact: Vec<&WindowInfo> = candidates.iter().filter(|w| w.title == "微信").collect();
    if let Some(win) = by_area(exact) {
        return Some(win);
    }
    let loose: Vec<&WindowInfo> = candidates
        .iter()
        .filter(|w| w.title.contains("微信"))
        .collect();
    by_area(loose)
}

/// 在已初始化的 UIA 客户端上读一遍会话列表（调用方负责线程与 COM）。
pub fn read_rows(automation: &IUIAutomation, win: &WindowInfo) -> Result<Vec<ChatRow>, String> {
    let condition = uia::class_condition(automation, CELL_CLASS)?;
    let result = uia::query(automation, win, &condition, ROW_LIMIT)?;
    Ok(result
        .rows
        .iter()
        .map(|row| parse_row(&row.raw_name, &row.automation_id))
        .collect())
}

/// 读一次会话列表（自带 UIA 线程）。
pub fn snapshot() -> Result<Vec<ChatRow>, String> {
    let win = find_window().ok_or_else(|| String::from("没找到微信主窗口（类名含 QWindowIcon）"))?;
    uia::on_uia_thread(move |automation| read_rows(automation, &win))
}

// ── 忙碌状态（前台 / 对话框）────────────────────────────────

/// 微信现在是不是「用户就在看」，以及有没有模态框挡着。
///
/// 与 Atrium `QueryWeChatBusyState`（`wechat_source.cpp:156-193`）同一套判定：
/// - `Dialog`：该进程有可见的 `#32770` 对话框、带 `WS_EX_DLGMODALFRAME` 的弹窗，
///   或主窗口被禁用（弹模态时 Qt 会禁用父窗口）；
/// - `ForegroundShown` / `Foreground`：前台窗口（或其 owner、根 owner）属于微信进程；
/// - `None`：都不满足，正常判新。
///
/// 前三种都要**只同步基线、不发提醒** —— 用户正盯着微信时，岛再弹一张卡是噪音。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BusyState {
    None,
    Foreground,
    ForegroundShown,
    Dialog,
}

impl BusyState {
    /// 该状态下是否应压掉提醒（只更新基线）。
    pub fn suppresses_notice(self) -> bool {
        !matches!(self, BusyState::None)
    }
}

fn pid_of(hwnd: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid
}

/// 读一次微信的忙碌状态（纯 Win32，不走 UIA，代价是几百微秒）。
pub fn busy_state() -> BusyState {
    let Some(main) = find_window() else {
        return BusyState::None;
    };
    let pid = main.pid;

    let mut dialog = false;
    let mut has_main = false;

    for win in uia::enum_windows().into_iter().filter(|w| w.visible) {
        let hwnd = win.hwnd();
        let own_pid = win.pid == pid;
        let owner = unsafe { GetWindow(hwnd, GW_OWNER) }.ok();
        let owner_pid = owner.map(pid_of).unwrap_or(0);

        if let Some(owner) = owner {
            if own_pid || owner_pid == pid {
                // `GetWindowLongW` 返回 i32，`WS_EX_DLGMODALFRAME` 是 u32 位标，
                // 得先转成 u32 再按位与（直接 `&` 会报 `i32 & WINDOW_EX_STYLE`）。
                let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
                let modal_frame = ex_style & WS_EX_DLGMODALFRAME.0 != 0;
                if win.class_name == "#32770"
                    || !unsafe { IsWindowEnabled(owner) }.as_bool()
                    || modal_frame
                {
                    dialog = true;
                    break;
                }
            }
        } else if own_pid && win.class_name.contains("QWindowIcon") {
            if !win.enabled {
                dialog = true;
                break;
            }
            has_main = true;
        }
    }

    if dialog {
        return BusyState::Dialog;
    }

    let fg = unsafe { GetForegroundWindow() };
    if !fg.is_invalid() {
        let fg_pid = pid_of(fg);
        let owner_pid = unsafe { GetWindow(fg, GW_OWNER) }.map(pid_of).unwrap_or(0);
        let root_pid = {
            let root = unsafe { GetAncestor(fg, GA_ROOTOWNER) };
            if root.is_invalid() {
                0
            } else {
                pid_of(root)
            }
        };
        if fg_pid == pid || owner_pid == pid || root_pid == pid {
            return if has_main {
                BusyState::ForegroundShown
            } else {
                BusyState::Foreground
            };
        }
    }

    BusyState::None
}

// ── 主动激活（priming）────────────────────────────────────────

/// 激活之后窗口被还原成什么样子。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Restored {
    /// 原本就摆在桌面上，没动它。
    Untouched,
    /// 原本在托盘里（不可见），已藏回去。
    Hidden,
    /// 原本是最小化的，已恢复成最小化。
    Minimized,
}

/// 一次「激活微信把 UIA 树点着」的结果。
#[derive(Clone, Copy, Debug)]
pub struct PrimeOutcome {
    /// 起树后读到的会话行数。
    pub rows: usize,
    /// 从激活到读到行用了多久。
    pub elapsed_ms: u128,
    /// 窗口最终回到了原来的形态。
    pub restored: Restored,
}

/// 窗口该还原成什么形态（纯函数，便于在被叫起/被藏起之外单独测）。
fn restore_kind(was_visible: bool, was_minimized: bool) -> Restored {
    if !was_visible {
        Restored::Hidden
    } else if was_minimized {
        Restored::Minimized
    } else {
        Restored::Untouched
    }
}

/// 主动激活微信一次，等它把 UIA 树建起来，然后把窗口**还原成原来的样子**。
///
/// 实测结论（交接文档 §9）：微信的树是**被激活后**才构建的 ——
/// `SW_SHOWNOACTIVATE` 让窗口可见但树里只有一个节点，必须
/// `SW_SHOW` + `SetForegroundWindow` 激活，约 3.5 s 后才有 11 行；
/// 建好之后 `SW_HIDE` 不会拆树，所以「先开一次」的前提一旦满足就长期有效。
///
/// 还原是**无条件**的，包括超时失败的情况：只要我们把窗口叫出来过，
/// 就必须把它放回去，否则用户看到的是「突然弹出一个微信窗口，再也关不掉」。
/// 最小化的窗口要先 `SW_RESTORE` 才拿得到焦点，所以还原时要按原形态分三路。
///
/// 这是一次**会抢焦点**的操作，所以只有在设置里打开「自动激活」时才会调用。
pub fn prime(timeout: std::time::Duration) -> Result<PrimeOutcome, String> {
    let win = find_window().ok_or_else(|| String::from("没找到微信主窗口（类名含 QWindowIcon）"))?;
    let hwnd = win.hwnd();
    let was_visible = win.visible;
    let was_minimized = win.minimized;

    let previous = unsafe { GetForegroundWindow() };
    let started = std::time::Instant::now();

    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOW);
        // 最小化的窗口需要 SW_RESTORE，否则 SetForegroundWindow 拿不到焦点、树也不会建。
        if was_minimized {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let _ = SetForegroundWindow(hwnd);
    }

    let mut rows = 0usize;
    while started.elapsed() < timeout {
        std::thread::sleep(std::time::Duration::from_millis(300));
        match snapshot() {
            Ok(found) if !found.is_empty() => {
                rows = found.len();
                break;
            }
            _ => {}
        }
    }
    let elapsed_ms = started.elapsed().as_millis();

    // 先还原窗口形态，再把前台还回去 —— 顺序反了会让「还前台」把刚藏好的窗口又拎出来。
    let restored = restore_kind(was_visible, was_minimized);
    match restored {
        Restored::Hidden => unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        },
        Restored::Minimized => unsafe {
            let _ = ShowWindow(hwnd, SW_MINIMIZE);
        },
        Restored::Untouched => {}
    }

    // 把前台还给原来的窗口：抢焦点这件事只应该发生一次，而且不能留下。
    unsafe {
        if !previous.is_invalid() && previous != hwnd {
            let _ = SetForegroundWindow(previous);
        }
    }

    if rows == 0 {
        return Err(format!(
            "激活后 {elapsed_ms} ms 内仍没读到会话行（树没起来），窗口已还原"
        ));
    }

    Ok(PrimeOutcome {
        rows,
        elapsed_ms,
        restored,
    })
}

// ── 增量判定（共用 watcher） ────────────────────────────────

pub use super::watcher::Delta as Watcher;

impl super::watcher::ChatSignal for ChatRow {
    fn key(&self) -> &str {
        &self.key
    }

    fn unread(&self) -> u32 {
        self.unread
    }

    fn muted(&self) -> bool {
        self.muted
    }
}

// ── 自测 ────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn row(title: &str, autoid: &str, unread: u32, muted: bool) -> ChatRow {
        ChatRow {
            key: if autoid.is_empty() { title.into() } else { autoid.into() },
            title: title.into(),
            automation_id: autoid.into(),
            unread,
            muted,
            ..ChatRow::default()
        }
    }

    /// 实测样本（`Temp/chat-probe.json` 里的 11 行，换行已压平 —— 走的是兜底路径）。
    /// 这几条同时也是「不许按空格切标题」的回归点：`铭一 3楼旭宁自选菜🧧` 带空格。
    #[test]
    fn parse_flattened_real_rows() {
        let cases: [(&str, &str, &str, u32, bool, bool, &str); 5] = [
            (
                "资源汇交流群1⃣️5 [4条] 清喜官网：sucaizy.com: [图片]  13:34 消息免打扰",
                "session_item_资源汇交流群1⃣️5",
                "资源汇交流群1⃣️5",
                4,
                true,
                false,
                "13:34",
            ),
            (
                "B240120班级群 ᥫᩣ是曼曼呀～（班长 王静茹）: 这个表格下午15:30结束，符合条件的同学及时填写 12:38",
                "session_item_B240120班级群",
                "B240120班级群",
                0,
                false,
                false,
                "12:38",
            ),
            (
                "智慧洛理 【消息】洛理小助: 认证动态验证码:246717 昨天 22:27 消息免打扰",
                "session_item_智慧洛理",
                "智慧洛理",
                0,
                true,
                false,
                "昨天 22:27",
            ),
            (
                "文件传输助手 已置顶 [文件] 孙.docx 星期三",
                "session_item_文件传输助手",
                "文件传输助手",
                0,
                false,
                true,
                "星期三",
            ),
            (
                "服务通知 [有人@我][2条] 企业微信: 邀请你加好友 9月30日",
                "session_item_服务通知",
                "服务通知",
                2,
                false,
                false,
                "9月30日",
            ),
        ];

        for (raw, autoid, title, unread, muted, pinned, time) in cases {
            let parsed = parse_row(raw, autoid);
            // 压平后没有换行，标题和摘要粘在一行，只能保证「标题是前缀」；
            // 真实环境的精确拆分由 parse_multiline_rows 覆盖。
            assert!(
                parsed.title.starts_with(title),
                "标题解析错：{raw} -> {}",
                parsed.title
            );
            assert_eq!(parsed.unread, unread, "未读数错：{raw}");
            assert_eq!(parsed.muted, muted, "免打扰错：{raw}");
            assert_eq!(parsed.pinned, pinned, "置顶错：{raw}");
            assert_eq!(parsed.time, time, "时间错：{raw}");
            assert_eq!(parsed.key, autoid, "key 应优先用 AutomationId：{raw}");
        }
    }

    /// 真实 UIA Name 是分行的 —— 这是主路径。
    #[test]
    fn parse_multiline_rows() {
        let raw = "小c羊毛通知群16\n小c⁶: 5-10r💰左右吃塔斯汀🍔\n13:27\n消息免打扰";
        let parsed = parse_row(raw, "session_item_小c羊毛通知群16");
        assert_eq!(parsed.title, "小c羊毛通知群16");
        assert!(parsed.preview.starts_with("小c⁶:"), "摘要错：{}", parsed.preview);
        assert_eq!(parsed.time, "13:27");
        assert!(parsed.muted);

        let raw = "铭一 3楼旭宁自选菜🧧\n旭宁自选菜唐姐: [视频]\n10:18";
        let parsed = parse_row(raw, "");
        // 标题自己带空格，必须整行保留
        assert_eq!(parsed.title, "铭一 3楼旭宁自选菜🧧");
        assert_eq!(parsed.preview, "旭宁自选菜唐姐: [视频]");
        assert_eq!(parsed.time, "10:18");
        assert_eq!(parsed.key, "铭一 3楼旭宁自选菜🧧", "没有 autoid 时用标题当 key");

        let raw = "公众号\n[12条]\n次元小镇: 兄弟萌，周六快乐\n12:04";
        let parsed = parse_row(raw, "session_item_公众号");
        assert_eq!(parsed.unread, 12);
        assert_eq!(parsed.title, "公众号");
        assert!(parsed.preview.contains("次元小镇"));
    }

    #[test]
    fn time_tokens_are_recognised() {
        for ok in ["12:38", "9:05", "昨天 22:27", "星期三", "星期天", "9月30日", "2024/9/30"] {
            let (_, time) = take_trailing_time(&format!("标题 摘要 {ok}"));
            assert_eq!(time, ok, "应识别为时间：{ok}");
        }
        for bad in ["[图片]", "孙.docx", "sucaizy.com:", "12:3", "星期八"] {
            let (rest, time) = take_trailing_time(&format!("标题 摘要 {bad}"));
            assert!(time.is_empty(), "不该当成时间：{bad}（拿到 {time}）");
            assert!(rest.contains(bad), "正文不该被吃掉：{bad}");
        }
    }

    #[test]
    fn media_placeholders_stay_in_preview() {
        let parsed = parse_row("steam精英工作室\n「霸王龙徐亚南」: [动画表情]\n10:43\n消息免打扰", "");
        assert_eq!(parsed.preview, "「霸王龙徐亚南」: [动画表情]");
        assert!(parsed.muted);
        assert_eq!(parsed.unread, 0);
    }

    #[test]
    fn rich_text_markup_is_stripped() {
        // 实测原文：摘要里带着富文本标记
        let raw = "洛阳华图~杜老师19937279582\n乖，国考考场分布图，还有<span style=\"color: var(--g-normal-font-color);\">行测，申论范文，政治理论的考前30分</span>，要不？\n14:55";
        let parsed = parse_row(raw, "");
        assert_eq!(parsed.title, "洛阳华图~杜老师19937279582");
        assert_eq!(parsed.time, "14:55");
        assert!(
            !parsed.preview.contains('<') && !parsed.preview.contains("span"),
            "标签没剥干净：{}",
            parsed.preview
        );
        assert!(
            parsed.preview.starts_with("乖，国考考场分布图") && parsed.preview.contains("行测"),
            "正文被吃掉了：{}",
            parsed.preview
        );

        assert_eq!(strip_rich_text("a&nbsp;b"), "a b");
        assert_eq!(strip_rich_text("1 &lt; 2"), "1 < 2");
    }

    #[test]
    fn watcher_only_fires_on_unread_rise() {
        let mut watcher = Watcher::new();

        // 第一轮只建基线
        let first = watcher.observe(vec![row("A", "id_a", 3, false), row("B", "id_b", 0, false)]);
        assert!(first.is_empty(), "首轮不该发提醒");
        assert!(watcher.is_primed());
        assert_eq!(watcher.len(), 2);

        // 未读没变
        assert!(watcher.observe(vec![row("A", "id_a", 3, false)]).is_empty());

        // 未读上升 → 一条，delta 正确
        let fired = watcher.observe(vec![row("A", "id_a", 5, false)]);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].delta, 2);
        assert_eq!(fired[0].row.title, "A");

        // 未读下降（用户已读）→ 不发
        assert!(watcher.observe(vec![row("A", "id_a", 0, false)]).is_empty());

        // 免打扰会话未读上升 → 不发，但基线要跟上
        assert!(watcher.observe(vec![row("B", "id_b", 9, true)]).is_empty());
        assert!(watcher.observe(vec![row("B", "id_b", 9, true)]).is_empty());

        // 新出现的行：只有顶在列表最前面、且自带未读才算新消息
        // （滚动加载带出的旧会话排在下方，见 `new_rows_below_top_do_not_fire`）
        let fired = watcher.observe(vec![row("C", "id_c", 7, false)]);
        assert_eq!(fired.len(), 1, "顶部新出现的未读会话要发");
        assert_eq!(fired[0].row.title, "C");
        assert_eq!(fired[0].delta, 7);
        assert_eq!(watcher.len(), 3);
    }

    /// 真机：验证「先显示一次 → 收进托盘仍可读」这个 priming 效应。
    ///
    /// 会临时把微信窗口显示出来（`SW_SHOWNOACTIVATE`，不抢焦点），验证完再藏回去。
    /// ```
    /// cargo test --manifest-path E:\Project\Tauriisland\src-tauri\Cargo.toml \
    ///     --lib chat::wechat::tests::probe_hidden_priming -- --include-ignored --nocapture
    /// ```
    #[test]
    #[ignore = "需要微信在线；会临时显示微信窗口（不抢焦点）"]
    fn probe_hidden_priming() {
        use std::time::Duration;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, SetForegroundWindow, ShowWindow, SW_HIDE, SW_SHOW,
            SW_SHOWNOACTIVATE,
        };

        fn poll<F>(read: &F, steps: usize)
        where
            F: Fn() -> (bool, usize, usize),
        {
            for step in 1..=steps {
                std::thread::sleep(Duration::from_millis(500));
                let (visible, plain, cells) = read();
                println!(
                    "  +{}ms visible={visible} plain={plain} rows={cells}",
                    step * 500
                );
                if cells > 0 {
                    return;
                }
            }
        }

        // 每次重新枚举窗口，把 WindowInfo 移进闭包（on_uia_thread 要求 'static）
        let read_now = || -> (bool, usize, usize) {
            let win = find_window().expect("没找到微信窗口");
            let visible = win.visible;
            let (plain, cells) = uia::on_uia_thread(move |automation| {
                let plain = uia::plain_descendant_count(automation, &win)
                    .map(|(total, _)| total)
                    .unwrap_or(0);
                let cells = read_rows(automation, &win).map(|rows| rows.len()).unwrap_or(0);
                Ok((plain, cells))
            })
            .unwrap_or((0, 0));
            (visible, plain, cells)
        };

        let (visible, _, initial) = read_now();
        println!("初始: visible={visible} rows={initial}");
        let win = find_window().expect("没找到微信窗口");
        let hwnd = win.hwnd();

        if initial == 0 {
            // 上一档：只显示、不激活
            println!("档 1: ShowWindow(SW_SHOWNOACTIVATE) → {:?}", unsafe {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE)
            });
            poll(&read_now, 8);

            if read_now().2 == 0 {
                // 下一档：真正激活一次（等于用户点一下主窗口）
                let previous = unsafe { GetForegroundWindow() };
                println!("档 2: ShowWindow(SW_SHOW) + SetForegroundWindow");
                unsafe { ShowWindow(hwnd, SW_SHOW) };
                unsafe { SetForegroundWindow(hwnd) };
                poll(&read_now, 10);
                if !previous.is_invalid() {
                    unsafe { SetForegroundWindow(previous) };
                    println!("已把前台窗口还给 {:?}", previous.0);
                }
            }
        }

        unsafe { ShowWindow(hwnd, SW_HIDE) };
        std::thread::sleep(Duration::from_millis(900));
        let hidden = snapshot().unwrap_or_default();
        println!("隐藏后: rows={}", hidden.len());
        for row in &hidden {
            println!(
                "  标题={} 未读={} 免打扰={} 时间={} 摘要={}",
                row.title, row.unread, row.muted, row.time, row.preview
            );
        }
        assert!(
            !hidden.is_empty(),
            "隐藏后一行都读不到：说明托盘态没有 UIA 树"
        );
    }

    /// 真机：读一遍会话列表，落盘 + 打印每行的原始分行结构。
    ///
    /// ```
    /// cargo test --manifest-path E:\Project\Tauriisland\src-tauri\Cargo.toml --lib chat:: -- --include-ignored --nocapture
    /// ```
    #[test]
    #[ignore = "需要微信在线；沙箱里 UIA 跨进程树遍历可能被阻断"]
    fn dump_live_rows() {
        let rows = snapshot().expect("读微信会话列表失败");
        assert!(!rows.is_empty(), "一行都没读到");

        println!("\n=== 微信会话 {} 行 ===", rows.len());
        for (index, row) in rows.iter().enumerate() {
            println!(
                "{:>2}. key={}\n    标题={} 未读={} @我={} 免打扰={} 置顶={} 时间={}\n    摘要={}",
                index + 1,
                row.key,
                row.title,
                row.unread,
                row.at_me,
                row.muted,
                row.pinned,
                row.time,
                row.preview
            );
        }

        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join("wechat-rows.json");
        let json = serde_json::to_string_pretty(&rows).expect("序列化失败");
        std::fs::write(&path, json).expect("写文件失败");
        println!("\n已写入 {}", path.display());
    }

    /// 三路还原的判定本身：托盘、最小化、本来就开着。
    ///
    /// 「最小化但可见」这一支就是真机 bug 的来源 —— 老代码只看 `visible`，
    /// 于是 `SW_SHOW` 把最小化的窗口还原到桌面上之后就再没管过它。
    #[test]
    fn restore_kind_matches_original_shape() {
        assert_eq!(restore_kind(false, false), Restored::Hidden);
        assert_eq!(restore_kind(false, true), Restored::Hidden);
        assert_eq!(restore_kind(true, true), Restored::Minimized);
        assert_eq!(restore_kind(true, false), Restored::Untouched);
    }

    /// 自动激活必须把窗口还原成原样 —— 成功、失败都一样。
    /// 这条用例守的是真机报上来的那个 bug：激活起来了，但窗口留在屏幕上关不掉。
    /// 沙箱里 UIA 读不到行（必然走 Err 分支），正好把「失败也要还原」这条路径测到。
    #[test]
    #[ignore = "需要微信在线；会临时显示微信窗口（不抢焦点）"]
    fn prime_always_restores_window_state() {
        let Some(before) = find_window() else {
            println!("跳过：没找到微信窗口");
            return;
        };
        println!(
            "激活前：visible={} minimized={}",
            before.visible, before.minimized
        );

        let outcome = prime(std::time::Duration::from_secs(3));
        println!("激活结果：{outcome:?}");

        let after = find_window().expect("激活后微信窗口不应消失");
        println!(
            "激活后：visible={} minimized={}",
            after.visible, after.minimized
        );
        assert_eq!(after.visible, before.visible, "可见性必须还原");
        assert_eq!(after.minimized, before.minimized, "最小化形态必须还原");

        // 成功时还要额外确认：报告出来的还原方式与窗口原形态一致。
        if let Ok(outcome) = outcome {
            let expected = if !before.visible {
                Restored::Hidden
            } else if before.minimized {
                Restored::Minimized
            } else {
                Restored::Untouched
            };
            assert_eq!(outcome.restored, expected, "还原方式与原始形态不符");
        }
    }
}

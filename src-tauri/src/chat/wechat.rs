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
use windows::Win32::UI::Accessibility::{IUIAutomation, IUIAutomationCacheRequest};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetWindow, GetWindowLongW, GetWindowRect,
    GetWindowThreadProcessId, IsIconic, SetForegroundWindow, SetWindowPos, ShowWindow,
    GA_ROOTOWNER, GWL_EXSTYLE, GW_OWNER, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_RESTORE,
    SW_SHOW, WS_EX_DLGMODALFRAME,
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
    /// Name 原文（保留换行），只在诊断里用。
    pub raw_name: String,
}

// ── 解析 ────────────────────────────────────────────────────

/// 解析一个会话单元的 Name。
pub fn parse_row(raw: &str, automation_id: &str) -> ChatRow {
    let mut row = ChatRow {
        automation_id: automation_id.trim().to_string(),
        raw_name: raw.to_string(),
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

// ── 长生命周期读者（扣住元素引用，窗口藏起来也能续读）────────

/// 一次读取的结果。
#[derive(Clone, Debug, Default)]
pub struct ReadOutcome {
    pub rows: Vec<ChatRow>,
    /// 这次是从**保留的元素引用**读出来的（说明窗口此刻读不到：关到托盘、或微信在重启）。
    pub from_held: bool,
}

/// 自己保管元素引用的读者。
///
/// 为什么需要它：微信把主窗口藏进托盘时，会在**自己的隐藏路径里同步销毁可访问性树**，
/// 之后 `ElementFromHandle` + `FindAll` 一律返回 0 条（实测：检测到隐藏的同一刻 plain 就是 0）。
/// 但只要在窗口还开着的时候把这些 `IUIAutomationElement` 扣住，它们就还能用
/// `BuildUpdatedCache` 刷新缓存属性 —— 这是 Atrium 能在托盘里读到消息的唯一原因
/// （`wechat_source.cpp:391-406`「window hidden, reading the N chats held from it」）。
///
/// 所以 `held` 只能在**实时读到行**时替换，读不到时一律保留旧的。
#[derive(Default)]
pub struct Reader {
    held: Vec<uia::HeldRow>,
    from_held: bool,
    /// 全程复用的缓存请求（Atrium 也只建一次：`FindAllBuildCache` 与
    /// `BuildUpdatedCache` 用同一个对象；每次新建会拿到 E_FAIL）。
    cache: Option<uia::CacheHandle>,
}

impl Reader {
    pub fn new() -> Self {
        Self::default()
    }

    /// 拿到（必要时创建）那个全程复用的缓存请求。
    fn cache_request(
        &mut self,
        automation: &IUIAutomation,
    ) -> Result<IUIAutomationCacheRequest, String> {
        if self.cache.is_none() {
            self.cache = Some(uia::CacheHandle::new_live(automation)?);
        }
        Ok(self
            .cache
            .as_ref()
            .map(|cache| cache.clone_request())
            .expect("刚填过"))
    }

    /// 跳过实时枚举，直接用扣住的元素刷新一遍。
    ///
    /// 探针用它做自检：**树还活着的时候**刷新必须能读到行，否则问题在刷新路径本身，
    /// 与「窗口藏起来」无关。
    pub fn refresh_now(&mut self, automation: &IUIAutomation) -> Result<ReadOutcome, String> {
        if self.held.is_empty() {
            return Ok(ReadOutcome::default());
        }
        let cache = self.cache_request(automation)?;
        let refreshed = uia::refresh_held(&mut self.held, &cache);
        self.from_held = true;
        Ok(ReadOutcome {
            from_held: true,
            rows: refreshed
                .iter()
                .map(|row| parse_row(&row.raw_name, &row.automation_id))
                .collect(),
        })
    }

    /// 当前扣住的元素个数（0 表示还没成功攒到基线）。
    pub fn held_len(&self) -> usize {
        self.held.len()
    }

    /// 上一次读是不是走的「续读」路径。
    pub fn is_from_held(&self) -> bool {
        self.from_held
    }

    /// 读一遍：先试实时窗口；读不到就刷新保留的元素引用。
    pub fn read(&mut self, automation: &IUIAutomation) -> Result<ReadOutcome, String> {
        let cache = self.cache_request(automation)?;
        if let Some(win) = find_window() {
            let condition = uia::class_condition(automation, CELL_CLASS)?;
            match uia::query_live(automation, &win, &condition, ROW_LIMIT, &cache) {
                Ok(live) if live.total > 0 => {
                    let rows = live
                        .rows
                        .iter()
                        .map(|row| parse_row(&row.raw_name, &row.automation_id))
                        .collect();
                    self.held = live.held;
                    self.from_held = false;
                    return Ok(ReadOutcome {
                        rows,
                        from_held: false,
                    });
                }
                // 窗口在、但树已经没了（正被微信拆掉）：落到续读分支
                Ok(_) => {}
                // 窗口正好在关闭途中：也落到续读分支，别让一次竞态丢掉这一轮
                Err(_) => {}
            }
        }

        if self.held.is_empty() {
            self.from_held = false;
            return Ok(ReadOutcome::default());
        }
        let cache = self.cache_request(automation)?;
        let refreshed = uia::refresh_held(&mut self.held, &cache);
        let rows = refreshed
            .iter()
            .map(|row| parse_row(&row.raw_name, &row.automation_id))
            .collect();
        self.from_held = true;
        Ok(ReadOutcome {
            rows,
            from_held: true,
        })
    }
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
/// 被挪到屏幕外驻留的微信窗口，以及它原来的位置（用户回来时要还原）。
#[derive(Clone, Copy, Debug)]
pub struct Parked {
    pub hwnd: HWND,
    pub rect: windows::Win32::Foundation::RECT,
}

/// 把微信主窗口「激活一次 → 挪到屏幕外 → 保持可见」。
///
/// 微信的 UIA 树只在窗口**可见**时存在；它自己收进托盘会把树拆掉，而且事后
/// 光 `SW_SHOWNOACTIVATE` 救不回来（实测只回来 1 个壳节点），必须先激活让它重建。
/// 屏幕外（-4000,-4000）的窗口仍是可见状态，树保持完好，用户也看不见。
///
/// 代价：会抢一次前台焦点。只在用户显式打开「保持会话列表可读」时才调用。
pub fn park_offscreen() -> Result<Parked, String> {
    let win = find_window().ok_or_else(|| String::from("没找到微信主窗口"))?;
    let hwnd = win.hwnd();
    let mut rect = windows::Win32::Foundation::RECT::default();
    unsafe {
        GetWindowRect(hwnd, &mut rect).map_err(|e| format!("GetWindowRect 失败: {e}"))?;
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let previous = GetForegroundWindow();
        let _ = ShowWindow(hwnd, SW_SHOW);
        let _ = SetForegroundWindow(hwnd);
        let park = SetWindowPos(
            hwnd,
            None,
            -4000,
            -4000,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
        // 焦点还给用户，窗口留在屏幕外。
        if !previous.is_invalid() {
            let _ = SetForegroundWindow(previous);
        }
        park.map_err(|e| format!("把微信挪到屏幕外失败: {e}"))?;
    }
    Ok(Parked { hwnd, rect })
}

/// 用户自己把微信叫回前台时，把窗口挪回原来的位置。
pub fn unpark(parked: &Parked) {
    let width = parked.rect.right - parked.rect.left;
    let height = parked.rect.bottom - parked.rect.top;
    unsafe {
        let _ = SetWindowPos(
            parked.hwnd,
            None,
            parked.rect.left,
            parked.rect.top,
            width,
            height,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
}

/// 这个窗口现在是不是前台窗口。
pub fn is_foreground(hwnd: HWND) -> bool {
    unsafe { GetForegroundWindow() == hwnd }
}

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
                let _ = unsafe { ShowWindow(hwnd, SW_SHOW) };
                let _ = unsafe { SetForegroundWindow(hwnd) };
                poll(&read_now, 10);
                if !previous.is_invalid() {
                    let _ = unsafe { SetForegroundWindow(previous) };
                    println!("已把前台窗口还给 {:?}", previous.0);
                }
            }
        }

        let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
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

    /// 真机：托盘隐藏态能不能重建树、能不能停在屏幕外续读、隐藏后树多久消失。
    ///
    /// 背景（2026-11-28 实测）：`dump_wechat_state` 三态对照 ——
    /// 隐藏 `vis=false` → plain=0、cells=0；最小化 `vis=true,min=true` → 157 / 10；
    /// 可见 → 156 / 10。即**树跟着「可见」走**，而微信「关闭主窗口」是隐藏不是最小化。
    ///
    /// 本用例按顺序验四件事（尽量不抢焦点）：
    /// 1. 隐藏态 `SW_SHOWNOACTIVATE`（显示但不激活）能否让树回来；
    /// 2. 窗口移到屏幕外（仍 visible）能否继续读到 —— 若可以，生产代码就能「把窗口停在屏幕外」；
    /// 3. `SW_HIDE` 之后树多久消失；
    /// 4. 结束时还原窗口位置与可见/最小化形态。
    #[test]
    #[ignore = "会短暂移动/显隐用户的微信窗口：仅用于验证托盘态取数方案"]
    fn probe_tray_rebuild() {
        use std::time::Duration;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, ShowWindow, SW_HIDE, SW_MINIMIZE, SW_SHOWNOACTIVATE, SWP_NOACTIVATE,
            SWP_NOSIZE, SWP_NOZORDER,
        };

        fn read_now() -> serde_json::Value {
            let Some(win) = find_window() else {
                return serde_json::json!({ "error": "没找到微信窗口" });
            };
            let (visible, minimized, left, top) = (win.visible, win.minimized, win.left, win.top);
            let probe = win.clone();
            let (plain, rows) = uia::on_uia_thread(move |automation| {
                let plain = uia::plain_descendant_count(automation, &probe)
                    .map(|(total, _)| total)
                    .unwrap_or(0);
                let rows = read_rows(automation, &probe)
                    .map(|rows| rows.len())
                    .unwrap_or(0);
                Ok((plain, rows))
            })
            .unwrap_or((0, 0));
            serde_json::json!({
                "plain": plain,
                "rows": rows,
                "visible": visible,
                "minimized": minimized,
                "left": left,
                "top": top,
            })
        }

        let Some(start) = find_window() else {
            panic!("没找到微信窗口");
        };
        let (orig_x, orig_y, orig_visible, orig_minimized) =
            (start.left, start.top, start.visible, start.minimized);
        let hwnd = start.hwnd();
        let mut log: Vec<serde_json::Value> = Vec::new();
        log.push(serde_json::json!({ "step": "0-初始", "at": read_now() }));

        // ① 隐藏态：只显示、不激活 —— 看树会不会自己回来
        if !start.visible {
            let shown = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
            std::thread::sleep(Duration::from_millis(900));
            log.push(serde_json::json!({
                "step": "1-SW_SHOWNOACTIVATE+900ms",
                "shown": format!("{shown:?}"),
                "at": read_now(),
            }));
        }

        // ② 移到屏幕外（保持 visible）
        let moved = unsafe {
            SetWindowPos(
                hwnd,
                HWND(std::ptr::null_mut()),
                -4000,
                -4000,
                0,
                0,
                SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
            )
        };
        std::thread::sleep(Duration::from_millis(900));
        log.push(serde_json::json!({
            "step": "2-移到屏幕外+900ms",
            "call": format!("{moved:?}"),
            "at": read_now(),
        }));

        // ③ 移回原位
        let restored = unsafe {
            SetWindowPos(
                hwnd,
                HWND(std::ptr::null_mut()),
                orig_x,
                orig_y,
                0,
                0,
                SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
            )
        };
        std::thread::sleep(Duration::from_millis(600));
        log.push(serde_json::json!({
            "step": "3-移回原位+600ms",
            "call": format!("{restored:?}"),
            "at": read_now(),
        }));

        // ④ SW_HIDE 之后按 0 / +300ms / +1s / +3s / +8s 观察衰减
        let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
        log.push(serde_json::json!({ "step": "4-SW_HIDE+0ms", "at": read_now() }));
        let targets = [300u64, 1000, 3000, 8000];
        let mut elapsed = 0u64;
        for target in targets {
            std::thread::sleep(Duration::from_millis(target - elapsed));
            elapsed = target;
            log.push(serde_json::json!({
                "step": format!("5-SW_HIDE+{target}ms"),
                "at": read_now(),
            }));
        }

        // ⑤ 还原成原始形态：原本可见（含最小化）就显示出来但不激活，原本隐藏就保持隐藏
        if orig_visible {
            let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
            std::thread::sleep(Duration::from_millis(500));
            if orig_minimized {
                let _ = unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
            }
        }
        std::thread::sleep(Duration::from_millis(400));
        log.push(serde_json::json!({
            "step": "6-还原后",
            "restore": { "x": orig_x, "y": orig_y, "visible": orig_visible, "minimized": orig_minimized },
            "at": read_now(),
        }));

        let report = serde_json::json!({ "steps": log });
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join("wechat-tray-rebuild.json");
        std::fs::write(&path, serde_json::to_string_pretty(&report).unwrap()).expect("写文件失败");
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
        println!("\n已写入 {}", path.display());
    }

    /// 真机：树活着的时候，「屏幕外续读」与「隐藏后抢救」能不能成立。
    ///
    /// 前提：**先打开微信主窗口**（树活着，rows>0），否则直接 panic 提示。
    ///
    /// 上一轮 `probe_tray_rebuild` 的结论是「隐藏态只 SW_SHOWNOACTIVATE 不会重建树」
    /// （plain 一直 1）。但那次起点是树早被收走很久的状态。本轮从**活树**出发，验三件事：
    /// - F1：可见窗口移到屏幕外，树还在不在（→ 能否长期停在屏幕外续读）；
    /// - F2：从活树 `SW_HIDE` 之后，树还能撑多久（0/200/500/1000/3000 ms）；
    /// - F3：隐藏后 **150 ms 内**把它 SW_SHOWNOACTIVATE + 挪到屏幕外，树能不能被保住。
    ///
    /// F3 若成立，生产代码就能做到「用户点关闭 → 我们把它挪出屏幕继续读」，
    /// 且用户的托盘图标、任务栏都不受影响（窗口不可见）。会短暂抢一次焦点来重建树，仅测试用。
    #[test]
    #[ignore = "会移动/显隐用户的微信窗口：仅用于验证托盘态取数方案（需先打开微信）"]
    fn probe_tray_survival() {
        use std::time::Duration;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, SetForegroundWindow, SetWindowPos, ShowWindow, SW_HIDE, SW_SHOW,
            SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
        };

        fn read_now() -> serde_json::Value {
            let Some(win) = find_window() else {
                return serde_json::json!({ "error": "没找到微信窗口" });
            };
            let (visible, minimized, left, top) = (win.visible, win.minimized, win.left, win.top);
            let probe = win.clone();
            let (plain, rows) = uia::on_uia_thread(move |automation| {
                let plain = uia::plain_descendant_count(automation, &probe)
                    .map(|(total, _)| total)
                    .unwrap_or(0);
                let rows = read_rows(automation, &probe)
                    .map(|rows| rows.len())
                    .unwrap_or(0);
                Ok((plain, rows))
            })
            .unwrap_or((0, 0));
            serde_json::json!({
                "plain": plain,
                "rows": rows,
                "visible": visible,
                "minimized": minimized,
                "left": left,
                "top": top,
            })
        }

        fn park(hwnd: HWND, x: i32, y: i32) {
            let _ = unsafe {
                SetWindowPos(
                    hwnd,
                    HWND(std::ptr::null_mut()),
                    x,
                    y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
                )
            };
        }

        let Some(start) = find_window() else {
            panic!("没找到微信窗口");
        };
        let (orig_x, orig_y, orig_visible, orig_minimized) =
            (start.left, start.top, start.visible, start.minimized);
        let hwnd = start.hwnd();
        let mut log: Vec<serde_json::Value> = Vec::new();

        // 确保从「活树」出发：不可见就先显示；读不到就激活一次（仅测试，会短暂抢焦点）
        if !start.visible {
            let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
            std::thread::sleep(Duration::from_millis(800));
        }
        if read_now()["rows"].as_u64().unwrap_or(0) == 0 {
            let previous = unsafe { GetForegroundWindow() };
            let _ = unsafe { ShowWindow(hwnd, SW_SHOW) };
            let _ = unsafe { SetForegroundWindow(hwnd) };
            std::thread::sleep(Duration::from_millis(1500));
            let _ = unsafe { SetForegroundWindow(previous) };
            std::thread::sleep(Duration::from_millis(600));
        }
        let baseline = read_now();
        if baseline["rows"].as_u64().unwrap_or(0) == 0 {
            panic!("微信树是空的：请先手动打开一次微信主窗口，再跑这个用例");
        }
        log.push(serde_json::json!({ "step": "0-活树基线", "at": baseline }));

        // F1：可见 → 移到屏幕外
        park(hwnd, -4000, -4000);
        std::thread::sleep(Duration::from_millis(900));
        log.push(serde_json::json!({ "step": "1-F1 屏幕外+900ms", "at": read_now() }));
        std::thread::sleep(Duration::from_millis(2500));
        log.push(serde_json::json!({ "step": "2-F1 屏幕外+3.4s", "at": read_now() }));

        // 回到原位
        park(hwnd, orig_x, orig_y);
        std::thread::sleep(Duration::from_millis(700));
        log.push(serde_json::json!({ "step": "3-回原位+700ms", "at": read_now() }));

        // F2：SW_HIDE 之后树撑多久
        let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
        log.push(serde_json::json!({ "step": "4-F2 隐藏+0ms", "at": read_now() }));
        let targets = [200u64, 500, 1000, 3000];
        let mut elapsed = 0u64;
        for target in targets {
            std::thread::sleep(Duration::from_millis(target - elapsed));
            elapsed = target;
            log.push(serde_json::json!({
                "step": format!("5-F2 隐藏+{target}ms"),
                "at": read_now(),
            }));
        }

        // F3：把树叫回来（一次激活），再隐藏，并在 150 ms 内挪出屏幕
        let previous = unsafe { GetForegroundWindow() };
        let _ = unsafe { ShowWindow(hwnd, SW_SHOW) };
        let _ = unsafe { SetForegroundWindow(hwnd) };
        std::thread::sleep(Duration::from_millis(1500));
        let _ = unsafe { SetForegroundWindow(previous) };
        std::thread::sleep(Duration::from_millis(500));
        log.push(serde_json::json!({ "step": "6-F3 重新激活后", "at": read_now() }));

        let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
        std::thread::sleep(Duration::from_millis(150));
        let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
        park(hwnd, -4000, -4000);
        std::thread::sleep(Duration::from_millis(600));
        log.push(serde_json::json!({ "step": "7-F3 隐藏→150ms→挪出屏幕+600ms", "at": read_now() }));
        std::thread::sleep(Duration::from_millis(2000));
        log.push(serde_json::json!({ "step": "8-F3 +2.6s", "at": read_now() }));

        // 还原：位置 + 原始可见/最小化形态
        park(hwnd, orig_x, orig_y);
        let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
        if orig_visible {
            let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
            if orig_minimized {
                let _ = unsafe {
                    ShowWindow(hwnd, windows::Win32::UI::WindowsAndMessaging::SW_MINIMIZE)
                };
            }
        }
        std::thread::sleep(Duration::from_millis(700));
        log.push(serde_json::json!({
            "step": "9-还原后",
            "restore": { "x": orig_x, "y": orig_y, "visible": orig_visible, "minimized": orig_minimized },
            "at": read_now(),
        }));

        let report = serde_json::json!({ "steps": log });
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join("wechat-tray-survival.json");
        std::fs::write(&path, serde_json::to_string_pretty(&report).unwrap()).expect("写文件失败");
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
        println!("\n已写入 {}", path.display());
    }

    /// 真机：两段验证 —— ①`SW_HIDE` 之后树真正撑多久（到 24 s）；②用户**自己点 X 关到托盘**时，
    /// 40 ms 看门狗抢先「不激活显示 + 挪出屏幕」能不能保住树。
    ///
    /// 上一轮 `probe_tray_survival` 已证：屏幕外驻留（F1）成立、`SW_HIDE` 后 3 s 树还在（F2）、
    /// 隐藏后 150 ms 抢救也成立（F3）。但 `dump_wechat_state` 的 tray 实测是 0 行 ——
    /// 差别在于那次是**微信自己**藏起来的。本用例就冲着这个差别去：让人真的点 X。
    #[test]
    #[ignore = "会移动/显隐用户的微信窗口，并需要用户在运行期间手动点一次微信的 X"]
    fn probe_tray_rescue() {
        use std::time::{Duration, Instant};
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, SetForegroundWindow, SetWindowPos, ShowWindow, SW_HIDE, SW_SHOW,
            SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
        };

        fn read_now() -> serde_json::Value {
            let Some(win) = find_window() else {
                return serde_json::json!({ "error": "没找到微信窗口" });
            };
            let (visible, minimized, left, top) = (win.visible, win.minimized, win.left, win.top);
            let probe = win.clone();
            let (plain, rows) = uia::on_uia_thread(move |automation| {
                let plain = uia::plain_descendant_count(automation, &probe)
                    .map(|(total, _)| total)
                    .unwrap_or(0);
                let rows = read_rows(automation, &probe)
                    .map(|rows| rows.len())
                    .unwrap_or(0);
                Ok((plain, rows))
            })
            .unwrap_or((0, 0));
            serde_json::json!({
                "plain": plain,
                "rows": rows,
                "visible": visible,
                "minimized": minimized,
                "left": left,
                "top": top,
            })
        }

        fn park(hwnd: HWND, x: i32, y: i32) {
            let _ = unsafe {
                SetWindowPos(
                    hwnd,
                    HWND(std::ptr::null_mut()),
                    x,
                    y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
                )
            };
        }

        fn activate(hwnd: HWND) {
            let previous = unsafe { GetForegroundWindow() };
            let _ = unsafe { ShowWindow(hwnd, SW_SHOW) };
            let _ = unsafe { SetForegroundWindow(hwnd) };
            std::thread::sleep(Duration::from_millis(1500));
            let _ = unsafe { SetForegroundWindow(previous) };
            std::thread::sleep(Duration::from_millis(500));
        }

        let Some(start) = find_window() else {
            panic!("没找到微信窗口");
        };
        let (orig_x, orig_y, orig_visible, orig_minimized) =
            (start.left, start.top, start.visible, start.minimized);
        let hwnd = start.hwnd();
        let mut log: Vec<serde_json::Value> = Vec::new();

        if read_now()["rows"].as_u64().unwrap_or(0) == 0 {
            activate(hwnd);
        }
        let baseline = read_now();
        if baseline["rows"].as_u64().unwrap_or(0) == 0 {
            panic!("微信树是空的：请先手动打开一次微信主窗口，再跑这个用例");
        }
        log.push(serde_json::json!({ "step": "0-活树基线", "at": baseline }));

        // ① 树从「我们主动隐藏」起撑多久（到 24 s）
        let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
        let started = Instant::now();
        for target in [0u64, 1000, 3000, 6000, 12000, 24000] {
            let wait = target.saturating_sub(started.elapsed().as_millis() as u64);
            std::thread::sleep(Duration::from_millis(wait));
            log.push(serde_json::json!({
                "step": format!("A-隐藏+{target}ms"),
                "at": read_now(),
            }));
        }

        // ② 让用户真的点 X，40 ms 看门狗抢在微信拆树之前把窗口挪出屏幕
        let _ = unsafe { ShowWindow(hwnd, SW_SHOW) };
        activate(hwnd);
        log.push(serde_json::json!({ "step": "B-重新激活后", "at": read_now() }));
        println!("\n================ 请在接下来 30 秒内点微信窗口右上角的 X（关到托盘）================");
        println!("本次运行会一直盯着它；不需要你贴输出。\n");

        let watch_deadline = Instant::now() + Duration::from_secs(30);
        let mut was_visible = true;
        let mut rescued = false;
        let mut rescues = 0usize;
        while Instant::now() < watch_deadline {
            std::thread::sleep(Duration::from_millis(40));
            let Some(win) = find_window() else {
                continue;
            };
            if was_visible && !win.visible && !rescued {
                let at = read_now();
                let h = win.hwnd();
                let _ = unsafe { ShowWindow(h, SW_SHOWNOACTIVATE) };
                park(h, -4000, -4000);
                rescues += 1;
                log.push(serde_json::json!({
                    "step": format!("B-检测到隐藏 → {rescues} 次抢救（不激活显示 + 挪出屏幕）"),
                    "at": at,
                }));
                std::thread::sleep(Duration::from_millis(300));
                log.push(serde_json::json!({ "step": "B-抢救后+300ms", "at": read_now() }));
                std::thread::sleep(Duration::from_millis(2000));
                log.push(serde_json::json!({ "step": "B-抢救后+2.3s", "at": read_now() }));
                was_visible = false;
                rescued = true;
            }
            if was_visible {
                was_visible = win.visible;
            }
        }
        log.push(serde_json::json!({ "step": "B-看门狗结束", "rescues": rescues, "at": read_now() }));

        // 还原：位置 + 原始可见/最小化形态
        park(hwnd, orig_x, orig_y);
        let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
        if orig_visible {
            let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
            if orig_minimized {
                let _ = unsafe {
                    ShowWindow(hwnd, windows::Win32::UI::WindowsAndMessaging::SW_MINIMIZE)
                };
            }
        }
        std::thread::sleep(Duration::from_millis(700));
        log.push(serde_json::json!({
            "step": "9-还原后",
            "restore": { "x": orig_x, "y": orig_y, "visible": orig_visible, "minimized": orig_minimized },
            "at": read_now(),
        }));

        let report = serde_json::json!({ "steps": log });
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join("wechat-tray-rescue.json");
        std::fs::write(&path, serde_json::to_string_pretty(&report).unwrap()).expect("写文件失败");
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
        println!("\n已写入 {}", path.display());
    }

    /// 真机：树被微信自己拆掉之后，还能不能「隐形重建」。
    ///
    /// `probe_tray_rescue` 已证：用户点 X 的同一瞬间树就已经是 0 行（微信在自己的隐藏路径里同步销毁），
    /// 40 ms 看门狗**来不及**，而且事后 `SW_SHOWNOACTIVATE` 也只回来 1 个壳节点。
    /// 但 `probe_tray_survival` 的第 6 步提示了另一条路：**激活**（`SW_SHOW` + `SetForegroundWindow`）
    /// 能把树重建出来。本用例把这两件事拼起来：把窗口挪到屏幕外再**隐形激活**，
    /// 看树会不会重建、重建后还焦点 / 再隐藏是否仍存活。
    #[test]
    #[ignore = "会移动/显隐用户的微信窗口，并需要用户在手动手点一次微信的 X；期间会短暂抢焦点"]
    fn probe_tray_revive() {
        use std::time::{Duration, Instant};
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, SetForegroundWindow, SetWindowPos, ShowWindow, SW_HIDE, SW_SHOW,
            SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
        };

        fn read_now() -> serde_json::Value {
            let Some(win) = find_window() else {
                return serde_json::json!({ "error": "没找到微信窗口" });
            };
            let (visible, minimized, left, top) = (win.visible, win.minimized, win.left, win.top);
            let probe = win.clone();
            let (plain, rows) = uia::on_uia_thread(move |automation| {
                let plain = uia::plain_descendant_count(automation, &probe)
                    .map(|(total, _)| total)
                    .unwrap_or(0);
                let rows = read_rows(automation, &probe)
                    .map(|rows| rows.len())
                    .unwrap_or(0);
                Ok((plain, rows))
            })
            .unwrap_or((0, 0));
            serde_json::json!({
                "plain": plain,
                "rows": rows,
                "visible": visible,
                "minimized": minimized,
                "left": left,
                "top": top,
            })
        }

        fn park(hwnd: HWND, x: i32, y: i32) {
            let _ = unsafe {
                SetWindowPos(
                    hwnd,
                    HWND(std::ptr::null_mut()),
                    x,
                    y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
                )
            };
        }

        let Some(start) = find_window() else {
            panic!("没找到微信窗口");
        };
        let (orig_x, orig_y) = (start.left, start.top);
        let hwnd = start.hwnd();
        let mut log: Vec<serde_json::Value> = Vec::new();

        // 基线：确保树是活的（必要时激活一次）
        if read_now()["rows"].as_u64().unwrap_or(0) == 0 {
            let previous = unsafe { GetForegroundWindow() };
            let _ = unsafe { ShowWindow(hwnd, SW_SHOW) };
            let _ = unsafe { SetForegroundWindow(hwnd) };
            std::thread::sleep(Duration::from_millis(1800));
            let _ = unsafe { SetForegroundWindow(previous) };
            std::thread::sleep(Duration::from_millis(400));
        }
        let baseline = read_now();
        if baseline["rows"].as_u64().unwrap_or(0) == 0 {
            panic!("微信树是空的：请先手动打开一次微信主窗口，再跑这个用例");
        }
        log.push(serde_json::json!({ "step": "0-活树基线", "at": baseline }));

        println!("\n================ 请在接下来 45 秒内点微信窗口右上角的 X ================");
        println!("点完 10 秒内请不要动键盘鼠标（我要测隐形重建）。\n");

        let deadline = Instant::now() + Duration::from_secs(45);
        let mut was_visible = true;
        let mut handled = false;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(40));
            let Some(win) = find_window() else { continue };
            if !was_visible {
                continue;
            }
            if win.visible {
                continue;
            }
            // 用户点了 X：此刻树已被微信同步拆掉，直接进入隐形重建
            let previous = unsafe { GetForegroundWindow() };
            log.push(serde_json::json!({ "step": "B-检测到隐藏（此刻的树）", "at": read_now() }));
            park(hwnd, -4000, -4000);
            let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
            let _ = unsafe { SetForegroundWindow(hwnd) };
            let began = Instant::now();
            for target in [300u64, 800, 1500, 2500, 3500] {
                let wait = target.saturating_sub(began.elapsed().as_millis() as u64);
                std::thread::sleep(Duration::from_millis(wait));
                log.push(serde_json::json!({
                    "step": format!("B-屏幕外隐形激活+{target}ms"),
                    "at": read_now(),
                }));
            }
            // 还焦点（窗口仍在屏幕外）
            let _ = unsafe { SetForegroundWindow(previous) };
            for target in [500u64, 1500, 4000] {
                std::thread::sleep(Duration::from_millis(target));
                log.push(serde_json::json!({
                    "step": format!("B-还焦点后+{target}ms"),
                    "at": read_now(),
                }));
            }
            // 再把它藏起来，看树还在不在
            let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
            for target in [500u64, 2000, 5000] {
                std::thread::sleep(Duration::from_millis(target));
                log.push(serde_json::json!({
                    "step": format!("B-再隐藏+{target}ms"),
                    "at": read_now(),
                }));
            }
            was_visible = false;
            handled = true;
            // `was_visible` 只在这一轮之前被读，赋值后就 break 了 —— 留着这个赋值只为
            // 表达「状态已变」，用 `let _` 消掉 unused_assignments 的噪音。
            let _ = was_visible;
            break;
        }

        if !handled {
            log.push(serde_json::json!({ "step": "B-没等到你点 X（超时）", "at": read_now() }));
        }

        // 收尾：位置还原，并让窗口回到「微信认为它开着」的可见态，避免留下半吊子状态
        park(hwnd, orig_x, orig_y);
        let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
        std::thread::sleep(Duration::from_millis(700));
        log.push(serde_json::json!({ "step": "9-还原后（窗口留在屏幕上）", "at": read_now() }));

        let report = serde_json::json!({ "steps": log });
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join("wechat-tray-revive.json");
        std::fs::write(&path, serde_json::to_string_pretty(&report).unwrap()).expect("写文件失败");
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
        println!("\n已写入 {}", path.display());
    }

    /// 真机：验证「扣住元素引用」能不能在托盘态续读（Atrium 的托盘读法）。
    ///
    /// 步骤：①先读一遍并扣住 11 个会话行元素；②提示你点微信的 X；③检测到隐藏后
    /// 0.3 s / 2.3 s 各刷新一次，看还能不能读到行、读到的是不是新数据。
    #[test]
    #[ignore = "需要先打开一次微信主窗口；运行期间需要你手动点一次微信的 X"]
    fn probe_held_rows() {
        use std::time::{Duration, Instant};

        // 全部读取都在**同一个 UIA 客户端、同一个线程**上做 —— Atrium 也是这样。
        // 上一版每次都新起客户端，元素引用跨客户端刷新会失败，测出来的结论不可信。
        let report = uia::on_uia_thread(|automation| {
            let mut reader = Reader::new();
            let mut log: Vec<serde_json::Value> = Vec::new();

            fn describe(outcome: &ReadOutcome) -> serde_json::Value {
                serde_json::json!({
                    "rows": outcome.rows.len(),
                    "from_held": outcome.from_held,
                    "titles": outcome.rows.iter().take(12).map(|r| format!("{}|{}|{}", r.title, r.unread, r.time)).collect::<Vec<_>>(),
                    // 隐藏后 time 变空 → 要看清是解析退化了，还是微信给的 Name 本身变了。
                    "detail": outcome.rows.iter().take(6).map(|r| serde_json::json!({
                        "title": r.title,
                        "time": r.time,
                        "unread": r.unread,
                        "preview": r.preview,
                        "muted": r.muted,
                        "raw": r.raw_name.replace('\n', "\\n"),
                    })).collect::<Vec<_>>(),
                })
            }

            let first = reader.read(automation)?;
            if first.rows.is_empty() {
                return Err(String::from(
                    "微信树是空的：请先手动打开一次微信主窗口，停在会话列表，再跑这个用例",
                ));
            }
            let held = reader.held_len();
            log.push(serde_json::json!({ "step": "0-实时读取（已扣住元素）", "held": held, "at": describe(&first) }));

            // 自检：树还活着的时候刷新一次。这一步失败就说明是刷新调用本身的问题，
            // 与「窗口藏起来」无关，先修它再谈托盘。
            let live_refresh = reader.refresh_now(automation);
            log.push(serde_json::json!({
                "step": "0.5-树活着时刷新扣住的元素",
                "held_now": reader.held_len(),
                "at": live_refresh.as_ref().map(describe).unwrap_or_else(|e| serde_json::json!({ "error": e })),
            }));
            println!("\n已扣住 {held} 个会话行元素（同一客户端内）。");
            println!("================ 请在接下来 60 秒内点微信窗口右上角的 X（关到托盘）================");
            println!("检测到你关窗后我会再刷新三次，落盘到 Temp\\wechat-held.json。\n");

            let deadline = Instant::now() + Duration::from_secs(60);
            let mut was_visible = true;
            let mut handled = false;
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(40));
                let Some(win) = find_window() else { continue };
                if was_visible && !win.visible {
                    for (label, wait_ms) in [
                        ("1-刚隐藏（0ms）", 0u64),
                        ("2-隐藏+300ms", 300),
                        ("3-隐藏+2.3s", 2000),
                    ] {
                        if wait_ms > 0 {
                            std::thread::sleep(Duration::from_millis(wait_ms));
                        }
                        let outcome = reader.read(automation);
                        log.push(serde_json::json!({
                            "step": label,
                            "held_now": reader.held_len(),
                            "at": outcome.as_ref().map(describe).unwrap_or_else(|e| serde_json::json!({ "error": e })),
                        }));
                    }
                    handled = true;
                    let _ = was_visible;
                    break;
                }
                was_visible = win.visible;
            }
            if !handled {
                log.push(serde_json::json!({ "step": "9-没等到你点 X（超时）" }));
            }
            Ok(serde_json::json!({ "steps": log }))
        });

        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join("wechat-held.json");
        let payload = match &report {
            Ok(value) => value.clone(),
            Err(err) => serde_json::json!({ "error": err }),
        };
        std::fs::write(&path, serde_json::to_string_pretty(&payload).unwrap()).expect("写文件失败");
        println!("{}", serde_json::to_string_pretty(&payload).unwrap());
        println!("\n已写入 {}", path.display());
        if let Err(err) = report {
            panic!("{err}");
        }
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

}

//! 聊天应用（微信 / 飞书）消息读取。
//!
//! 阶段划分（见交接文档 `Temp/handoffs/handoff-chat-uia.md` §8.5）：
//! - **Phase 1（已完成）**：`uia.rs` 底座 + `chat_probe` 现场取证命令；
//! - **Phase 2（已完成）**：`wechat.rs` —— `mmui::ChatSessionCell` 行 + 未读数上升才提醒；
//! - **Phase 3（已完成）**：`feishu.rs` —— `a11y_feed_card_item` 分段解析；
//! - **Phase 4（已完成）**：本文件下半部分 —— 1 s 轮询线程、`push_external` 发卡、
//!   `set_chat_watch` 开关、`chat_status` 状态查询、微信忙碌状态抑制。
//!
//! 微信的 UIA 树只有窗口被打开过一次才存在（§9 实测）。读不到时**不动用户的窗口**：
//! 只发一条「需要打开一次微信」的提示卡，并在设置页把那一路显示成未就绪。
//!
//! `chat_probe` 是保留在 app 里的探针：以后现场排查不用再单开一个 crate，
//! 直接 `invoke("chat_probe")` 就能拿到窗口清单与各查询的计数、耗时、前几行文本。

pub mod feishu;
pub mod icons;
pub mod uia;
pub mod watcher;
pub mod wechat;

use std::time::Instant;

use serde_json::{json, Value};

use uia::WindowInfo;

/// 微信会话单元的类名（本机 4.2.0.53 实测：11 行）。
const WECHAT_CELL_CLASS: &str = "mmui::ChatSessionCell";

/// 备选类名：万一某个微信版本改了名，探针能直接告出新名字有没有命中。
const WECHAT_CELL_CLASS_ALT: [&str; 3] = ["ChatSessionCell", "mmui::SessionCell", "ChatSession"];

/// 不可能存在的类名。这个计数**必须是 0**，否则说明条件根本没生效，
/// 同一轮的其它计数也全部作废（托管封装那次的教训）。
const IMPOSSIBLE_CLASS: &str = "ZZZNoSuchClassAtAll";

/// 报告里每条查询最多带回多少行 —— 探针是给人看的，不需要全量。
const PROBE_ROW_LIMIT: usize = 16;

/// 报告里最多列多少个窗口。
const PROBE_WINDOW_LIMIT: usize = 60;

/// 现场取证：窗口清单 + 微信/飞书的 UIA 查询计数与前几行文本。
///
/// - `hwnd`：只查这一个窗口（十进制或 `0x` 十六进制都行）；
/// - `all`：窗口清单是否列出全部顶层窗口（默认只列 `QWindowIcon*` / `Chrome_WidgetWin_1`）。
#[tauri::command]
pub async fn chat_probe(hwnd: Option<i64>, all: Option<bool>) -> Result<Value, String> {
    let all = all.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || probe_blocking(hwnd, all))
        .await
        .map_err(|e| format!("spawn_blocking: {e}"))?
}

fn probe_blocking(hwnd: Option<i64>, all: bool) -> Result<Value, String> {
    let started = Instant::now();
    let windows = uia::enum_windows();

    let inventory: Vec<&WindowInfo> = windows
        .iter()
        .filter(|w| {
            all || w.class_name.contains("QWindowIcon") || w.class_name == "Chrome_WidgetWin_1"
        })
        .collect();

    let targets = pick_targets(&windows, hwnd);
    if targets.is_empty() {
        return Ok(json!({
            "ok": false,
            "error": "没有匹配到微信/飞书窗口；传 hwnd 可指定，传 all=true 可列出全部窗口",
            "windows": inventory.iter().take(PROBE_WINDOW_LIMIT).map(|w| window_json(w)).collect::<Vec<_>>(),
            "elapsed_ms": started.elapsed().as_millis(),
        }));
    }

    let details = uia::on_uia_thread(move |automation| {
        let mut out = Vec::with_capacity(targets.len());
        for win in &targets {
            out.push(probe_one(automation, win)?);
        }
        Ok(out)
    })?;

    Ok(json!({
        "ok": true,
        "elapsed_ms": started.elapsed().as_millis(),
        "windows": inventory.iter().take(PROBE_WINDOW_LIMIT).map(|w| window_json(w)).collect::<Vec<_>>(),
        "targets": details,
    }))
}

/// 选目标窗口：显式 `hwnd` 优先，否则按「微信 + 飞书」各挑一个。
///
/// 两个坑（实测踩到过）：
/// 1. 不能用「标题包含」做主判据 —— 本应用自己的窗口标题里也会出现「微信」「飞书」，
///    第一次跑就把 DSH 窗口当成了飞书主窗口。先要求**标题完全相等**，再退到包含。
/// 2. 不能选自己进程的窗口。
fn pick_targets(windows: &[WindowInfo], hwnd: Option<i64>) -> Vec<WindowInfo> {
    if let Some(id) = hwnd {
        return windows.iter().filter(|w| w.hwnd == id).cloned().collect();
    }

    let me = std::process::id();
    let mut targets = Vec::new();

    if let Some(wechat) = best_window(windows, |w| {
        w.pid != me && w.class_name.contains("QWindowIcon") && w.title == "微信"
    })
    .or_else(|| {
        best_window(windows, |w| {
            w.pid != me && w.class_name.contains("QWindowIcon") && w.title.contains("微信")
        })
    }) {
        targets.push(wechat);
    }

    if let Some(feishu) = best_window(windows, |w| {
        w.pid != me && w.class_name == "Chrome_WidgetWin_1" && w.title == "飞书"
    })
    .or_else(|| {
        best_window(windows, |w| {
            w.pid != me && w.class_name == "Chrome_WidgetWin_1" && w.title.starts_with("飞书")
        })
    }) {
        targets.push(feishu);
    }

    targets
}

/// 满足条件的窗口里取面积最大的那个（同标题可能有隐藏的旧壳）。
fn best_window<F>(windows: &[WindowInfo], matches: F) -> Option<WindowInfo>
where
    F: Fn(&WindowInfo) -> bool,
{
    windows
        .iter()
        .filter(|w| matches(w))
        .max_by_key(|w| w.width() * w.height())
        .cloned()
}

fn window_json(w: &WindowInfo) -> Value {
    json!({
        "hwnd": w.hwnd,
        "hwnd_hex": format!("0x{:X}", w.hwnd),
        "pid": w.pid,
        "class": w.class_name,
        "title": w.title,
        "width": w.width(),
        "height": w.height(),
        "rect": [w.left, w.top, w.right, w.bottom],
        "visible": w.visible,
        "minimized": w.minimized,
        "enabled": w.enabled,
        "tool_window": w.tool_window,
        "owned": w.owned,
        "hung": w.hung,
    })
}

fn query_json(result: uia::QueryResult) -> Value {
    json!({
        "total": result.total,
        "elapsed_ms": result.elapsed_ms,
        "rows": result.rows.iter().map(|r| json!({
            "name": r.name,
            "autoid": r.automation_id,
            "class": r.class_name,
            "control_type": r.control_type,
            // 原始 Name 与它的分行数：解析会话行靠的是分行结构，压平后的 name 看不出分在哪。
            "raw_newlines": r.raw_name.matches('\n').count(),
            "raw": r.raw_name,
        })).collect::<Vec<_>>(),
    })
}

/// 单窗口的全套探针：旧法计数、缓存 census、微信会话单元、校验用不可能类名、Text 段。
fn probe_one(automation: &windows::Win32::UI::Accessibility::IUIAutomation, win: &WindowInfo) -> Result<Value, String> {
    let (plain_total, plain_ms) = uia::plain_descendant_count(automation, win)?;

    let truth = uia::true_condition(automation)?;
    let census = uia::query(automation, win, &truth, 0)?;

    let control = uia::class_condition(automation, IMPOSSIBLE_CLASS)?;
    let control_query = uia::query(automation, win, &control, 0)?;

    let cell = uia::class_condition(automation, WECHAT_CELL_CLASS)?;
    let cells = uia::query(automation, win, &cell, PROBE_ROW_LIMIT)?;

    let mut alternates = Vec::new();
    for alt in WECHAT_CELL_CLASS_ALT {
        let cond = uia::class_condition(automation, alt)?;
        let q = uia::query(automation, win, &cond, 0)?;
        alternates.push(json!({ "class": alt, "total": q.total, "elapsed_ms": q.elapsed_ms }));
    }

    let text = uia::text_condition(automation)?;
    let texts = uia::query(automation, win, &text, PROBE_ROW_LIMIT)?;

    Ok(json!({
        "hwnd": win.hwnd,
        "hwnd_hex": format!("0x{:X}", win.hwnd),
        "class": win.class_name,
        "title": win.title,
        "plain_descendants": { "total": plain_total, "elapsed_ms": plain_ms },
        "cached_census": census.total,
        "control_impossible_class": {
            "class": IMPOSSIBLE_CLASS,
            "total": control_query.total,
            "must_be_zero": true,
        },
        "wechat_cells": query_json(cells),
        "wechat_cells_alternates": alternates,
        "text_segments": query_json(texts),
    }))
}

// ── 常驻监听（Phase 4）──────────────────────────────────────
//
// 两个来源各占一条线程（UIA 客户端进程内串行，靠 `uia::on_uia_thread` 里的
// `UIA_LOCK` 保证不并发撞 E_FAIL）。线程每 1 s 醒一次，自己看开关，
// 所以开关变化不需要重启线程 —— 前端改一下 `set_chat_watch` 就生效。

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::http_bridge;
use crate::notifications::NotificationItem;

/// 微信的 id 空间（见 `notifications.rs` 顶部表格）。
pub const WECHAT_ID_BASE: i64 = -(1i64 << 40);
/// 飞书的 id 空间。
pub const FEISHU_ID_BASE: i64 = -(2i64 << 40);

/// 一条聊天提醒在岛里留多久。比 HTTP 的默认 1h 短：聊天气泡的价值就在「刚来」。
const NOTICE_TTL_SECS: i64 = 1800;

/// 轮询间隔。用户定的 1 s —— UIA 一次遍历 11–35 ms，代价可忽略。
const POLL_INTERVAL: Duration = Duration::from_secs(1);

/// 微信「树正在建」时的重试节奏：打开主窗口后会话列表要 0.5–2 s 才长全，
/// 这一个间隔远小于 1 s 的轮询，又不会把 UIA 线程压满。
const READY_RETRY: Duration = Duration::from_millis(300);

/// 一次轮询里最多等多久（8 × 300 ms ≈ 2.4 s）。超过就交给「未就绪」分支。
const READY_GRACE: Duration = Duration::from_millis(2500);

/// 读不到微信时那张「请打开一次」提示卡留多久。它是提示而不是消息，别占着岛太久。
const HINT_TTL_SECS: i64 = 600;

/// 两个开关。默认值与前端 `DEFAULT_SETTINGS` 一致（两个来源都开），
/// 前端设置加载完会再下发一次纠正。
#[derive(Clone, Copy, Debug)]
pub struct Switches {
    pub wechat: bool,
    pub feishu: bool,
}

impl Default for Switches {
    fn default() -> Self {
        Self {
            wechat: true,
            feishu: true,
        }
    }
}

static SWITCHES: LazyLock<Mutex<Switches>> = LazyLock::new(|| Mutex::new(Switches::default()));

pub fn switches() -> Switches {
    *SWITCHES.lock().unwrap_or_else(|e| e.into_inner())
}

fn enabled(kind: &str) -> bool {
    let s = switches();
    match kind {
        "wechat" => s.wechat,
        "feishu" => s.feishu,
        _ => false,
    }
}

/// 打开/关闭某个来源。`kind` 只认 `"wechat"` / `"feishu"`。
pub fn set_enabled(kind: &str, enabled: bool) {
    let mut s = SWITCHES.lock().unwrap_or_else(|e| e.into_inner());
    match kind {
        "wechat" => s.wechat = enabled,
        "feishu" => s.feishu = enabled,
        other => eprintln!("[chat] 未知来源 {other}，忽略"),
    }
}

/// 起两条常驻线程（`setup` 里调用一次）。
pub fn spawn_all(app: AppHandle) {
    spawn_named("chat-wechat", {
        let app = app.clone();
        move || watch_wechat(&app)
    });
    spawn_named("chat-feishu", move || watch_feishu(&app));
}

fn spawn_named(name: &str, job: impl FnOnce() + Send + 'static) {
    let spawned = std::thread::Builder::new()
        .name(name.into())
        .spawn(job);
    if let Err(err) = spawned {
        eprintln!("[chat] 起线程 {name} 失败: {err}");
    }
}

/// 微信读者实例：**必须跨轮次保留**，它手里扣着 11 个会话行的元素引用 ——
/// 微信关到托盘时会同步拆掉可访问性树，只有这些引用还能用 `BuildUpdatedCache` 续读。
static WECHAT_READER: LazyLock<Mutex<wechat::Reader>> =
    LazyLock::new(|| Mutex::new(wechat::Reader::new()));

/// 在 UIA 线程上读一轮微信（读者实例留在原地，元素引用不丢）。
fn read_wechat() -> Result<wechat::ReadOutcome, String> {
    uia::on_uia_thread(|automation| {
        let mut reader = WECHAT_READER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        reader.read(automation)
    })
}

/// 读一轮微信，并在「树还没长出来」时按 `READY_RETRY` 重试（最多 `READY_GRACE`）。
///
/// 为什么要重试而不是等下一轮 1 s 轮询：用户点开微信主窗口的那一下，窗口已经在了，
/// 树却在重建 —— 只读一次会读到 0~2 行，正是「打开主窗口后不读取 / 只读到 2 个会话」
/// 的现场（低完整性与权限不对等的进程也长这样，见 `wechat::TreeState`）。
/// 重试只发生在 `Building`；`Absent`（窗口根本不在）直接返回，不空转。
fn read_wechat_ready() -> Result<wechat::ReadOutcome, String> {
    let deadline = Instant::now() + READY_GRACE;
    loop {
        let outcome = read_wechat();
        let usable = match &outcome {
            Ok(outcome) => {
                outcome.tree == wechat::TreeState::Live
                    || outcome.rows.len() >= wechat::MIN_TRUSTED_ROWS
            }
            Err(_) => false,
        };
        if usable || Instant::now() >= deadline {
            return outcome;
        }
        if matches!(&outcome, Ok(o) if o.tree == wechat::TreeState::Absent) {
            return outcome;
        }
        std::thread::sleep(READY_RETRY);
    }
}

/// 微信：读会话列表 → 差分 → 发卡。用户在看微信（或弹着对话框）时只同步基线。
///
/// 微信的 UIA 树要「被打开过一次」才存在（交接文档 §9），而它登录时会自动开主窗口，
/// 所以这个前提通常已满足。真读不到时**不去动它的窗口**（老版本自动激活会留下一个
/// 关不掉的微信窗口），只发一条提示卡让用户自己打开一次。
fn watch_wechat(app: &AppHandle) {
    let mut delta = wechat::Watcher::new();
    // 边沿触发：状态只在变化时发事件，避免每秒刷一遍设置页。
    let mut reported_state: Option<&'static str> = None;
    let mut reported_rows: Option<usize> = None;
    // 连续几轮读不到可信行：第 1 轮报「正在建立索引」，第 2 轮起才报「未就绪」并放提示卡。
    // `read_wechat_ready` 已经宽限了 2.4 s，再加一轮 1 s 足够分辨「在重建」与「真没开」。
    let mut quiet_rounds = 0u32;

    loop {
        std::thread::sleep(POLL_INTERVAL);
        if !enabled("wechat") {
            continue;
        }

        let busy = wechat::busy_state();
        let outcome = read_wechat_ready();

        let trusted = match &outcome {
            Ok(outcome) => outcome.rows.len() >= wechat::MIN_TRUSTED_ROWS,
            Err(_) => false,
        };

        if !trusted {
            if let Err(err) = &outcome {
                // 窗口没了或 COM 抖动：下一轮再试，不刷屏。
                eprintln!("[chat] 读微信失败: {err}");
            }
            quiet_rounds = quiet_rounds.saturating_add(1);
            let state = if quiet_rounds <= 1 { "building" } else { "needs_priming" };
            if reported_state != Some(state) {
                reported_state = Some(state);
                reported_rows = None;
                emit_status(app, "wechat", state, None);
                if state == "needs_priming" {
                    http_bridge::push_external(
                        app,
                        WECHAT_ID_BASE,
                        wechat_needs_window_notice(),
                        HINT_TTL_SECS,
                    );
                }
            }
            continue;
        }

        let outcome = match outcome {
            Ok(outcome) => outcome,
            // 上面 trusted 为真时一定是 Ok，这里只是把错误吞掉继续下一轮。
            Err(_) => continue,
        };
        let rows = outcome.rows.len();
        quiet_rounds = 0;
        if reported_state != Some("ok") || reported_rows != Some(rows) {
            reported_state = Some("ok");
            reported_rows = Some(rows);
            emit_status(app, "wechat", "ok", Some(rows));
        }

        // 无论发不发提醒，都要把基线推进一步 —— 否则「前台时看过的消息」
        // 会在下次切走后被当成新消息补发一遍。
        let events = delta.observe(outcome.rows);
        if busy.suppresses_notice() || events.is_empty() {
            continue;
        }
        for event in events {
            let item = wechat_notice(&event.row, outcome.from_held);
            http_bridge::push_external(app, WECHAT_ID_BASE, item, NOTICE_TTL_SECS);
        }
    }
}

/// 飞书读者实例：和微信一样必须跨轮次保留（扣住的元素是窗口被收起之后唯一的来源）。
static FEISHU_READER: LazyLock<Mutex<feishu::Reader>> =
    LazyLock::new(|| Mutex::new(feishu::Reader::new()));

/// 在 UIA 线程上读一轮飞书。
fn read_feishu() -> Result<feishu::ReadOutcome, String> {
    uia::on_uia_thread(|automation| {
        let mut reader = FEISHU_READER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        reader.read(automation)
    })
}

/// 飞书：读会话列表 → 差分 → 发卡。飞书没有可靠的「用户正在看」判据
/// （它的主窗口一直存在且常驻前台切换），所以不做忙碌抑制。
fn watch_feishu(app: &AppHandle) {
    let mut delta = feishu::Watcher::new();
    let mut last_error: Option<String> = None;
    // 只在行数变化时发一次状态事件（设置页要显示「读到 N 个会话」）。
    let mut reported_rows: Option<usize> = None;

    loop {
        std::thread::sleep(POLL_INTERVAL);
        if !enabled("feishu") {
            continue;
        }

        match read_feishu() {
            Ok(outcome) => {
                last_error = None;
                let rows = outcome.rows.len();
                if rows > 0 && reported_rows != Some(rows) {
                    reported_rows = Some(rows);
                    emit_status(app, "feishu", "ok", Some(rows));
                }
                for event in delta.observe(outcome.rows) {
                    let item = feishu_notice(&event.row);
                    http_bridge::push_external(app, FEISHU_ID_BASE, item, NOTICE_TTL_SECS);
                }
            }
            Err(err) => {
                // 只报第一次，飞书没开时不要每秒刷一屏。
                if last_error.as_deref() != Some(err.as_str()) {
                    eprintln!("[chat] 读飞书失败: {err}");
                    last_error = Some(err);
                }
            }
        }
    }
}

/// 一个来源最近一次读到的状态。设置页首屏要靠它 —— 事件只在**变化**时来，
/// 页面刷新/重新打开时那一次事件早就过去了。
#[derive(Clone, Debug, Serialize)]
pub struct SourceStatus {
    pub kind: String,
    /// `"ok"` / `"building"`（窗口在、树还在长）/ `"needs_priming"`（树根本不在）。
    pub state: String,
    /// 最近一次读到的会话行数（`ok` 以外的状态没有）。
    pub rows: Option<usize>,
}

static STATUSES: LazyLock<Mutex<HashMap<String, SourceStatus>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 各来源最近一次状态，按 `feishu`、`wechat` 的固定顺序返回（前端直接渲染）。
pub fn statuses() -> Vec<SourceStatus> {
    let map = STATUSES.lock().unwrap_or_else(|e| e.into_inner());
    ["feishu", "wechat"]
        .iter()
        .filter_map(|kind| map.get(*kind).cloned())
        .collect()
}

fn emit_status(app: &AppHandle, kind: &str, state: &str, rows: Option<usize>) {
    STATUSES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            kind.to_string(),
            SourceStatus {
                kind: kind.to_string(),
                state: state.to_string(),
                rows,
            },
        );
    let _ = app.emit(
        "chat://status",
        json!({ "kind": kind, "state": state, "rows": rows }),
    );
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 微信的一行 → 一条待发通知。
///
/// 正文优先用摘要；摘要为空（只有媒体占位或纯未读）时退回时间，避免空卡片。
fn wechat_notice(row: &wechat::ChatRow, hidden: bool) -> NotificationItem {
    // 隐藏态微信只给「会话名 + [N条]」，摘要整段不送 —— 这时退化成「N 条新消息」。
    let body = if !row.preview.trim().is_empty() {
        row.preview.clone()
    } else if hidden && row.unread > 0 {
        format!("{} 条新消息", row.unread)
    } else if !row.time.trim().is_empty() {
        row.time.clone()
    } else {
        String::from("有新消息")
    };
    NotificationItem {
        id: 0,
        app_id: format!("uia:wechat:{}", row.key),
        app_name: "微信".into(),
        title: row.title.clone(),
        body,
        created_at: unix_now(),
        kind: "chat".into(),
        source: "wechat".into(),
        external_id: Some(row.key.clone()),
        icon: icons::for_source("wechat"),
    }
}

/// 「读不到微信，请手动打开一次」的提示卡。
///
/// 它不是消息，是提示：微信的 UIA 树要窗口被打开过一次才存在（交接文档 §9），
/// 而我们去动它的窗口会留下关不掉的微信界面，所以只把这件事告诉用户。
fn wechat_needs_window_notice() -> NotificationItem {
    NotificationItem {
        id: 0,
        app_id: "uia:wechat:needs-window".into(),
        app_name: "微信".into(),
        title: "需要打开一次微信".into(),
        body: "微信的会话列表要先被打开过一次才能读取。打开一次微信即可，之后收起也没关系。".into(),
        created_at: unix_now(),
        kind: "chat".into(),
        source: "wechat".into(),
        external_id: Some("needs-window".into()),
        icon: icons::for_source("wechat"),
    }
}

/// 飞书的一行 → 一条待发通知。标签（外部 / 机器人 / 官方…）放在正文最前面。
fn feishu_notice(row: &feishu::FeishuRow) -> NotificationItem {
    let mut body = row.preview.clone();
    if !row.tag.trim().is_empty() {
        body = if body.trim().is_empty() {
            format!("[{}]", row.tag)
        } else {
            format!("[{}] {}", row.tag, body)
        };
    }
    if body.trim().is_empty() {
        body = row.time.clone();
    }
    NotificationItem {
        id: 0,
        app_id: format!("uia:feishu:{}", row.key),
        app_name: "飞书".into(),
        title: row.title.clone(),
        body,
        created_at: unix_now(),
        kind: "chat".into(),
        source: "feishu".into(),
        external_id: Some(row.key.clone()),
        icon: icons::for_source("feishu"),
    }
}

// ── 自测：通知条目的组装（纯函数，不需要窗口） ──────────────

#[cfg(test)]
mod notice_tests {
    use super::*;

    #[test]
    fn wechat_notice_keeps_preview_and_key() {
        let row = wechat::ChatRow {
            key: "session_item_资源汇交流群1⃣️5".into(),
            title: "资源汇交流群1⃣️5".into(),
            automation_id: "session_item_资源汇交流群1⃣️5".into(),
            unread: 4,
            muted: false,
            pinned: false,
            at_me: false,
            time: "13:34".into(),
            preview: "清喜官网：sucaizy.com: [图片]".into(),
            raw_name: String::new(),
        };
        let item = wechat_notice(&row, false);
        assert_eq!(item.source, "wechat");
        assert_eq!(item.app_name, "微信");
        assert_eq!(item.title, "资源汇交流群1⃣️5");
        assert_eq!(item.body, "清喜官网：sucaizy.com: [图片]");
        assert_eq!(item.external_id.as_deref(), Some(row.key.as_str()));
        assert_eq!(item.kind, "chat");
    }

    #[test]
    fn wechat_notice_hidden_uses_unread_count() {
        // 隐藏态微信只送「会话名 + [N条]」，摘要与时间都没有 —— 正文退化成条数。
        let row = wechat::ChatRow {
            key: "session_item_微信支付".into(),
            title: "微信支付".into(),
            automation_id: "session_item_微信支付".into(),
            unread: 3,
            muted: false,
            pinned: false,
            at_me: false,
            time: String::new(),
            preview: String::new(),
            raw_name: String::new(),
        };
        assert_eq!(wechat_notice(&row, true).body, "3 条新消息");
        // 可见态同一条（摘要正好为空）不该冒充条数。
        assert_eq!(wechat_notice(&row, false).body, "有新消息");
    }

    #[test]
    fn wechat_notice_falls_back_to_time() {
        let row = wechat::ChatRow {
            key: "k".into(),
            title: "小c羊毛通知群16".into(),
            automation_id: String::new(),
            unread: 0,
            muted: false,
            pinned: false,
            at_me: false,
            time: "13:27".into(),
            preview: "   ".into(),
            raw_name: String::new(),
        };
        assert_eq!(wechat_notice(&row, false).body, "13:27");
    }

    #[test]
    fn needs_window_notice_tells_the_user_what_to_do() {
        let item = wechat_needs_window_notice();
        assert_eq!(item.source, "wechat");
        assert_eq!(item.app_name, "微信");
        assert_eq!(item.title, "需要打开一次微信");
        // 提示必须说清「打开一次就行，之后收起也没关系」，否则用户会一直挂着窗口。
        assert!(item.body.contains("打开一次"));
        assert!(item.body.contains("收起"));
        assert_eq!(item.external_id.as_deref(), Some("needs-window"));
    }

    #[test]
    fn feishu_notice_prefixes_tag() {
        let row = feishu::FeishuRow {
            key: "用户994557#1".into(),
            title: "用户994557".into(),
            tag: "外部".into(),
            preview: "ghhh".into(),
            time: "11:13".into(),
            unread: 1,
            muted: false,
        };
        let item = feishu_notice(&row);
        assert_eq!(item.source, "feishu");
        assert_eq!(item.app_name, "飞书");
        assert_eq!(item.body, "[外部] ghhh");
        assert_eq!(item.external_id.as_deref(), Some("用户994557#1"));
    }

    #[test]
    fn feishu_notice_without_tag_keeps_preview() {
        let row = feishu::FeishuRow {
            key: "k".into(),
            title: "云文档助手".into(),
            tag: String::new(),
            preview: "新文档已生成".into(),
            time: "00:29".into(),
            unread: 2,
            muted: false,
        };
        assert_eq!(feishu_notice(&row).body, "新文档已生成");
    }

    #[test]
    fn switches_round_trip() {
        // 默认值要与前端 DEFAULT_SETTINGS 一致：两个来源都开。
        let initial = Switches::default();
        assert!(initial.wechat && initial.feishu);

        set_enabled("wechat", false);
        assert!(!enabled("wechat"));
        assert!(enabled("feishu"));
        set_enabled("wechat", true);
        assert!(enabled("wechat"));
    }
}

// ── 自测：不开 devtools 也能验证 ─────────────────────────────
//
// 在**普通终端**里跑（沙箱里 UIA 跨进程树遍历被阻断，只会拿到 0）：
//
//   cargo test --manifest-path src-tauri\Cargo.toml --lib chat:: -- --ignored --nocapture
//
// 报告同时落到 Temp/chat-probe.json，可以直接用编辑器打开看行文本。

#[cfg(test)]
mod probe_tests {
    use super::*;

    fn write_report(report: &Value) -> std::path::PathBuf {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join("chat-probe.json");
        let json = serde_json::to_string_pretty(report).expect("报告序列化失败");
        std::fs::write(&path, json).expect("报告写文件失败");
        path
    }

    #[test]
    #[ignore = "需要普通终端（Medium 完整性）：沙箱里 UIA 跨进程树遍历被阻断，计数恒为 0"]
    fn dump_probe_report_to_temp() {
        let report = probe_blocking(None, false).expect("探针失败");
        let path = write_report(&report);
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
        println!("\n报告已写入 {}", path.display());
    }

    /// 微信窗口态取证：托盘隐藏 / 最小化 / 桌面三种状态下，树里到底还有没有东西。
    ///
    /// 用途：真机反馈「打开微信能读到，关掉主窗口就变未就绪」。这里把所有
    /// `QWindowIcon` 窗口（不筛可见性）都列出来，各自报 plain / census / cells 三个计数，
    /// 就能分清是「窗口没了」「ElementFromHandle 失败」还是「树真的是空的」。
    #[test]
    #[ignore = "需要普通终端（Medium 完整性）：沙箱里 UIA 跨进程树遍历被阻断"]
    fn dump_wechat_state() {
        let me = std::process::id();
        let windows: Vec<WindowInfo> = uia::enum_windows()
            .into_iter()
            .filter(|w| w.pid != me && w.class_name.contains("QWindowIcon"))
            .collect();

        let report = uia::on_uia_thread(move |automation| {
            let truth = uia::true_condition(automation)?;
            let cells = uia::class_condition(automation, WECHAT_CELL_CLASS)?;
            let mut out = Vec::new();
            for win in windows.iter() {
                let plain = uia::plain_descendant_count(automation, win);
                let census = uia::query(automation, win, &truth, 8);
                let hits = uia::query(automation, win, &cells, 3);
                out.push(json!({
                    "hwnd": win.hwnd,
                    "pid": win.pid,
                    "className": win.class_name,
                    "title": win.title,
                    "visible": win.visible,
                    "minimized": win.minimized,
                    "enabled": win.enabled,
                    "owned": win.owned,
                    "toolWindow": win.tool_window,
                    "hung": win.hung,
                    "size": [win.width(), win.height()],
                    "plain": match plain {
                        Ok((total, elapsed_ms)) => json!({ "total": total, "elapsedMs": elapsed_ms }),
                        Err(err) => json!({ "error": err }),
                    },
                    "census": match census {
                        Ok(q) => json!({ "total": q.total }),
                        Err(err) => json!({ "error": err }),
                    },
                    "cells": match hits {
                        Ok(q) => json!({ "total": q.total }),
                        Err(err) => json!({ "error": err }),
                    },
                }));
            }
            Ok(out)
        })
        .expect("查询失败");

        let report = json!({
            "takenAt": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
            "tag": std::env::var("CHAT_STATE_TAG").unwrap_or_default(),
            "windows": report,
        });
        // 三种窗口态各跑一次时用 `CHAT_STATE_TAG=tray|min|open` 区分落盘文件，互不覆盖。
        let tag = std::env::var("CHAT_STATE_TAG").unwrap_or_default();
        let suffix = if tag.is_empty() {
            String::new()
        } else {
            format!("-{tag}")
        };
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join(format!("wechat-state{suffix}.json"));
        std::fs::write(&path, serde_json::to_string_pretty(&report).unwrap()).expect("写文件失败");
        println!("{}", serde_json::to_string_pretty(&report).unwrap());
        println!("\n已写入 {}", path.display());
    }

    /// 阳性对照：不可能存在的类名必须是 0。这条在沙箱里也成立，
    /// 所以它能当「UIA 客户端本身没坏」的冒烟测试。
    #[test]
    fn impossible_class_stays_zero() {
        let report = probe_blocking(None, false).expect("探针失败");
        let targets = report["targets"].as_array().cloned().unwrap_or_default();
        if targets.is_empty() {
            eprintln!("跳过：当前没有微信/飞书窗口");
            return;
        }
        for target in targets {
            let total = target["control_impossible_class"]["total"].as_u64().unwrap_or(1);
            assert_eq!(total, 0, "{}: 不可能存在的类名命中了，其它计数全部作废", target["title"]);
        }
    }

    /// 飞书主窗口整棵树落盘：看「会话行」到底挂在哪一类节点上。
    ///
    /// census 的类名直方图里出现过 `NewMessageContextMenuTrigger … message-section-chat`，
    /// 但直方图里的类名被我截断了。这个用例把每个节点的 class / autoid / Name 首行
    /// 打出来，必要时再决定用哪个类名做条件。
    #[test]
    #[ignore = "需要普通终端（Medium 完整性）：沙箱里 UIA 跨进程树遍历被阻断"]
    fn dump_feishu_tree() {
        let feishu = pick_targets(&uia::enum_windows(), None)
            .into_iter()
            .find(|w| w.title == "飞书")
            .expect("没找到飞书主窗口");

        let query = uia::on_uia_thread(move |automation| {
            let truth = uia::true_condition(automation)?;
            uia::query(automation, &feishu, &truth, 400)
        })
        .expect("查询失败");

        println!("\n=== 飞书 {} 个节点（前 {} 条） ===", query.total, query.rows.len());
        for (index, row) in query.rows.iter().enumerate() {
            let head = row.raw_name.lines().next().unwrap_or("");
            println!(
                "{:>3}. [{:>5}] autoid=[{}] {}",
                index + 1,
                row.control_type,
                row.automation_id,
                head
            );
            if !row.class_name.is_empty() {
                println!("      class={}", row.class_name);
            }
        }

        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join("feishu-tree.json");
        let json = serde_json::to_string_pretty(&query_json(query)).expect("序列化失败");
        std::fs::write(&path, json).expect("写文件失败");
        println!("\n已写入 {}", path.display());
    }
}
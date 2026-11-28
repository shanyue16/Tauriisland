//! 聊天应用（微信 / 飞书）消息读取。
//!
//! 阶段划分（见交接文档 `Temp/handoffs/handoff-chat-uia.md` §8.5）：
//! - **Phase 1（已完成）**：`uia.rs` 底座 + `chat_probe` 现场取证命令；
//! - **Phase 2（已完成）**：`wechat.rs` —— `mmui::ChatSessionCell` 行 + 未读数上升才提醒；
//! - Phase 3：`feishu.rs` —— 主窗口 `message-section-chat` 增量；
//! - Phase 4：接 `push_external` / `set_chat_watch` / 设置项。
//!
//! `chat_probe` 是保留在 app 里的探针：以后现场排查不用再单开一个 crate，
//! 直接 `invoke("chat_probe")` 就能拿到窗口清单与各查询的计数、耗时、前几行文本。

pub mod feishu;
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
//! 最小态隐藏的「贴近屏幕上边缘唤起」。
//!
//! 为什么不是前端做：隐藏后的窗口对鼠标透明（`set_ignore_cursor_events(true)`）或被压到
//! 6px 高，前端收不到 mouseenter/mousemove，只有 Rust 能拿到真实光标位置。
//!
//! 一条常驻轮询线程（120ms）读 `GetCursorPos`，对**每一块岛窗口**分别命中
//! 「屏幕顶边 4px 内 + 岛的水平范围」时 emit `island://top-edge { label, inside }`；
//! 指针离开顶边且不在窗口上时 emit false。前端只处理 `label` 是自己的那些事件，
//! 收到 true 就临时显示岛、收到 false 后再延时收起（延迟在前端做，便于和动效同步）。
//!
//! 不新建进程、无窗口句柄持有：`run()` 返回即随进程结束。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// 顶边热区厚度（物理像素）。4px 与「鼠标贴边」的手感接近，再厚会误触。
const EDGE_PX: i32 = 4;
/// 轮询间隔。120ms 足够跟手，又不会让常驻线程白白吃 CPU。
const POLL_MS: u64 = 120;

/// 0 = off，1 = full，2 = strip（与前端 `settings.minimalHidden` 对应）
static MODE: AtomicU8 = AtomicU8::new(0);

pub fn set_mode(mode: &str) {
    let v = match mode {
        "full" => 1,
        "strip" => 2,
        _ => 0,
    };
    MODE.store(v, Ordering::SeqCst);
}

#[cfg(windows)]
fn cursor_pos() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT::default();
    // SAFETY: GetCursorPos 只写一个调用方提供的 POINT，不需要额外前置条件。
    unsafe { GetCursorPos(&mut p).ok()? };
    Some((p.x, p.y))
}

#[cfg(not(windows))]
fn cursor_pos() -> Option<(i32, i32)> {
    None
}

/// 顶边热区判定：y 在屏幕顶边 4px 内，x 落在岛的水平范围（各放宽 8px 好点）。
fn in_edge_zone(cx: i32, cy: i32, left: i32, right: i32, monitor_top: i32) -> bool {
    cy >= monitor_top - 2
        && cy <= monitor_top + EDGE_PX
        && cx >= left - 8
        && cx <= right + 8
}

pub fn spawn_watcher(app: AppHandle) {
    // 每个窗口上一次广播的状态（按 label 分开，只在翻转时 emit，避免 8Hz 事件刷屏）。
    let mut revealed: HashMap<String, bool> = HashMap::new();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(POLL_MS));

        if MODE.load(Ordering::SeqCst) == 0 {
            revealed.clear();
            continue;
        }
        let Some((cx, cy)) = cursor_pos() else {
            continue;
        };

        let mut alive: HashSet<String> = HashSet::new();
        for label in crate::island_windows::island_labels(&app) {
            let Some(window) = app.get_webview_window(&label) else {
                continue;
            };
            let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else {
                continue;
            };
            let left = pos.x;
            let right = pos.x + size.width as i32;
            let bottom = pos.y + size.height as i32;
            // 岛所在显示器的顶边（多显示器时不是永远 0）。拿不到显示器就不判顶边。
            let monitor_top = window
                .current_monitor()
                .ok()
                .flatten()
                .map(|m| m.position().y)
                .unwrap_or(0);

            // 顶边热区：y 在屏幕顶边 4px 内，x 落在岛的水平范围（各放宽 8px 好点）。
            let edge = in_edge_zone(cx, cy, left, right, monitor_top);
            // 已经显示出来时，把「指针在窗口矩形内」也算作热区：否则指针往下挪到岛体上
            // 就立刻判为离开、1s 后把用户正在看的岛藏起来。
            let was = *revealed.get(&label).unwrap_or(&false);
            let over_window =
                was && cx >= left && cx <= right && cy >= pos.y && cy <= bottom;

            let inside = edge || over_window;
            if inside != was {
                revealed.insert(label.clone(), inside);
                let _ = app.emit(
                    "island://top-edge",
                    serde_json::json!({ "label": label, "inside": inside }),
                );
            }
            alive.insert(label);
        }
        revealed.retain(|label, _| alive.contains(label));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edge_zone_needs_top_edge_and_horizontal_overlap() {
        // 岛：x 1000..1220，主屏顶边 0
        assert!(in_edge_zone(1100, 0, 1000, 1220, 0));
        assert!(in_edge_zone(1100, 2, 1000, 1220, 0));
        // 稍微偏左/右仍算（各放宽 8px）
        assert!(in_edge_zone(995, 1, 1000, 1220, 0));
        assert!(in_edge_zone(1226, 1, 1000, 1220, 0));
        // 太靠边、在线下、或远离岛的水平范围都不算
        assert!(!in_edge_zone(900, 1, 1000, 1220, 0));
        assert!(!in_edge_zone(1100, 8, 1000, 1220, 0));
    }

    #[test]
    fn edge_zone_follows_monitor_top() {
        // 副屏在 y=1080：靠近副屏顶边才算，不能拿主屏的 0 去比
        assert!(in_edge_zone(1100, 1080, 1000, 1220, 1080));
        assert!(in_edge_zone(1100, 1082, 1000, 1220, 1080));
        assert!(!in_edge_zone(1100, 1086, 1000, 1220, 1080));
        assert!(!in_edge_zone(1100, 0, 1000, 1220, 1080));
    }

    #[test]
    fn mode_mapping_off_full_strip() {
        set_mode("off");
        assert_eq!(MODE.load(Ordering::SeqCst), 0);
        set_mode("full");
        assert_eq!(MODE.load(Ordering::SeqCst), 1);
        set_mode("strip");
        assert_eq!(MODE.load(Ordering::SeqCst), 2);
        // 未知值必须是 off，不能默认开启
        set_mode("bogus");
        assert_eq!(MODE.load(Ordering::SeqCst), 0);
    }
}

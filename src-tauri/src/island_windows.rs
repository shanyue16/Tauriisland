//! 多显示器多选：主窗口之外，每台额外选中的显示器一个镜像岛窗口。
//!
//! 为什么不是一个窗口铺满 / 前端复制内容：Windows 的窗口只能属于一台显示器，
//! 想同时在两块屏上出岛，只能是两个宿主窗口。它们加载同一份前端，按窗口
//! label（`main` / `island-1` / `island-2`…）查到「自己负责哪台显示器」，
//! 各自摆位、各自跟随悬停状态；设置、音乐、提醒仍由主窗口之外的那份逻辑统一提供。
//!
//! `ASSIGNED` 保存「第 i 个岛窗口 → 显示器 key」的映射，index 0 恒为 `main`。
//! 显示器 key 与 `list_monitors` 下发的完全一致（名字@分辨率+坐标），因此拔掉
//! 显示器后前端会剔除失效 key，这里只负责窗口的增删。
//! （触发 dev 重启：改这一行注释即可。2）

use std::sync::Mutex;

use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder,
};

/// 与设置里的 `monitorKeys` 同序；空 = 只有主窗口，跟随窗口当前所在显示器。
static ASSIGNED: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// 窗口增删要串行：每个岛窗口的前端都会在设置变化时调用一次 sync。
static SYNC_LOCK: Mutex<()> = Mutex::new(());

pub fn label_for(index: usize) -> String {
    if index == 0 {
        "main".to_string()
    } else {
        format!("island-{index}")
    }
}

/// `main` → 0，`island-N` → N；其它窗口（settings）返回 None。
fn index_of(label: &str) -> Option<usize> {
    if label == "main" {
        return Some(0);
    }
    label.strip_prefix("island-")?.parse::<usize>().ok()
}

/// 当前岛窗口的 label 列表（按 index 升序，main 在最前）。
pub fn island_labels(app: &AppHandle) -> Vec<String> {
    let mut list: Vec<(usize, String)> = app
        .webview_windows()
        .into_keys()
        .filter_map(|label| index_of(&label).map(|i| (i, label)))
        .collect();
    list.sort_by_key(|(i, _)| *i);
    list.into_iter().map(|(_, l)| l).collect()
}

/// 某个岛窗口负责的显示器 key；`None` = 跟随窗口所在显示器（旧行为）。
pub fn monitor_for_window(label: &str) -> Option<String> {
    let index = index_of(label)?;
    let list = ASSIGNED.lock().ok()?;
    list.get(index).cloned()
}

/// 解析 `名字@宽x高+x,y`。
fn parse_key(key: &str) -> Option<(&str, u32, u32, i32, i32)> {
    let (name, rest) = key.split_once('@')?;
    let (w, rest) = rest.split_once('x')?;
    let (h, rest) = rest.split_once('+')?;
    let (x, y) = rest.split_once(',')?;
    Some((name, w.parse().ok()?, h.parse().ok()?, x.parse().ok()?, y.parse().ok()?))
}

/// 第二个窗口的初始位置：该显示器居中、y=8（逻辑像素）。
/// 前端加载后会按真实状态/贴边样式重新摆，这里只是避免创建瞬间出现在 (0,0)。
/// 目标显示器上该窗口的**物理**位置（左上角）。
///
/// Tauri 的 `LogicalPosition` 会按窗口当前 DPI 换算，跨 DPI 显示器时会偏出屏幕；
/// 这里直接算物理像素，创建时用 `PhysicalPosition`，与 DPI 无关。
fn secondary_initial_pos(app: &AppHandle, key: &str) -> PhysicalPosition<i32> {
    let Some((name, w, h, x, y)) = parse_key(key) else {
        return PhysicalPosition::new(100, 8);
    };
    let Some(main) = app.get_webview_window("main") else {
        return PhysicalPosition::new(100, 8);
    };
    let Ok(monitors) = main.available_monitors() else {
        return PhysicalPosition::new(100, 8);
    };
    for m in monitors {
        let pos = m.position();
        let size = m.size();
        if pos.x != x || pos.y != y || size.width != w || size.height != h {
            continue;
        }
        if m.name().map(|n| n.as_str()) != Some(name) {
            continue;
        }
        let scale = m.scale_factor();
        // 220 是窗口的逻辑宽度；换到物理像素后再按显示器宽度居中。
        let width = (220.0 * scale).round() as i32;
        return PhysicalPosition::new(
            pos.x + (size.width as i32 - width) / 2,
            pos.y + (8.0 * scale).round() as i32,
        );
    }
    PhysicalPosition::new(100, 8)
}

fn create_secondary(app: &AppHandle, index: usize, key: &str) -> Result<(), String> {
    let label = label_for(index);
    crate::boot_log::info("window", &format!("create_secondary label={label} key={key}"));
    if app.get_webview_window(&label).is_some() {
        return Ok(());
    }
    let pos = secondary_initial_pos(app, key);
    // 全屏隐藏 / 手动隐藏期间不要新窗口冒出来，直接按目标状态创建。
    let show_now = !crate::fullscreen::is_hiding() && !crate::hotkeys::is_manual_hidden();
    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("Tauriisland")
        .inner_size(220.0, 56.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .shadow(false)
        .visible(false)
        .min_inner_size(100.0, 20.0)
        .max_inner_size(600.0, 320.0)
        // 必须与 tauri.conf.json 的 additionalBrowserArgs 保持一致：WebView2 的浏览器进程是
        // 按 user-data-dir 共享的，两处参数不一致时第二个 webview 会创建失败（0x8007139F）。
        .additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
             --autoplay-policy=no-user-gesture-required",
        )
        .build()
        .map_err(|e| format!("创建 {label} 失败: {e}"))?;

    // 物理像素摆放；尺寸交给前端（它会按设置再调整一次），这里先给最小态的尺寸，
    // 避免窗口先以错误高度出现、前端再补一刀造成一闪。
    let _ = window.set_position(pos);
    let _ = window.set_size(LogicalSize::new(220.0, 56.0));
    if show_now {
        let _ = window.show();
    }
    crate::boot_log::info(
        "window",
        &format!(
            "镜像岛 {label} key={key} pos={pos:?} show_now={show_now} outer={:?} size={:?} vis={:?}",
            window.outer_position().ok(),
            window.outer_size().ok(),
            window.is_visible().ok()
        ),
    );
    crate::boot_log::info("window", &format!("已创建镜像岛窗口 {label} → {key}"));
    Ok(())
}

/// 按最新的显示器 key 列表增删镜像窗口。**必须在主线程调用**。
pub fn sync(app: &AppHandle, keys: Vec<String>) {
    let _guard = SYNC_LOCK.lock();
    crate::boot_log::info(
        "window",
        &format!("sync start keys={keys:?} islands={:?}", island_labels(app)),
    );
    let mut deduped: Vec<String> = Vec::new();
    for key in keys {
        if !deduped.contains(&key) {
            deduped.push(key);
        }
    }

    if let Ok(mut assigned) = ASSIGNED.lock() {
        *assigned = deduped.clone();
    }

    // 多出来的窗口（包括用户取消勾选的显示器）收掉。保留 index 0 = main。
    for (index, label) in island_labels(app).into_iter().enumerate() {
        if index == 0 {
            continue;
        }
        if index >= deduped.len() {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.close();
            }
        }
    }

    // 缺的补上。
    for (index, key) in deduped.iter().enumerate().skip(1) {
        if let Err(e) = create_secondary(app, index, key) {
            crate::boot_log::error("window", &e);
        }
    }

    // 让所有岛重新查询自己的显示器（顺序变了也要重新摆）。
    let _ = app.emit("islands://assigned", serde_json::json!({ "keys": deduped }));
    crate::boot_log::info(
        "window",
        &format!(
            "sync keys={:?} islands={:?}",
            deduped,
            island_labels(app)
        ),
    );
}

/// 全部收起（快捷键手动隐藏 / 全屏隐藏）。
pub fn hide_all(app: &AppHandle) {
    for label in island_labels(app) {
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.hide();
        }
    }
}

/// 全部显示并恢复置顶（hide→show 后层叠顺序不保证还原）。
pub fn show_all(app: &AppHandle) {
    for label in island_labels(app) {
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.show();
            let _ = window.set_always_on_top(true);
        }
    }
}

/// 托盘「显示灵动岛」用：只补显示已经存在的镜像窗口。
pub fn show_secondaries(app: &AppHandle) {
    for label in island_labels(app) {
        if label == "main" {
            continue;
        }
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.show();
            let _ = window.set_always_on_top(true);
        }
    }
}

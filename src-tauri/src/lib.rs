//! Tauri 后端入口 — Rust SMTC 直接调用 Windows 系统媒体控制 API。
//!
//! 架构变化：去掉了 Python sidecar，所有 SMTC 采集通过 Tauri command 暴露。
//! LRCLIB 歌词获取由前端直接 fetch（capabilities 已放行）。

pub mod boot_log;
mod chat;
mod caldav;
mod clipboard;
mod fullscreen;
mod hotkeys;
mod http_bridge;
mod icons;
mod island_reveal;
mod island_windows;
mod memwatch;
mod notifications;
mod single_instance;
mod smtc;

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder,
};

// ── Tauri 命令 ─────────────────────────────────────────────

/// 打开（或聚焦）独立的设置窗口。
///
/// 为什么要有独立窗口：岛的最大态只有 530×280，十个设置分区挤在里面，
/// 每个分区都得为「高度不够」让步（滑块步长、说明文字被砍）。用户要求
/// 「最大态只留少量设置，更多设置跳转到窗口」，于是岛里只放几个高频项，
/// 完整设置搬到普通窗口里（可缩放、可滚动、有标题栏可最小化）。
///
/// 已存在就 show + unminimize + focus，不重复创建（重复创建会得到第二个
/// 同名 label 的窗口并直接报错）。
/// 设置窗口当前想落在哪个 tab（`open_settings_window(tab)` 写入，
/// 设置页挂载时用 `take_settings_tab` 取走）。
static PENDING_SETTINGS_TAB: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// 打开（或聚焦已有的）设置窗口。
///
/// 三个入口共用：前端 `open_settings_window` 命令、启动参数 `--settings`、
/// 以及第二个实例转发过来的「打开设置」事件。
pub(crate) fn create_settings_window(app: &AppHandle) -> Result<(), String> {
    create_settings_window_at(app, None)
}

/// 打开设置窗口，并让新窗口**从 URL 上**就知道该落在哪个 tab。
///
/// 之前只在内存里存 pending + 前端 `take_settings_tab` 取，实际踩了两个坑：
/// ① React StrictMode 把挂载 effect 跑两遍，第二遍取到 null，又落回「外观」；
/// ② 窗口创建与页面加载存在时序，取早取晚都不可靠。
/// 直接把 tab 写进 `index.html?tab=xxx`，前端从 `location.search` 读 —— 没有竞态。
fn create_settings_window_at(app: &AppHandle, tab: Option<&str>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(());
    }

    let url = match tab.filter(|t| !t.trim().is_empty()) {
        Some(tab) => WebviewUrl::App(format!("index.html?tab={}", url_encode(tab)).into()),
        None => WebviewUrl::App("index.html".into()),
    };

    WebviewWindowBuilder::new(app, "settings", url)
        .title("Tauriisland 设置")
        .inner_size(800.0, 640.0)
        .min_inner_size(620.0, 440.0)
        .resizable(true)
        // 无边框 + 透明：窗口外形完全交给前端画（连续曲率圆角 + 自绘标题栏）。
        // 系统阴影关掉，否则会在四角外侧留一圈方形的 DWM 阴影，和圆角对不上。
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .center()
        .build()
        .map_err(|e| {
            // 窗口创建失败只会在前端弹一个 console.error，dev 里看不见；
            // 这里同时打到终端，排查时不用开 devtools。
            boot_log::error("window", &format!("设置窗口创建失败: {e}"));
            format!("创建设置窗口失败: {e}")
        })?;

    Ok(())
}

/// 极小的百分号编码：tab 名只会是 `[a-z]`，但别把未转义值拼进 URL。
fn url_encode(raw: &str) -> String {
    raw.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

#[tauri::command]
async fn open_settings_window(app: AppHandle, tab: Option<String>) -> Result<(), String> {
    let tab = tab.filter(|t| !t.trim().is_empty());
    if let Some(tab) = tab.clone() {
        if let Ok(mut slot) = PENDING_SETTINGS_TAB.lock() {
            *slot = Some(tab.clone());
        }
        // 窗口已经开着：直接把 tab 推给设置页（新窗口则靠 URL 参数 + take_settings_tab）。
        if let Some(window) = app.get_webview_window("settings") {
            let _ = window.emit("settings:open-tab", tab);
        }
    }
    create_settings_window_at(&app, tab.as_deref())
}

/// 设置页挂载时调用一次，取走「打开时想落在哪个 tab」。
///
/// 用「先存后取」而不是 URL hash / window.eval：新窗口的 WebView 在
/// 创建后还要加载 JS，emit 过去会丢；取一次就清空，不会影响之后的手动切页。
#[tauri::command]
fn take_settings_tab() -> Option<String> {
    PENDING_SETTINGS_TAB
        .lock()
        .ok()
        .and_then(|mut slot| slot.take())
}

/// 获取当前音乐播放信息 — Rust SMTC，自动 spawn_blocking 避免阻塞主线程。
///
/// `whitelist` 由前端传当前音乐白名单：非空时优先返回白名单里的播放器会话。
/// 这样浏览器（不在白名单）放视频抢走系统 current session 时，音乐页仍显示音乐。
#[tauri::command]
async fn get_music(whitelist: Option<Vec<String>>) -> Result<smtc::MusicInfo, String> {
    smtc::get_music_info(whitelist.unwrap_or_default()).await
}

/// SMTC 播放控制 — spawn_blocking + WinRT STA。
#[tauri::command]
async fn control_music(action: String, whitelist: Option<Vec<String>>) -> Result<(), String> {
    smtc::control_music(action, whitelist.unwrap_or_default()).await
}

/// seek 到指定秒数（TryChangePlaybackPositionAsync）。
#[tauri::command]
async fn seek_music(position: f64, whitelist: Option<Vec<String>>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        smtc::seek_music(position, whitelist.unwrap_or_default())
    })
    .await
    .map_err(|e| format!("spawn_blocking: {}", e))?
}

/// 一台显示器（`list_monitors` 下发，「位置」页多显示器多选用）。
///
/// `key` 用「名字@宽x高+x,y」拼出来，**不用系统句柄** —— 句柄每次启动都会变，
/// 存进设置里下次就对不上；名字 + 分辨率 + 位置三者一起才稳定（同型号双屏靠位置区分）。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MonitorInfo {
    key: String,
    /// 系统设备名（`\\.\DISPLAY1`），只在友好名称为空时给用户看
    name: String,
    /// 显示器型号名（EDID 里的友好名称，如 `DELL U2419H`），
    /// 与 Windows 设置 → 显示 里显示的名称一致；读不到时为 None
    friendly_name: Option<String>,
    /// 是否内置屏（笔记本屏幕）。内置屏通常没有 EDID 型号名，
    /// Windows 设置里显示为「内部显示器」，前端据此补这个名字。
    internal: bool,
    /// 物理坐标（虚拟桌面坐标系，可能为负 —— 副屏在主屏左边/上边时）
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale_factor: f64,
    primary: bool,
}

fn monitor_key(name: &str, w: u32, h: u32, x: i32, y: i32) -> String {
    format!("{name}@{w}x{h}+{x},{y}")
}

/// 显示器物理矩形 (x, y, width, height)。
type MonitorRect = (i32, i32, u32, u32);
/// 友好名称 + 是否为内置屏。
type MonitorFriendly = (Option<String>, bool);

/// 枚举显示器的友好名称：物理矩形 (x, y, width, height) → Windows 设置里显示的型号名。
///
/// `EnumDisplayDevicesW` 第二级拿到的是 `Generic PnP Monitor`，和 Windows 设置里
/// 「显示器 2: PM1402」对不上。Windows 设置用的是 `QueryDisplayConfig` 里的
/// `DISPLAYCONFIG_TARGET_DEVICE_NAME.monitorFriendlyDeviceName`，这里走同一条路：
/// 只取活动路径，用源模式的位置和像素尺寸当 key，跟 Tauri 的 Monitor 对上。
#[cfg(windows)]
fn friendly_monitor_names() -> std::collections::HashMap<MonitorRect, MonitorFriendly> {
    use windows::Win32::Devices::Display::{
        DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QueryDisplayConfig,
        DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME, DISPLAYCONFIG_MODE_INFO,
        DISPLAYCONFIG_OUTPUT_TECHNOLOGY_DISPLAYPORT_EMBEDDED,
        DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INTERNAL, DISPLAYCONFIG_OUTPUT_TECHNOLOGY_LVDS,
        DISPLAYCONFIG_OUTPUT_TECHNOLOGY_UDI_EMBEDDED, DISPLAYCONFIG_PATH_INFO,
        DISPLAYCONFIG_TARGET_DEVICE_NAME, QDC_ONLY_ACTIVE_PATHS,
    };
    use windows::Win32::Foundation::WIN32_ERROR;

    fn wide(raw: &[u16]) -> String {
        let end = raw.iter().position(|&c| c == 0).unwrap_or(raw.len());
        String::from_utf16_lossy(&raw[..end])
    }

    let mut map = std::collections::HashMap::new();
    let mut path_count = 0u32;
    let mut mode_count = 0u32;
    // SAFETY: 两个计数指针都是有效 u32。
    if unsafe {
        GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
    } != WIN32_ERROR(0)
    {
        return map;
    }
    // 这两个结构是纯 POD（无字符串/指针成员），用零初始化交给系统填。
    let mut paths: Vec<DISPLAYCONFIG_PATH_INFO> =
        (0..path_count).map(|_| unsafe { std::mem::zeroed() }).collect();
    let mut modes: Vec<DISPLAYCONFIG_MODE_INFO> =
        (0..mode_count).map(|_| unsafe { std::mem::zeroed() }).collect();
    // SAFETY: 数组长度来自上一句的计数，QueryDisplayConfig 只写这些槽位。
    if unsafe {
        QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut path_count,
            paths.as_mut_ptr(),
            &mut mode_count,
            modes.as_mut_ptr(),
            None,
        )
    } != WIN32_ERROR(0)
    {
        return map;
    }
    paths.truncate(path_count as usize);
    for path in &paths {
        // SAFETY: modeInfoIdx 与 sourceMode 同属一次 QueryDisplayConfig 填充的路径，
        // 活动路径上 source 模式一定有效。
        let idx = unsafe { path.sourceInfo.Anonymous.modeInfoIdx } as usize;
        if idx >= modes.len() {
            continue;
        }
        // SAFETY: idx 来自同一次 QueryDisplayConfig 的结果，活动路径一定是 source 模式。
        let source = unsafe { modes[idx].Anonymous.sourceMode };
        let mut target: DISPLAYCONFIG_TARGET_DEVICE_NAME = unsafe { std::mem::zeroed() };
        target.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
        target.header.size = std::mem::size_of::<DISPLAYCONFIG_TARGET_DEVICE_NAME>() as u32;
        target.header.adapterId = path.targetInfo.adapterId;
        target.header.id = path.targetInfo.id;
        // SAFETY: header 已按结构体大小与类型填好，adapterId/id 来自同一次查询。
        if unsafe { DisplayConfigGetDeviceInfo(&mut target.header) } != 0 {
            continue;
        }
        let friendly = wide(&target.monitorFriendlyDeviceName);
        // 内置屏（笔记本屏幕）通常没有 EDID 型号名，Windows 设置里叫「内部显示器」。
        // 内置屏的输出技术可能是 INTERNAL，也可能是嵌入式 eDP/LVDS，都算内置。
        let technology = path.targetInfo.outputTechnology;
        let internal = technology == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INTERNAL
            || technology == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_DISPLAYPORT_EMBEDDED
            || technology == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_UDI_EMBEDDED
            || technology == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_LVDS;
        map.insert(
            (
                source.position.x,
                source.position.y,
                source.width,
                source.height,
            ),
            (if friendly.is_empty() { None } else { Some(friendly) }, internal),
        );
    }
    map
}

/// 枚举显示器。前端「位置 → 多显示器支持」打开后用它渲染复选列表。
#[tauri::command]
async fn list_monitors(app: AppHandle) -> Result<Vec<MonitorInfo>, String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("主窗口不存在".to_string());
    };
    let primary_key = window
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| {
            let size = m.size();
            let pos = m.position();
            monitor_key(
                &m.name().cloned().unwrap_or_default(),
                size.width,
                size.height,
                pos.x,
                pos.y,
            )
        });
    let monitors = window
        .available_monitors()
        .map_err(|e| format!("枚举显示器失败: {e}"))?;
    #[cfg(windows)]
    let friendly = friendly_monitor_names();
    #[cfg(not(windows))]
    let friendly: std::collections::HashMap<MonitorRect, MonitorFriendly> =
        std::collections::HashMap::new();
    Ok(monitors
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let size = m.size();
            let pos = m.position();
            let name = m
                .name()
                .cloned()
                .unwrap_or_else(|| format!("显示器 {}", i + 1));
            let key = monitor_key(&name, size.width, size.height, pos.x, pos.y);
            let (friendly_name, internal) = friendly
                .get(&(pos.x, pos.y, size.width, size.height))
                .cloned()
                .unwrap_or((None, false));
            MonitorInfo {
                primary: primary_key.as_deref() == Some(key.as_str()),
                friendly_name,
                internal,
                key,
                name,
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
                scale_factor: m.scale_factor(),
            }
        })
        .collect())
}

/// 最小态隐藏模式：off / full / strip。
///
/// 只改 Rust 侧的轮询开关，不做窗口操作 —— 隐藏与唤起的表现都由前端渲染。
#[tauri::command]
fn set_minimal_hidden_mode(mode: String) {
    island_reveal::set_mode(&mode);
}

/// 最小态隐藏期间让**调用它的那块岛**对鼠标透明（点击穿透），避免透明块挡住桌面。
///
/// 每块岛各自判断隐藏/唤起，所以穿透也是逐窗口的 —— 不能一次改全部，
/// 否则一块藏起来会把另一块正显示着的岛也变成点不到。
#[tauri::command]
fn set_island_click_through(window: tauri::WebviewWindow, ignore: bool) {
    let _ = window.set_ignore_cursor_events(ignore);
}

/// 多显示器多选：按设置里的显示器 key 列表增删镜像岛窗口（index 0 = main）。
///
/// 由前端在设置变化时调用；幂等，重复调用只会补齐/收掉差额窗口。
#[tauri::command]
fn sync_island_windows(app: AppHandle, keys: Vec<String>) {
    // 同步命令在 Tauri 里跑在主线程上，而 WebviewWindowBuilder::build() 本身要派发到
    // 事件循环再等结果 —— 主线程上等它就是死锁（日志会停在 create_secondary）。
    // 放到独立线程里调用，build() 的派发流程才走得通。
    std::thread::spawn(move || island_windows::sync(&app, keys));
}

/// 当前窗口负责哪台显示器（来自 `sync_island_windows` 的映射）。
///
/// `main` → 第 0 台；`island-N` → 第 N 台；`None` = 没开多选 / 跟随窗口所在显示器。
#[tauri::command]
fn island_monitor_for_window(window: tauri::WebviewWindow) -> Option<String> {
    island_windows::monitor_for_window(window.label())
}

/// 查询 sidecar 运行状态 — 保留命令名但返回 disabled。
/// 前端可以调用来判断是否应该降级用旧 HTTP API（已不需要）。
#[tauri::command]
fn sidecar_status() -> serde_json::Value {
    serde_json::json!({
        "running": false,
        "reason": "rust-native",
        "note": "Python sidecar 已移除，SMTC 由 Rust 原生实现"
    })
}

// ── 系统通知 ────────────────────────────────────────────────

/// 读取通知（最新在前）。
///
/// 数据源：系统通知数据库 + HTTP 回环桥（如果启用）。
/// 数据库读取要复制约 3.2MB 到临时目录，属于较重的操作，前端轮询间隔不要低于 5s。
///
/// 失败一律返回 Err(String)，前端拿到错误显示空态、不刷屏（与日历 API 同策略）。
#[tauri::command]
async fn get_notifications(limit: Option<usize>) -> Result<Vec<notifications::NotificationItem>, String> {
    let limit = limit.unwrap_or(20);
    let mut db_items = tauri::async_runtime::spawn_blocking(move || notifications::list_notifications(limit))
        .await
        .map_err(|e| format!("spawn_blocking: {}", e))??;
    
    // 合并 HTTP 回环桥的通知
    let http_items = http_bridge::snapshot(limit);
    db_items.extend(http_items);
    
    // 按 created_at 降序排序，取前 limit 条
    db_items.sort_by_key(|item| std::cmp::Reverse(item.created_at));
    db_items.truncate(limit);
    
    Ok(db_items)
}

/// 通知库是否变化 —— 只 stat 文件，几乎免费（微秒级）。
///
/// 前端用两级轮询压延迟：高频调本命令（约 1.5s 一次），只有 `changed` 为真时
/// 才调 `get_notifications` 做完整读取（复制约 3.3MB + sqlite 查询）。
/// 这样"新消息出现"的延迟 ≈ 高频间隔，而不是完整读取的间隔。
///
/// 变化时顺带 emit `notifications://changed` 事件，供**通知弹窗**订阅
/// （尚未接 UI，见 Temp/plans/notifications-plan.md 的"新通知提醒"）。
#[derive(serde::Serialize)]
struct FingerprintResult {
    changed: bool,
}

static LAST_FINGERPRINT: std::sync::Mutex<Option<(u64, u64, u64)>> = std::sync::Mutex::new(None);

#[tauri::command]
async fn check_notifications(app: tauri::AppHandle) -> Result<FingerprintResult, String> {
    let fp = tauri::async_runtime::spawn_blocking(notifications::change_fingerprint)
        .await
        .map_err(|e| format!("spawn_blocking: {}", e))?;

    let changed = {
        let mut last = LAST_FINGERPRINT
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let changed = last.map(|prev| prev != fp).unwrap_or(true);
        *last = Some(fp);
        changed
    };

    if changed {
        // 事件名带命名空间，避免和其它插件事件撞名。当前没有订阅者也不报错。
        let _ = app.emit("notifications://changed", ());
    }

    Ok(FingerprintResult { changed })
}

// ── 发送系统通知 ────────────────────────────────────────────

/// 发一条系统通知。
///
/// 走 tauri-plugin-notification（内部是 notify-rust）。desktop 端只支持
/// title/body/icon/sound，`schedule`/`group`/action 一律被忽略。
///
/// 注意两点（实测插件源码，见 Temp/plans/notifications-plan.md §3.5）：
/// ① `request_permission()` 在 desktop 上直接返回 Granted、不弹系统提示，所以
///    调用方不需要做权限引导 UI；
/// ② 插件只在 exe 所在目录**不以 `\target\debug` / `\target\release` 结尾**时才设置
///    AUMID，也就是 `npm run tauri dev` 跑起来时通知归属的应用身份可能不准 ——
///    不影响能否弹出，安装版正常。
#[tauri::command]
async fn send_notification(
    app: tauri::AppHandle,
    title: String,
    body: Option<String>,
) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;

    let mut builder = app.notification().builder().title(title);
    if let Some(b) = body {
        if !b.is_empty() {
            builder = builder.body(b);
        }
    }
    builder.show().map_err(|e| format!("发送通知失败: {}", e))
}

// ── HTTP 回环桥 ─────────────────────────────────────────────

/// 启动或关闭 HTTP 回环桥。前端 hydrate 后调用（不自动启动）。
#[tauri::command]
async fn set_http_bridge(
    app: tauri::AppHandle,
    enabled: bool,
    port: Option<u16>,
) -> Result<http_bridge::BridgeStatus, String> {
    http_bridge::set_http_bridge(app, enabled, port).await
}

/// 查询 HTTP 回环桥状态。
#[tauri::command]
async fn bridge_status() -> Result<http_bridge::BridgeStatus, String> {
    Ok(http_bridge::status())
}

/// 重新生成 HTTP 回环桥 token（不重启监听，内存里的桥接通知保留）。
#[tauri::command]
async fn regenerate_bridge_token() -> Result<http_bridge::BridgeStatus, String> {
    http_bridge::regenerate_token()
}

// ── 设置页「开发者」：应用日志 ──────────────────────────────

/// 开发者页的头部信息（日志位置 / 是否落盘 / 进程完整性）。
#[derive(serde::Serialize)]
struct AppLogInfo {
    path: Option<String>,
    persist: bool,
    /// 运行时日志总开关：关掉后连内存环都不进
    enabled: bool,
    /// `"append"` 或 `"overwrite"`（下一次启动生效）
    mode: String,
    integrity: Option<String>,
    hint: String,
}

#[tauri::command]
fn app_log_info() -> AppLogInfo {
    AppLogInfo {
        path: boot_log::log_path().map(|p| p.display().to_string()),
        persist: boot_log::persist(),
        enabled: boot_log::enabled(),
        mode: boot_log::mode().to_string(),
        integrity: boot_log::integrity_rid().map(|rid| format!("{} (0x{rid:X})", boot_log::integrity_name(rid))),
        hint: boot_log::log_hint(),
    }
}

/// 读最近 N 行日志（默认 200，最多 600）。
#[tauri::command]
fn app_log_tail(max_lines: Option<usize>) -> Vec<String> {
    boot_log::tail(max_lines.unwrap_or(200).min(600))
}

/// 开关「写入本地文件」。
#[tauri::command]
fn app_log_set_persist(enabled: bool) {
    boot_log::set_persist(enabled);
}

/// 运行时日志总开关。关掉后不再记录任何一行（内存里也不留）。
#[tauri::command]
fn app_log_set_enabled(enabled: bool) {
    boot_log::set_enabled(enabled);
}

/// 从设置页往日志里写一行（自检汇总之类，不发系统通知）。
#[tauri::command]
fn app_log_note(text: String) {
    boot_log::info("dev", &text);
}

/// 前端把错误写进同一份日志（类别取功能名前缀，例如 `clipboard`）。
///
/// 为什么要这条命令：岛屿页里绝大多数交互是 `invoke`，失败时只有 DevTools 看得到。
/// 用户不开 DevTools 就只能看到「点了没反应」，也没法把原因抄给我。
///
/// 类别只取 `:` 之前的那段：开发者页按类别分组，若把
/// `clipboard:clipboard_list` 整串当类别，分组列表会被几十个命令名撑满。
#[tauri::command]
fn app_log_frontend(level: String, scope: String, message: String) {
    let category = scope.split(':').next().unwrap_or("web");
    let body = format!("[{scope}] {message}");
    match level.as_str() {
        "error" => boot_log::error(category, &body),
        "warn" => boot_log::warn(category, &body),
        "debug" => boot_log::debug(category, &body),
        _ => boot_log::info(category, &body),
    }
}

/// 内存/CPU 采样的当前配置，供开发者页回显。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MemWatchInfo {
    enabled: bool,
    /// 采样文件绝对路径（可能因为权限回退到 %TEMP%\Tauriisland-logs）
    path: String,
    to_file: bool,
    mode: String,
    interval_ms: u64,
}

#[tauri::command]
fn memwatch_info() -> MemWatchInfo {
    MemWatchInfo {
        enabled: memwatch::enabled(),
        path: memwatch::file_path().display().to_string(),
        to_file: memwatch::to_file(),
        mode: memwatch::mode().to_string(),
        interval_ms: memwatch::interval_ms(),
    }
}

/// 应用一次采样配置。幂等：值没变时开关状态不变、不会重开文件。
#[tauri::command]
fn memwatch_apply(enabled: bool, to_file: bool, mode: String, interval_ms: u64) {
    memwatch::apply(enabled, to_file, &mode, interval_ms);
}

/// 在资源管理器里定位 memory.log（开发者页的文件夹按钮）。
#[tauri::command]
fn memwatch_reveal() -> Result<(), String> {
    boot_log::reveal(&memwatch::file_path())
}

/// 用系统默认浏览器打开一个链接（关于页的仓库 / 反馈入口，以及 AMLL 歌词出处）。
///
/// 不是通用「打开任意网址」的能力，白名单按**形状**收紧：
/// · 本项目两个固定地址；
/// · AMLL TTML DB 的 raw-lyrics 歌词文件（仓库固定路径，文件名只含字母数字与 `-_`）；
/// · GitHub 单段用户名主页（歌词作者链接）。
/// 带额外路径段、查询串或别的协议一律拒绝，避免以后一个前端 bug 就能把用户带去任意页面。
fn is_open_url_allowed(url: &str) -> bool {
    const EXACT: [&str; 2] = [
        "https://github.com/shanyue16/Tauriisland",
        "https://github.com/shanyue16/Tauriisland/issues",
    ];
    if EXACT.contains(&url) {
        return true;
    }
    if let Some(file) =
        url.strip_prefix("https://github.com/amll-dev/amll-ttml-db/blob/main/raw-lyrics/")
    {
        return !file.is_empty()
            && file.ends_with(".ttml")
            && file
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.');
    }
    if let Some(login) = url.strip_prefix("https://github.com/") {
        return !login.is_empty()
            && login.len() <= 39
            && login.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    }
    false
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !is_open_url_allowed(&url) {
        return Err(format!("不允许打开的地址：{url}"));
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // rundll32 url.dll,FileProtocolHandler 比 `cmd /c start` 少一个黑框
        std::process::Command::new("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(&url)
            .creation_flags(0x0800_0000)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("打开链接失败：{e}"))
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        Err("仅支持 Windows".to_string())
    }
}

#[cfg(test)]
mod open_url_whitelist_tests {
    use super::is_open_url_allowed;

    #[test]
    fn allows_project_links() {
        assert!(is_open_url_allowed(
            "https://github.com/shanyue16/Tauriisland"
        ));
        assert!(is_open_url_allowed(
            "https://github.com/shanyue16/Tauriisland/issues"
        ));
    }

    #[test]
    fn allows_amll_lyric_file_and_author_page() {
        assert!(is_open_url_allowed(
            "https://github.com/amll-dev/amll-ttml-db/blob/main/raw-lyrics/1689087424000-39523898-47876155.ttml"
        ));
        assert!(is_open_url_allowed("https://github.com/Steve-xmh"));
    }

    #[test]
    fn rejects_other_shapes() {
        // 别的仓库/路径段
        assert!(!is_open_url_allowed("https://github.com/evil/repo"));
        // 文件链接不许带查询串或其它路径
        assert!(!is_open_url_allowed(
            "https://github.com/amll-dev/amll-ttml-db/blob/main/raw-lyrics/a.ttml?x=1"
        ));
        assert!(!is_open_url_allowed(
            "https://github.com/amll-dev/amll-ttml-db/blob/main/raw-lyrics/../secret"
        ));
        // 非 http(s) 协议、别的站点
        assert!(!is_open_url_allowed("javascript:alert(1)"));
        assert!(!is_open_url_allowed("https://example.com/x"));
        assert!(!is_open_url_allowed(""));
    }
}

#[tauri::command]
fn app_log_clear() -> Result<(), String> {
    boot_log::clear().map_err(|e| e.to_string())
}

/// 导出当前日志到 Downloads，返回落盘路径。
#[tauri::command]
fn app_log_export(stamp: Option<String>) -> Result<String, String> {
    boot_log::export(stamp.as_deref()).map(|p| p.display().to_string())
}

/// 在资源管理器里选中日志文件。
#[tauri::command]
fn app_log_reveal() -> Result<(), String> {
    let path = boot_log::log_path().ok_or_else(|| "日志文件不可用".to_string())?;
    boot_log::reveal(&path)
}

/// 切换日志写入方式（`"append"` / `"overwrite"`）。
///
/// 立刻写进标记文件，但**下一次启动**才真正生效 —— 本次运行的文件句柄已打开，
/// 覆盖它等于把用户正在看的日志凭空截断。
#[tauri::command]
fn app_log_set_mode(mode: String) -> Result<(), String> {
    boot_log::set_mode(&mode)
}

/// 开发者页「运行状态」快照：一次调用把各处状态凑齐。
///
/// 为什么合成一个命令：这些状态分别来自桥、聊天线程、通知库、SMTC，单页要发
/// 6~7 次 invoke，既有先后也可能一两个失败把整页拖成半死不活。合成一个之后，
/// 页面只处理「拿到 / 没拿到」两种结果。
#[derive(serde::Serialize)]
struct DevNotifications {
    /// `wpndatabase.db-wal` 的字节数（新通知追加进 WAL，长度变化即代表有更新）
    wal_len: u64,
    /// `-wal` 的修改时间（Unix 秒，0 = 读不到）
    wal_mtime: u64,
    /// 主库的修改时间（Unix 秒，0 = 读不到）
    db_mtime: u64,
}

#[derive(serde::Serialize)]
struct DevSnapshot {
    version: String,
    pid: u32,
    integrity: Option<String>,
    log_path: Option<String>,
    log_mode: String,
    persist: bool,
    log_enabled: bool,
    bridge: http_bridge::BridgeStatus,
    sidecar: serde_json::Value,
    chat: Vec<chat::SourceStatus>,
    notifications: DevNotifications,
}

#[tauri::command]
fn dev_snapshot() -> DevSnapshot {
    let (wal_len, wal_mtime, db_mtime) = notifications::change_fingerprint();
    DevSnapshot {
        version: env!("CARGO_PKG_VERSION").to_string(),
        pid: std::process::id(),
        integrity: boot_log::integrity_rid()
            .map(|rid| format!("{} (0x{rid:X})", boot_log::integrity_name(rid))),
        log_path: boot_log::log_path().map(|p| p.display().to_string()),
        log_mode: boot_log::mode().to_string(),
        persist: boot_log::persist(),
        log_enabled: boot_log::enabled(),
        bridge: http_bridge::status(),
        sidecar: sidecar_status(),
        chat: chat::statuses(),
        notifications: DevNotifications {
            wal_len,
            wal_mtime,
            db_mtime,
        },
    }
}

// ── 聊天来源开关（微信 / 飞书） ──────────────────────────────

/// 打开/关闭某个聊天来源的抓取。
///
/// `kind` 只认 `"wechat"` / `"feishu"`。前端设置加载完就推一次默认值，之后每次
/// 改开关再推 —— 和 `set_http_bridge` 一样是「前端是设置的真源」。
/// 监听线程常驻、每秒自己看开关，所以改完立即生效，不需要重启线程。
#[tauri::command]
fn set_chat_watch(kind: String, enabled: bool) {
    chat::set_enabled(&kind, enabled);
}

/// 当前各来源的读取状态（`ok` / `needs_priming` + 行数）。
///
/// 设置页首屏要显示「运行中，读到 N 个会话」或「未就绪：请打开一次微信」，
/// 但 `chat://status` 事件只在状态变化时来，页面重新打开时那次事件早过去了 ——
/// 所以给一个一次性查询。
#[tauri::command]
fn chat_status() -> Vec<chat::SourceStatus> {
    chat::statuses()
}

// ── 全屏隐藏 ────────────────────────────────────────────────

/// 同步「全屏时隐藏」开关（前端设置变化时调用；应用启动时也会推一次）。
///
/// 关掉开关会立即把岛恢复出来 —— 用户在全屏里改设置的路径不存在，
/// 但"关了开关却要等下一次全屏切换才回来"是不可接受的。
#[tauri::command]
fn set_fullscreen_hide(app: tauri::AppHandle, enabled: bool) {
    boot_log::info("fullscreen", &format!("set_enabled enabled={enabled}"));
    fullscreen::set_enabled(&app, enabled);
}

/// 岛之间的小型状态广播（日程增删改、通知清空等）。
///
/// 每个岛窗口都是独立的 webview + 独立的 store 实例，改一处别的窗口不会自动刷新。
/// 前端调这个命令，由 Rust 统一 `emit` 给所有窗口，收到的一方按 topic 重新加载。
#[tauri::command]
fn broadcast_islands_sync(app: tauri::AppHandle, topic: String, payload: String) {
    let _ = app.emit(
        "islands://sync",
        serde_json::json!({ "topic": topic, "payload": payload }),
    );
}

/// 前端「出场动画」跑完后的确认 —— 真正把窗口收起来的是这一步。
///
/// 为什么不直接在检测线程里 hide：hide() 一步到位，窗口一消失就没有东西可以动效了。
/// 所以改成「Rust 只发事件 → 前端播完动画回来确认 → Rust 才 hide」，
/// 并配了一条截止兜底（fullscreen.rs 的 HIDE_DEADLINE_MS）。
///
/// 多显示器下必须带 label：每块岛各自收、各自确认，不能一次收全部。
#[tauri::command]
fn commit_fullscreen_hide(app: tauri::AppHandle, label: String) {
    fullscreen::commit_hide(&app, &label);
}

// ── 全局快捷键 ──────────────────────────────────────────────

/// 注册/改键全局快捷键（前端启动时推默认值，改键时推新值）。
///
/// 失败不会让命令返回 Err —— 而是 emit `hotkey://error`，由设置页显示
/// （键被其他程序占用这类问题用户必须看见，但不值得让前端 invoke 抛异常）。
#[tauri::command]
fn set_hotkeys(app: tauri::AppHandle, quit: String, toggle: String) {
    hotkeys::register(&app, &quit, &toggle);
}

// ── 入口 ────────────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    boot_log::info("boot", "run() entered");
    // `--settings`：直接从命令行打开设置窗口（桌面快捷方式、排查时不必先展开岛）。
    // 已有实例在跑时，第二个进程把「打开设置」的意图通过命名事件转交给它，自己照常退出。
    let open_settings_on_start = std::env::args().skip(1).any(|a| a == "--settings");

    // 单实例判定必须在任何窗口/托盘/线程创建之前 —— 第二个实例直接在这里退出，
    // 只负责把已有的那个叫醒（见 single_instance 模块注释）。
    single_instance::ensure_single_instance(open_settings_on_start);
    boot_log::info("single", "single-instance ok");

    // 环境自检：用户侧「非提权双击 → 没有任何窗口、也没有日志」那次，
    // 连 %LOCALAPPDATA% 都写不进去；这里把每个目录的真实写入结果记下来，
    // 让下一次复现能直接指出是哪一步 EACCES。
    boot_log::self_check("com.tauriisland.app");

    // 低完整性 = 被受限沙箱启动（DSH/预览器/部分安全软件），它写不了自己的 AppData，
    // WebView2 也必然建不起来（表现为 0x800700AA「请求的资源在使用中」这种误导性错误）。
    // 与其让用户看一个看不懂的 panic，不如直接告诉他怎么正确地启动。
    if let Some(rid) = boot_log::integrity_rid() {
        if rid < 0x2000 {
            let exe = std::env::current_exe()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| "（未知路径）".into());
            boot_log::error(
                "boot",
                &format!("abort: 低完整性进程（0x{rid:X}），AppData 不可写，跳过 WebView2 创建"),
            );
            boot_log::fail_dialog(&format!(
                "Tauriisland 无法在这个环境里启动。\n\n\
                 当前进程完整性 = Low（0x{rid:X}，S-1-16-4096）：它是被受限沙箱启动的，\
                 无法写入 %LOCALAPPDATA%，WebView2 也就建不起来。\n\n\
                 请打开「文件资源管理器」，定位到：\n{exe}\n然后直接双击它。\n\
                 不要从聊天窗口、预览器或其它受限容器里点开。"
            ));
            std::process::exit(2);
        }
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            get_music,
            control_music,
            seek_music,
            list_monitors,
            set_minimal_hidden_mode,
            set_island_click_through,
            sync_island_windows,
            island_monitor_for_window,
            sidecar_status,
            get_notifications,
            check_notifications,
            send_notification,
            set_fullscreen_hide,
            commit_fullscreen_hide,
            broadcast_islands_sync,
            set_hotkeys,
            set_http_bridge,
            bridge_status,
            regenerate_bridge_token,
            app_log_info,
            app_log_tail,
            app_log_set_persist,
            app_log_set_enabled,
            app_log_note,
            app_log_frontend,
            app_log_clear,
            app_log_export,
            app_log_reveal,
            app_log_set_mode,
            memwatch_info,
            memwatch_apply,
            memwatch_reveal,
            open_url,
            dev_snapshot,
            set_chat_watch,
            chat_status,
            chat::chat_probe,
            caldav::caldav_request,
            caldav::dpapi_protect,
            caldav::dpapi_unprotect,
            clipboard::clipboard_configure,
            clipboard::clipboard_list,
            clipboard::clipboard_delete,
            clipboard::clipboard_clear,
            clipboard::clipboard_stats,
            clipboard::clipboard_image_data,
        clipboard::clipboard_copy,
        clipboard::clipboard_paste,
        clipboard::clipboard_set_tags,
        clipboard::clipboard_tags,
        clipboard::clipboard_tag_create,
        clipboard::clipboard_tag_rename,
        clipboard::clipboard_tag_delete,
        clipboard::clipboard_open_folder,
        clipboard::clipboard_type_text,
        clipboard::clipboard_set_pinned,
        clipboard::clipboard_export_tiez,
        clipboard::clipboard_preview,
        clipboard::clipboard_preview_last,
        clipboard::clipboard_preview_hide,
        clipboard::clipboard_preview_resize,
        clipboard::clipboard_popup_toast,
        clipboard::clipboard_create_entry,
        clipboard::clipboard_update_entry,
        clipboard::clipboard_import_tiez,
        open_settings_window,
        take_settings_tab,
        ])
        .setup(move |app| {
            boot_log::info("boot", "setup() entered");
            // 初始隐藏 → 防止窗口在 (0,0) 闪一下
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(Some(monitor)) = window.current_monitor() {
                    let scale = monitor.scale_factor();
                    let screen_w_logical = monitor.size().width as f64 / scale;

                    let win_w = 220.0_f64;
                    let win_h = 48.0_f64;
                    let x = (screen_w_logical - win_w) / 2.0;

                    let _ = window.set_size(LogicalSize::new(win_w, win_h));
                    let _ = window.set_position(LogicalPosition::new(x, 8.0));
                }
                let _ = window.show();
            }

            // 单实例：监听「用户又点了一次应用」的信号，把窗口拉出来置前。
            single_instance::spawn_activation_listener(app.handle().clone());

            // 剪贴板历史：先建库（失败不影响启动，设置页会显示不可用），再起轮询线程。
            if let Err(e) = clipboard::init(app.handle()) {
                boot_log::warn("clipboard", &format!("剪贴板存储初始化失败（功能禁用）: {e}"));
            } else {
                clipboard::spawn_listener(app.handle().clone());
                // Win+V 双向开关的低级键盘钩子。装不上只记日志（退回系统 Win+V 行为），
                // 所以放在采集线程之后、失败也不影响采集。
                clipboard::spawn_win_v_hook(app.handle().clone());
            }

            // 「打开设置」通道：第二个实例带 --settings 启动时由这里建窗口；
            // 首实例自己带 --settings 启动也在这里直接开。
            single_instance::spawn_settings_listener(app.handle().clone());
            if open_settings_on_start {
                if let Err(e) = create_settings_window(app.handle()) {
                    boot_log::error("window", &format!("启动参数 --settings 打开设置窗口失败: {e}"));
                }
            }

            // 系统托盘：**失败绝不能带走整个应用**。
            // 历史故障（症状"窗口闪一下就消失"）：窗口已经在上面 show() 出来了，随后
            // `setup_tray(app)?` 的 `?` 把 Err 冒泡出 setup → run() 返回 Err →
            // `.expect("error while building tauri application")` panic → 进程退出。
            // 托盘图标只是个附属功能，它失败时打印一行警告继续跑。
            if let Err(e) = setup_tray(app.handle()) {
                boot_log::warn("tray", &format!("托盘初始化失败（应用继续运行）: {e}"));
            }

            // 全屏隐藏：常驻检测线程。放在这里而不是 lazy 启动，是因为它必须从
            // 第一秒就在看 —— 用户开游戏时不会先来点一下岛。
            fullscreen::spawn_watcher(app.handle().clone());

            // 最小态隐藏：贴近屏幕顶边唤起。和全屏检测一样常驻，从第一秒就在看 ——
            // 用户重新开始用电脑时不会先来点一下岛。
            island_reveal::spawn_watcher(app.handle().clone());

            // 全局快捷键：消息循环线程常驻。初始注册由前端启动时 invoke set_hotkeys
            // 推默认值（与 set_fullscreen_hide 同一模式）——键位保存在前端 store 里。
            hotkeys::spawn_listener(app.handle().clone());

            // 聊天来源（微信 / 飞书）：两条常驻线程，1 s 一轮，线程自己看开关。
            // 默认值与前端 DEFAULT_SETTINGS 一致；设置加载完由 set_chat_watch 纠正。
            chat::spawn_all(app.handle().clone());

            Ok(())
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| {
            boot_log::error("boot", &format!("build() failed: {e}"));
            boot_log::fail_dialog(&format!(
                "Tauriisland 初始化失败：\n\n{e}\n\n日志：{}",
                boot_log::log_hint()
            ));
            panic!("error while building tauri application: {e}");
        });

    app.run(|app, event| match event {
        // "所有窗口都关闭 → 退出"是 Tauri 的默认行为，但对托盘常驻的桌面小组件是错的：
        // 岛一旦被系统/桌面合成器收走（事件日志实测：同刻 dwm.exe 在 dwmcore.dll 里
        // APPCRASH，而本应用既无崩溃记录也无 WebView2 转储），进程会**静默**结束，
        // 用户只能重启 —— 表现正是"窗口闪一下就消失"。
        // 这里只拦"没有窗口了"这种自动退出；托盘「退出」走 app.exit(code)（code=Some），
        // 以及 QUITTING 标记，都照常退出。
        tauri::RunEvent::ExitRequested { api, code, .. } => {
            if code.is_none() && !QUITTING.load(Ordering::SeqCst) {
                api.prevent_exit();
            }
        }
        // 窗口被系统销毁（合成器重启、被外部关闭）→ 自动重建，别让用户以为应用没了。
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } if label == "main" && !QUITTING.load(Ordering::SeqCst) => {
            boot_log::warn("window", "main 窗口被销毁 → 自动重建");
            show_or_create_island(app);
        }
        // 真正退出前：没开「持久化存储」就把剪贴板历史清掉。
        tauri::RunEvent::Exit => {
            clipboard::clear_on_exit_if_needed();
        }
        _ => {}
    });
}

/// 用户主动退出（托盘「退出」/ 快捷键退出）时置位：此后不再拦 ExitRequested、也不重建窗口。
static QUITTING: AtomicBool = AtomicBool::new(false);

/// 主动退出入口：托盘「退出」与快捷键退出共用同一条路径。
/// 先置位再退出：否则 ExitRequested 会拦下这次退出，窗口重建也会被触发。
pub(crate) fn request_quit(app: &AppHandle) {
    QUITTING.store(true, Ordering::SeqCst);
    app.exit(0);
}

fn setup_tray(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    // 「设置」：与 `open_settings_window` 命令、`--settings` 启动参数走同一个工厂函数，
    // 三个入口建出来的窗口完全一致（用户 m02409-3）。
    let settings_item = MenuItem::with_id(app, "settings", "设置…", true, None::<&str>)?;
    // 显示/隐藏合并成一项（用户 m02409-3）：直接复用快捷键那套 toggle ——
    // 手动隐藏过就显示、否则隐藏，状态机只有一套（涉及 MANUAL_HIDDEN 标记）。
    let toggle_item = MenuItem::with_id(app, "toggle", "显示 / 隐藏灵动岛", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&settings_item, &toggle_item, &quit_item])?;

    let mut tray = TrayIconBuilder::with_id("main-tray")
        .tooltip("Tauriisland · 灵动岛")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "settings" => {
                if let Err(e) = create_settings_window(app) {
                    boot_log::error("window", &format!("托盘「设置」打开设置窗口失败: {e}"));
                }
            }
            "toggle" => hotkeys::toggle_island(app),
            "quit" => request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_or_create_island(tray.app_handle());
            }
        });

    // 图标可能是 None（配置里没有可用 png 时）。原来这里 `.unwrap()` 会直接 panic，
    // 而它发生在窗口 show() 之后 —— 又是一次"闪一下就消失"。没有图标就不设图标。
    if let Some(icon) = app.default_window_icon().cloned() {
        tray = tray.icon(icon);
    }

    tray.build(app)?;

    Ok(())
}

/// 显示岛；**窗口已经不存在时按 tauri.conf.json 的配置把它重建出来**。
///
/// 为什么需要重建：窗口一旦被系统销毁（合成器重启、被外部关闭等），
/// `get_webview_window("main")` 就再也拿不到它，托盘「显示灵动岛」会变成一个
/// 点了没反应的空操作 —— 用户只能重启应用。配合 `run()` 里的 `prevent_exit`，
/// 岛被收走之后仍然可以从托盘找回。
fn show_or_create_island(app: &AppHandle) {
    // 全屏隐藏（含动画刚跑到一半）期间不响应：此时前端已把窗口滑到屏幕上方，
    // show() 出来是一片看不见的区域，用户会以为托盘菜单坏了。
    // 全屏结束或关掉开关时本模块自己会 restore，不需要这里插手。
    if fullscreen::is_hiding() {
        return;
    }
    // 快捷键手动隐藏期间的「显示」不需要在这里拦：toggle_island 走的是
    // is_manual_hidden() 分支；托盘「显示」则视为用户意志，清除手动隐藏标记后照常显示。
    hotkeys::clear_manual_hidden();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
        island_windows::show_secondaries(app);
        return;
    }

    // 必须与 tauri.conf.json 的 app.windows[0] 逐项一致：decorations / transparent /
    // alwaysOnTop / skipTaskbar / shadow / min / max，少一项重建出来的岛就会变样
    // （例如带系统边框、或无法置顶、或尺寸不受钳制）。
    let (x, y) = island_initial_pos(app);
    match WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Tauriisland")
        .inner_size(220.0, 48.0)
        .position(x, y)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .visible(false)
        .min_inner_size(100.0, 20.0)
        .max_inner_size(600.0, 320.0)
        .build()
    {
        Ok(window) => {
            let _ = window.show();
            let _ = window.set_focus();
            island_windows::show_secondaries(app);
        }
        Err(e) => boot_log::error("window", &format!("重建 main 窗口失败: {e}")),
    }
}

/// 岛的首屏摆放：水平居中、y = 8（与 setup 分支里的初始摆放同一套算法）。
fn island_initial_pos(app: &AppHandle) -> (f64, f64) {
    let monitor = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());

    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let screen_w_logical = monitor.size().width as f64 / scale;
        return ((screen_w_logical - 220.0) / 2.0, 8.0);
    }
    (100.0, 8.0)
}

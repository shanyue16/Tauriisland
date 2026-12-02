//! 全屏隐藏 — 检测系统「当前不应被打扰」状态，全屏时把岛收起来。
//!
//! ## 判据（2026-12-02 起按显示器）
//!
//! ```text
//! hide = 岛所在显示器上有一个"真全屏"窗口 && 它就是前台 && 连续 2 次
//! ```
//!
//! 每块岛只关心**自己所在那块屏**：第二屏全屏时第一屏的岛照常显示。
//!
//! QUNS（`SHQueryUserNotificationState`）不再参与判定，只写进日志：它是**全局**
//! 启发式，会把别的显示器上的置顶窗口也算成"全屏"，一旦让它参与，就会把不相干
//! 屏幕上的岛一起按住（2026-12-02 实测：Edge 退出全屏后岛仍不回来）。
//!
//! ## 窗口扫描的来历（幽灵全屏）
//!
//! QUNS 是**全局启发式**，它会把「任何盖住整块显示器的置顶窗口」当成全屏程序。用户装了
//! 一个 DLL 注入的窗口动画模组，关窗时会创建一个尺寸等于被关闭窗口 bounds 的
//! `WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_TOPMOST` ghost 窗口：关掉**最大化**的
//! 资源管理器时 ghost ≈ 整块屏幕 → QUNS 翻成 2/3/4 → 岛被误藏（关记事本不触发，
//! 因为它的 ghost 只有一小块）。2026-11-27 实测确认，与第二显示器是否全屏无关。
//!
//! 扫描的三道过滤正好把这类 ghost 排掉：ex-style（tool / transparent / noactivate /
//! layered 任一即跳过）、cloaked、以及必须在**岛所在那块**显示器上。
//!
//! ## 隐藏为什么要"两拍"
//!
//! `hide()` 是一步到位的，窗口一消失就没有任何东西可以动效了。所以本模块**不**在
//! 判定到全屏时立刻 hide，而是：
//!   ① 发 `fullscreen://changed(true)` 让前端把「淡出 + 向上滑出」跑完；
//!   ② 前端回来调 `commit_fullscreen_hide` 才真正 `hide()`。
//! 恢复方向不需要握手（`show()` 之后前端再把窗口滑回来即可），但**如果前端根本没在跑**
//! （未装监听 / webview 卡死 / 事件没送到），岛就会一直浮在全屏应用上面 ——
//! 所以这里还压了一条 `HIDE_DEADLINE_MS` 的截止兜底。
//!
//! 隐藏用 `Window::hide()` 而不是 `set_opacity(0)`：后者窗口仍占着 always-on-top 的
//! 命中区，会吃掉全屏应用的点击（用户表现为"游戏里点不动"）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

/// 轮询间隔。全屏切换是「用户按一下」的量级，500ms 足够跟手；
/// `SHQueryUserNotificationState` 只是读进程内状态、无 IPC，开销可忽略。
const POLL_MS: u64 = 500;

/// 等前端确认「出场动画已跑完」的上限。
///
/// 前端在动画结束 + 60ms 余量后回来确认，最长的一档（动画速度"慢"）约 440ms，
/// 这里给到 1200ms 留足余量；超时就直接 hide —— 宁可少一段动画，
/// 也不能让岛一直盖在全屏应用上。
const HIDE_DEADLINE_MS: u64 = 1200;

/// 功能总开关（由前端设置同步过来）。
///
/// 默认 **false**：前端 store hydrate 之前会先用默认值推一次，若这里默认 true，
/// 用户明明关着「全屏时隐藏」也会在启动/新建镜像岛的一瞬间被藏起来
/// （2026-12-02 多显示器实测：选中第二台显示器后两块岛一起消失）。
/// 等主岛把真实设置推过来再启用。
static ENABLED: AtomicBool = AtomicBool::new(false);

/// 当前**由本模块**藏起来的岛窗口 label。
///
/// 两个作用：① 避免重复 hide/show；② 区分「我们藏的还是用户用托盘/快捷键藏的」——
/// 后者不在这个集合里，退出全屏就不该把岛擅自弹回来。
///
/// 多显示器下每块岛各判各的：第二屏全屏只藏第二屏那块，第一屏的岛保持可见。
static HIDDEN: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// 已经通知前端"要藏了"、但还没真正 hide 的岛窗口及其时间点。
static PENDING: Mutex<Vec<(String, Instant)>> = Mutex::new(Vec::new());

/// 窗口扫描需要连续成立多少次才触发隐藏（500ms × 2 ≈ 1s）。
///
/// 证据很硬：确实有一个铺满岛所在显示器、无 tool/layered 样式、且当前在前台的
/// 普通窗口。1s 只用来滤掉"切窗口时恰好一帧"的抖动。
const SCAN_STREAK_TO_HIDE: u32 = 2;

/// 查询「系统现在是否处于不应打扰的全屏状态」。
///
/// 比对裸数值而不是 `QUNS_*` 常量符号：语义由 MS Learn 的
/// `QUERY_USER_NOTIFICATION_STATE` 定义，而常量在 windows crate 各版本里的
/// 导入路径偶有出入；数值本身是 ABI 稳定的。
///
/// 注意它**只对独占全屏有效**：浏览器 F11、普通视频全屏都不会让它变，所以它不能
/// 当总闸（2026-11-28 修的就是这个），只能作为窗口扫描之外的补充。
#[cfg(windows)]
fn quns_fullscreen() -> bool {
    use windows::Win32::UI::Shell::SHQueryUserNotificationState;
    // SAFETY: 无参数、只读的系统状态查询，任何线程可调，不会失败于非法入参。
    match unsafe { SHQueryUserNotificationState() } {
        Ok(state) => matches!(state.0, 2..=4),
        // 无 shell 的会话（服务、部分远程桌面）会返回 Err —— 视为"非全屏"，
        // 宁可不隐藏也不要卡住岛的显示。
        Err(_) => false,
    }
}

#[cfg(not(windows))]
fn quns_fullscreen() -> bool {
    false
}

/// 单个窗口是否"真全屏"。
///
/// 三道过滤把动画 ghost 与系统壳窗口挡在外面：
/// 1. 只看传入的那块显示器（`MonitorFromWindow`）；
/// 2. 排除不可见 / 最小化 / cloaked / tool / transparent / noactivate / layered，
///    以及 shell、桌面、菜单；
/// 3. 要求 `DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS)` **盖住** `rcMonitor`
///    （容差 2px）：用"盖住"而不是"相等"，是因为部分播放器/无边框全屏会超出
///    显示器一点点或内缩 1px，严格相等会漏判。
///
/// 这里**故意不排最大化窗口**。用户装了「最大化时自动隐藏任务栏」的模组：最大化之后
/// 任务栏收起、工作区扩到整块屏、窗口的 DWM 边框架同样铺满显示器 —— 视觉上就是全屏，
/// 岛也该跟着藏。而任务栏正常显示时，最大化窗口的边框只到工作区底部，差着一条任务栏
/// 的高度，几何检查自然判它"没盖住"。所以判别标准只需要一条：**是不是真的盖住了整块屏**，
/// 是不是 `IsZoomed` 无关。
#[cfg(windows)]
unsafe fn is_real_fullscreen(
    hwnd: windows::Win32::Foundation::HWND,
    monitor: isize,
    target: &windows::Win32::Foundation::RECT,
) -> bool {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, GWL_EXSTYLE,
    };

    // 1. 可见性 / 最小化（最大化**不**排除，见函数文档：按是否盖住整块屏判断）
    if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
        return false;
    }
    if unsafe { IsIconic(hwnd) }.as_bool() {
        return false;
    }

    // 2. 排除本进程自己的窗口（岛与设置窗口都挂在同一个 tauri 进程上）
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if pid == std::process::id() {
        return false;
    }

    // 3. 排除 tool / transparent / noactivate / layered —— 动画 ghost 全占四项
    let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    const EX_SKIP: u32 = 0x0000_0080 // WS_EX_TOOLWINDOW
        | 0x0000_0020 // WS_EX_TRANSPARENT
        | 0x0800_0000 // WS_EX_NOACTIVATE
        | 0x0008_0000; // WS_EX_LAYERED
    if ex & EX_SKIP != 0 {
        return false;
    }

    // 4. 排除桌面 / 任务栏 / 菜单这类系统壳窗口
    let mut buf = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    if len > 0 {
        let class = String::from_utf16_lossy(&buf[..len as usize]);
        if matches!(
            class.as_str(),
            "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "#32768"
        ) {
            return false;
        }
    }

    // 5. cloaked（挂起的 UWP、其它虚拟桌面上的窗口）一律当成不可见
    let mut cloaked = 0u32;
    let hr = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        )
    };
    if hr.is_ok() && cloaked != 0 {
        return false;
    }

    // 6. 必须在岛所在那块显示器上（第二屏全屏不该影响第一屏的岛）
    let win_monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    if win_monitor.0 as isize != monitor {
        return false;
    }

    // 7. 真全屏 = DWM 边框盖住显示器矩形（容差 2px）
    let mut rect = RECT::default();
    let hr = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut core::ffi::c_void,
            std::mem::size_of::<RECT>() as u32,
        )
    };
    if hr.is_err() && unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
        return false;
    }
    const TOL: i32 = 2;
    rect.left <= target.left + TOL
        && rect.top <= target.top + TOL
        && rect.right >= target.right - TOL
        && rect.bottom >= target.bottom - TOL
}

/// 前端设置同步入口。关掉开关时，若岛正被藏着（或正挂着隐藏请求）就立刻恢复。
pub fn set_enabled(app: &AppHandle, enabled: bool) {
    ENABLED.store(enabled, Ordering::SeqCst);
    if !enabled {
        restore_all(app);
    }
}

/// 某个 label 当前是否由本模块藏着（或正在挂起隐藏）。
fn is_hidden(label: &str) -> bool {
    HIDDEN.lock().unwrap().iter().any(|l| l == label)
}

fn mark_hidden(label: &str) -> bool {
    let mut hidden = HIDDEN.lock().unwrap();
    if hidden.iter().any(|l| l == label) {
        return false;
    }
    hidden.push(label.to_string());
    true
}

fn unmark_hidden(label: &str) -> bool {
    let mut hidden = HIDDEN.lock().unwrap();
    let before = hidden.len();
    hidden.retain(|l| l != label);
    hidden.len() != before
}

fn pending_set(label: &str) {
    let mut pending = PENDING.lock().unwrap();
    if !pending.iter().any(|(l, _)| l == label) {
        pending.push((label.to_string(), Instant::now()));
    }
}

fn pending_take(label: &str) -> bool {
    let mut pending = PENDING.lock().unwrap();
    let before = pending.len();
    pending.retain(|(l, _)| l != label);
    pending.len() != before
}

fn pending_contains(label: &str) -> bool {
    PENDING.lock().unwrap().iter().any(|(l, _)| l == label)
}

fn has_any_pending() -> bool {
    !PENDING.lock().unwrap().is_empty()
}

/// 真正把某一扇岛窗口收起来。幂等：已经藏着的 label 重复调用什么都不做。
fn hide_label(app: &AppHandle, label: &str) {
    if !mark_hidden(label) {
        return;
    }
    let _ = pending_take(label);
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.hide();
    }
    crate::boot_log::info("fullscreen", &format!("hide {label}"));
}

/// 把某一扇岛窗口恢复出来。
///
/// **必须重设 `always_on_top`**：窗口 hide 之后再 show，层叠顺序不保证还原，
/// 实测会出现"岛回来了但沉在其它窗口底下"（用户表现为"隐藏过一次就再也不置顶了"）。
fn show_label(app: &AppHandle, label: &str) {
    if crate::hotkeys::is_manual_hidden() {
        return;
    }
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.show();
        let _ = window.set_always_on_top(true);
    }
}

/// 判定到某块显示器全屏：只**挂起**隐藏请求并发事件，把真正的 hide 让给前端的出场动画。
fn request_hide(app: &AppHandle, label: &str) -> bool {
    // 已经藏着、或已经挂着请求时不再重复发事件：watcher 每 500ms 跑一轮，
    // 不挡的话前端会在这段窗口里收到几十次同一个 `hidden: true`。
    if is_hidden(label) || pending_contains(label) {
        return false;
    }
    pending_set(label);
    // 通知前端"全屏了" → ① 播出场动画 ② 通知提醒改为只进列表、不弹
    let _ = app.emit(
        "fullscreen://changed",
        serde_json::json!({ "label": label, "hidden": true }),
    );
    true
}

/// 前端出场动画结束后的确认，是窗口被收起的正常入口（另一条是截止兜底）。
pub fn commit_hide(app: &AppHandle, label: &str) {
    if pending_take(label) {
        hide_label(app, label);
    }
}

/// 恢复指定 label（含撤掉还没落地的隐藏请求）。返回值 = 这次是否真的动过窗口。
fn restore_label(app: &AppHandle, label: &str) -> bool {
    let had_pending = pending_take(label);
    let had_hidden = unmark_hidden(label);
    if !had_pending && !had_hidden {
        return false;
    }
    show_label(app, label);
    // 无论刚才是否真的藏过都要发：出场动画可能只跑到一半（窗口还没 hide），
    // 前端得据此把窗口滑回来、把透明度还原。同时也是"提醒恢复弹出"的信号。
    let _ = app.emit(
        "fullscreen://changed",
        serde_json::json!({ "label": label, "hidden": false }),
    );
    true
}

/// 把所有由本模块藏起来的岛恢复出来（开关关闭、退出全屏兜底时用）。
fn restore_all(app: &AppHandle) {
    let labels: Vec<String> = {
        let mut seen: Vec<String> = HIDDEN.lock().unwrap().clone();
        for (label, _) in PENDING.lock().unwrap().iter() {
            if !seen.iter().any(|l| l == label) {
                seen.push(label.clone());
            }
        }
        seen
    };
    for label in labels {
        let _ = restore_label(app, &label);
    }
    let _ = app.emit("fullscreen://changed", serde_json::json!({ "hidden": false }));
}

/// 全屏隐藏是否正处于「挂起中」或「已生效」（任意一块岛）。
///
/// 托盘「显示灵动岛」用它挡一下：此时窗口停在屏幕上方（前端把它滑出可视区了），
/// `show()` 出来也是一片看不见的区域，用户会以为托盘菜单坏了。
pub fn is_hiding() -> bool {
    !HIDDEN.lock().unwrap().is_empty() || has_any_pending()
}

/// 某个窗口句柄所在的显示器（裸 `HMONITOR` 地址）。
#[cfg(windows)]
fn window_monitor(hwnd: isize) -> Option<isize> {
    use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
    let hwnd = windows::Win32::Foundation::HWND(hwnd as *mut core::ffi::c_void);
    // SAFETY: 只读查询；hwnd 来自本进程仍存活的窗口。
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    if monitor.0.is_null() {
        None
    } else {
        Some(monitor.0 as isize)
    }
}

#[cfg(not(windows))]
fn window_monitor(_hwnd: isize) -> Option<isize> {
    None
}

/// 前台窗口所在的显示器，以及它是不是"真全屏"。
///
/// 多显示器下必须按**前台窗口自己的显示器**判定：第二屏全屏只影响第二屏那块岛，
/// 第一屏的岛照常显示（用户 2026-12-02 的明确要求）。
#[cfg(windows)]
fn foreground_fullscreen() -> (Option<isize>, bool) {
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    // SAFETY: 只读查询前台窗口；可能为空（切换桌面/锁屏）。
    let fg = unsafe { GetForegroundWindow() };
    if fg.0.is_null() {
        return (None, false);
    }
    // SAFETY: 只读查询。
    let monitor = unsafe { MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST) };
    if monitor.0.is_null() {
        return (None, false);
    }
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: info 的 cbSize 已按结构体大小填好。
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return (None, false);
    }
    // SAFETY: 逐项只读窗口属性；fg 是刚取到的前台窗口。
    let full = unsafe { is_real_fullscreen(fg, monitor.0 as isize, &info.rcMonitor) };
    (Some(monitor.0 as isize), full)
}

#[cfg(not(windows))]
fn foreground_fullscreen() -> (Option<isize>, bool) {
    (None, false)
}

/// 启动常驻全屏检测线程。
///
/// 不新增进程：一条 sleep 轮询线程，`run()` 返回即随进程一起结束，无需额外清理。
/// 窗口被销毁重建（合成器重启）时不重置标记 —— `get_webview_window` 拿不到窗口
/// 就什么都不做，等下一次状态翻转再恢复。
///
/// 每块岛各判各的显示器：隐藏/恢复都以窗口 label 为单位，互不牵连。
pub fn spawn_watcher(app: AppHandle) {
    std::thread::spawn(move || {
        let deadline = Duration::from_millis(HIDE_DEADLINE_MS);
        // label → 窗口扫描连击。线程私有，不需要锁。
        let mut streaks: HashMap<String, u32> = HashMap::new();
        loop {
            std::thread::sleep(Duration::from_millis(POLL_MS));

            // 截止兜底：前端没回来确认（没装监听 / webview 卡住 / 事件丢了）
            // 也要把岛藏掉，否则它会一直浮在全屏应用上面。
            let overdue: Vec<String> = {
                let mut pending = PENDING.lock().unwrap();
                let now = Instant::now();
                let mut out = Vec::new();
                pending.retain(|(label, at)| {
                    if now.duration_since(*at) >= deadline {
                        out.push(label.clone());
                        false
                    } else {
                        true
                    }
                });
                out
            };
            for label in overdue {
                hide_label(&app, &label);
            }

            if !ENABLED.load(Ordering::SeqCst) {
                // 开关关闭期间不做任何事；同时清空连击状态，避免关掉再打开时
                // 旧连击把紧邻的一次翻转吃掉。
                streaks.clear();
                continue;
            }

            let labels = crate::island_windows::island_labels(&app);
            streaks.retain(|label, _| labels.iter().any(|l| l == label));

            // 只看**前台窗口自己所在的显示器**：第二屏全屏只藏第二屏的岛。
            // QUNS 是全局启发式（还会把别的屏上的置顶窗口算进来），这里只记到日志里，
            // 不参与判定——否则一块屏全屏会把所有屏的岛一起按住。
            let (fg_monitor, fg_full) = foreground_fullscreen();
            let quns = quns_fullscreen();

            for label in labels {
                let win_monitor = app
                    .get_webview_window(&label)
                    .and_then(|w| w.hwnd().ok())
                    .and_then(|h| window_monitor(h.0 as isize));
                let same_monitor =
                    matches!((fg_monitor, win_monitor), (Some(a), Some(b)) if a == b);
                let scan_hit = same_monitor && fg_full;

                let streak = streaks.entry(label.clone()).or_insert(0);
                *streak = if scan_hit { streak.saturating_add(1) } else { 0 };
                let should_hide = *streak >= SCAN_STREAK_TO_HIDE;

                if should_hide {
                    if request_hide(&app, &label) {
                        crate::boot_log::info(
                            "fullscreen",
                            &format!("request hide {label} fg={fg_monitor:?} quns={quns}"),
                        );
                    }
                } else if restore_label(&app, &label) {
                    crate::boot_log::info(
                        "fullscreen",
                        &format!("restore {label} fg={fg_monitor:?} full={fg_full} quns={quns}"),
                    );
                }
            }
        }
    });
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// 采样 30 秒的全屏判定输入，落盘 `Temp/fullscreen-state.json`。
    ///
    /// 用法（在普通终端里跑，沙箱内 UIA/桌面查询会被掐）：
    /// ```text
    /// cargo test --manifest-path src-tauri\Cargo.toml --lib fullscreen::tests::probe_fullscreen_state -- --ignored --nocapture
    /// ```
    /// 跑起来后按 F11 让浏览器全屏、再退出，日志里应能看到
    /// `fg_full=true`（该显示器上真有全屏窗口）与 `quns=true` 的对照。
    #[test]
    #[ignore = "需要用户手动切换全屏，30 秒采样，落盘 Temp/fullscreen-state.json"]
    fn probe_fullscreen_state() {
        use std::io::Write;
        use windows::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetForegroundWindow};

        fn class_of(hwnd: windows::Win32::Foundation::HWND) -> String {
            let mut buf = [0u16; 128];
            let len = unsafe { GetClassNameW(hwnd, &mut buf) };
            String::from_utf16_lossy(&buf[..len.max(0) as usize])
        }

        // 逐帧打印**前台窗口**的几何细节：最大化/任务栏自动隐藏这一档到底卡在哪一条，
        // 看 `covers=` 与 `zoom=`、`mon=`、`ext=` 三者对照即可。
        fn geometry(hwnd: windows::Win32::Foundation::HWND) -> String {
            use windows::Win32::Foundation::RECT;
            use windows::Win32::Graphics::Dwm::{
                DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS,
            };
            use windows::Win32::Graphics::Gdi::{
                GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
            };
            use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsZoomed};

            let mut win = RECT::default();
            let _ = unsafe { GetWindowRect(hwnd, &mut win) };
            let mut ext = RECT::default();
            let hr = unsafe {
                DwmGetWindowAttribute(
                    hwnd,
                    DWMWA_EXTENDED_FRAME_BOUNDS,
                    &mut ext as *mut RECT as *mut core::ffi::c_void,
                    std::mem::size_of::<RECT>() as u32,
                )
            };
            let ext_ok = hr.is_ok();
            if !ext_ok {
                ext = win;
            }
            let mon_h = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
            let mut mi = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let _ = unsafe { GetMonitorInfoW(mon_h, &mut mi) };
            let m = mi.rcMonitor;
            const TOL: i32 = 2;
            let covers = ext.left <= m.left + TOL
                && ext.top <= m.top + TOL
                && ext.right >= m.right - TOL
                && ext.bottom >= m.bottom - TOL;
            format!(
                "zoom={} win=({},{},{},{}) ext_ok={ext_ok} ext=({},{},{},{}) mon=({},{},{},{}) covers={covers}",
                unsafe { IsZoomed(hwnd) }.as_bool(),
                win.left,
                win.top,
                win.right,
                win.bottom,
                ext.left,
                ext.top,
                ext.right,
                ext.bottom,
                m.left,
                m.top,
                m.right,
                m.bottom
            )
        }

        let mut rows = Vec::new();
        for i in 0..60 {
            let quns = quns_fullscreen();
            let (fg_monitor, fg_full) = foreground_fullscreen();
            let fg = unsafe { GetForegroundWindow() };
            rows.push(format!(
                "[{i:02}] quns={quns} fg_monitor={fg_monitor:?} fg_full={fg_full} fg_class={:?} | {} ",
                class_of(fg),
                geometry(fg)
            ));
            println!("{}", rows.last().unwrap());
            std::thread::sleep(Duration::from_millis(500));
        }

        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../Temp/fullscreen-state.json");
        let mut f = std::fs::File::create(path).expect("创建 Temp/fullscreen-state.json 失败");
        write!(f, "[\n  \"{}\"\n]\n", rows.join("\",\n  \"")).expect("写文件失败");
        println!("已写 {path}");
    }
}

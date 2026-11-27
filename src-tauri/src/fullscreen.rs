//! 全屏隐藏 — 检测系统「当前不应被打扰」状态，全屏时把岛收起来。
//!
//! 判据用 `SHQueryUserNotificationState()`：Windows 官方对「现在该不该弹通知」的
//! 权威回答，无参数、进程内查询。它一次覆盖三种真实场景：
//!   `QUNS_BUSY`(2)                    全屏演示 / 独占程序
//!   `QUNS_RUNNING_D3D_FULL_SCREEN`(3) D3D 全屏（游戏）
//!   `QUNS_PRESENTATION_MODE`(4)       演示模式（PPT 放映）
//!
//! 故意不用「自己算 `GetForegroundWindow` + 和显示器矩形比大小」作为**唯一**判据：
//! 多显示器拼屏、无边框窗口、任务栏在侧边等情况下会把普通窗口误判成全屏（反之亦然），
//! 而全屏隐藏的代价是**用户的岛不见了**，误判不可接受。
//!
//! ## 为什么后来又补了一层窗口扫描
//!
//! QUNS 是**全局启发式**，它会把「任何盖住整块显示器的置顶窗口」当成全屏程序。用户装了
//! 一个 DLL 注入的窗口动画模组，关窗时会创建一个尺寸等于被关闭窗口 bounds 的
//! `WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_TOPMOST` ghost 窗口：关掉**最大化**的
//! 资源管理器时 ghost ≈ 整块屏幕 → QUNS 翻成 2/3/4 → 岛被误藏（关记事本不触发，
//! 因为它的 ghost 只有一小块）。2026-11-27 实测确认，与第二显示器是否全屏无关。
//!
//! 于是判定改成两段（QUNS 仍是主信号，扫描只用于**否决**，永远不会单独触发隐藏）：
//!
//! ```text
//! should_hide = QUNS 全屏
//!            && ( 岛所在显示器上存在"真全屏"普通窗口     ← 排除 ghost
//!                 || QUNS 已连续成立 ≥ 2s )              ← 兜住 D3D 独占全屏（没有普通窗口）
//! ```
//!
//! 第一条按显示器 + DWM 边框精确相等（同 `taskbar-auto-hide-when-maximized.wh.cpp`
//! 的 `CanHideTaskbarForWindow`），第二条去抖把只活几百毫秒的 ghost 滤掉。
//!
//! 隐藏用 `Window::hide()` 而不是 `set_opacity(0)`：后者窗口仍占着 always-on-top 的
//! 命中区，会吃掉全屏应用的点击（用户表现为"游戏里点不动"）。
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

/// 功能总开关（由前端设置同步过来）。默认 `true`，与 `DEFAULT_SETTINGS.hideOnFullscreen` 一致。
static ENABLED: AtomicBool = AtomicBool::new(true);

/// 当前是否**由本模块**把窗口藏起来了。
///
/// 两个作用：① 避免重复 hide/show；② 区分「我们藏的还是用户用托盘藏的」——
/// 托盘隐藏时这个标记是 false，退出全屏就不该把岛擅自弹回来。
static HIDDEN: AtomicBool = AtomicBool::new(false);

/// 已经通知前端"要藏了"、但还没真正 hide 的时间点。
/// `Some(t)` = 自 t 起挂起中；`None` = 没有挂起的隐藏请求。
static PENDING: Mutex<Option<Instant>> = Mutex::new(None);

/// QUNS 需要连续成立多少次才**单独**触发隐藏。
///
/// 幽灵窗口（关窗特效）只活几百毫秒，4 次 × 500ms ≈ 2s 的门槛让它永远凑不够；
/// 真正的 D3D 独占全屏（没有"普通窗口"可以扫到）则会稳定成立，2s 后照常隐藏。
const QUNS_STREAK_TO_HIDE: u32 = 4;

/// 查询「系统现在是否处于不应打扰的全屏状态」。
///
/// 比对裸数值而不是 `QUNS_*` 常量符号：语义由 MS Learn 的
/// `QUERY_USER_NOTIFICATION_STATE` 定义，而常量在 windows crate 各版本里的
/// 导入路径偶有出入；数值本身是 ABI 稳定的。
///
/// 注意这只是**必要条件**：它挡不住关窗特效造成的幽灵全屏，还需要
/// `fullscreen_window_on_island_monitor` 与去抖配合，见模块文档。
#[cfg(windows)]
fn quns_fullscreen() -> bool {
    use windows::Win32::UI::Shell::SHQueryUserNotificationState;
    // SAFETY: 无参数、只读的系统状态查询，任何线程可调，不会失败于非法入参。
    match unsafe { SHQueryUserNotificationState() } {
        Ok(state) => matches!(state.0, 2 | 3 | 4),
        // 无 shell 的会话（服务、部分远程桌面）会返回 Err —— 视为"非全屏"，
        // 宁可不隐藏也不要卡住岛的显示。
        Err(_) => false,
    }
}

#[cfg(not(windows))]
fn quns_fullscreen() -> bool {
    false
}

/// 窗口扫描的共享上下文（`EnumWindows` 的回调没法捕获环境，只能走 `LPARAM`）。
#[cfg(windows)]
struct ScanCtx {
    /// 岛所在显示器的 `HMONITOR`，比较时按裸地址比。
    monitor: isize,
    /// 该显示器的物理矩形（`rcMonitor`）。
    target: windows::Win32::Foundation::RECT,
    found: bool,
}

/// 岛所在显示器上是否存在**真的**占满整块屏的普通窗口。
///
/// 三道过滤把动画 ghost 与系统壳窗口挡在外面：
/// 1. 只看岛所在那块显示器（`MonitorFromWindow`）；
/// 2. 排除不可见 / 最小化 / cloaked / tool / transparent / noactivate / layered，
///    以及 shell、桌面、菜单；
/// 3. 要求 `DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS)` 与 `rcMonitor`
///    **精确相等**（容差 1px 吸收取整）。
#[cfg(windows)]
fn fullscreen_window_on_island_monitor(island: windows::Win32::Foundation::HWND) -> bool {
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::EnumWindows;

    // SAFETY: 只读查询；`island` 是本进程仍存活的窗口句柄。
    let monitor = unsafe { MonitorFromWindow(island, MONITOR_DEFAULTTONEAREST) };
    if monitor.0.is_null() {
        return false;
    }
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: info 的 cbSize 已按结构体大小填好。
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return false;
    }

    let mut ctx = ScanCtx {
        monitor: monitor.0 as isize,
        target: info.rcMonitor,
        found: false,
    };
    // SAFETY: 回调只读窗口属性；上下文指针在本次调用期间一直有效；
    // 找到目标时回调返回 FALSE 提前结束枚举，错误（极少见）按"没找到"处理。
    let _ = unsafe {
        EnumWindows(
            Some(scan_window),
            windows::Win32::Foundation::LPARAM(&mut ctx as *mut ScanCtx as isize),
        )
    };
    ctx.found
}

#[cfg(windows)]
unsafe extern "system" fn scan_window(
    hwnd: windows::Win32::Foundation::HWND,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::BOOL {
    use windows::Win32::Foundation::BOOL;
    // SAFETY: lparam 由 `fullscreen_window_on_island_monitor` 传入，指向仍存活的 ScanCtx。
    let ctx = unsafe { &mut *(lparam.0 as *mut ScanCtx) };
    // SAFETY: 逐项读取窗口属性，全部是只读查询。
    if unsafe { is_real_fullscreen(hwnd, ctx.monitor, &ctx.target) } {
        ctx.found = true;
        return BOOL(0);
    }
    BOOL(1)
}

/// 单个窗口是否"真全屏"（见 `fullscreen_window_on_island_monitor` 的三道过滤）。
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

    // 1. 可见性 / 最小化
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

    // 7. 真全屏 = DWM 边框与显示器矩形相等（容差 1px）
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
    const TOL: i32 = 1;
    (rect.left - target.left).abs() <= TOL
        && (rect.top - target.top).abs() <= TOL
        && (rect.right - target.right).abs() <= TOL
        && (rect.bottom - target.bottom).abs() <= TOL
}

#[cfg(not(windows))]
fn fullscreen_window_on_island_monitor(_island: windows::Win32::Foundation::HWND) -> bool {
    false
}

/// 前端设置同步入口。关掉开关时，若岛正被藏着（或正挂着隐藏请求）就立刻恢复。
pub fn set_enabled(app: &AppHandle, enabled: bool) {
    ENABLED.store(enabled, Ordering::SeqCst);
    if !enabled {
        restore(app);
    }
}

/// 真正把窗口收起来。幂等：已经在藏的状态下重复调用什么都不做。
fn hide_now(app: &AppHandle) {
    if HIDDEN.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

/// 判定到全屏：只**挂起**隐藏请求并发事件，把真正的 hide 让给前端的出场动画。
fn request_hide(app: &AppHandle) {
    if HIDDEN.load(Ordering::SeqCst) {
        return;
    }
    *PENDING.lock().unwrap() = Some(Instant::now());
    // 通知前端"全屏了" → ① 播出场动画 ② 通知提醒改为只进列表、不弹
    let _ = app.emit("fullscreen://changed", true);
}

/// 前端出场动画结束后的确认，是窗口被收起的正常入口（另一条是截止兜底）。
pub fn commit_hide(app: &AppHandle) {
    let pending = PENDING.lock().unwrap().take();
    if pending.is_some() {
        hide_now(app);
    }
}

/// 全屏隐藏是否正处于「挂起中」或「已生效」。
///
/// 托盘「显示灵动岛」用它挡一下：此时窗口停在屏幕上方（前端把它滑出可视区了），
/// `show()` 出来也是一片看不见的区域，用户会以为托盘菜单坏了。
pub fn is_hiding() -> bool {
    HIDDEN.load(Ordering::SeqCst) || PENDING.lock().unwrap().is_some()
}

/// 把岛恢复出来。
///
/// **必须重设 `always_on_top`**：窗口 hide 之后再 show，层叠顺序不保证还原，
/// 实测会出现"岛回来了但沉在其它窗口底下"（用户表现为"隐藏过一次就再也不置顶了"）。
fn restore(app: &AppHandle) {
    // 先撤掉还没落地的隐藏请求：全屏可能正好在前端动画跑到一半时结束了。
    *PENDING.lock().unwrap() = None;
    if HIDDEN.swap(false, Ordering::SeqCst) {
        // 快捷键手动隐藏优先：全屏检测不得把用户藏起来的岛抢回来
        // （规格硬约束；否则 Alt+C 藏好后看个 PPT 回来岛又自己蹦出来）。
        if !crate::hotkeys::is_manual_hidden() {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_always_on_top(true);
            }
        }
    }
    // 无论刚才是否真的藏过都要发：出场动画可能只跑到一半（窗口还没 hide），
    // 前端得据此把窗口滑回来、把透明度还原。同时也是"提醒恢复弹出"的信号。
    let _ = app.emit("fullscreen://changed", false);
}

/// 启动常驻全屏检测线程。
///
/// 不新增进程：一条 sleep 轮询线程，`run()` 返回即随进程一起结束，无需额外清理。
/// 窗口被销毁重建（合成器重启）时不重置标记 —— `get_webview_window` 拿不到窗口
/// 就什么都不做，等下一次状态翻转再恢复。
pub fn spawn_watcher(app: AppHandle) {
    std::thread::spawn(move || {
        let deadline = Duration::from_millis(HIDE_DEADLINE_MS);
        let mut was_fullscreen = false;
        // QUNS 连续成立的次数（用于滤掉只活几百毫秒的关窗特效幽灵窗口）。
        let mut quns_streak: u32 = 0;
        loop {
            std::thread::sleep(Duration::from_millis(POLL_MS));

            // 截止兜底：前端没回来确认（没装监听 / webview 卡住 / 事件丢了）
            // 也要把岛藏掉，否则它会一直浮在全屏应用上面。
            // 取走和判定必须在同一把锁里 —— 否则可能和 commit_hide 抢同一个请求，
            // 出现"前端刚确认、这里又判一次"的重复路径（虽然幂等，但没必要）。
            let overdue = {
                let mut pending = PENDING.lock().unwrap();
                let over = matches!(*pending, Some(at) if at.elapsed() >= deadline);
                if over {
                    *pending = None;
                }
                over
            };
            if overdue {
                hide_now(&app);
            }

            if !ENABLED.load(Ordering::SeqCst) {
                // 开关关闭期间不做任何事；同时把状态归零，避免关掉再打开时
                // `was_fullscreen` 还停在旧值、把紧邻的一次翻转吃掉。
                was_fullscreen = false;
                quns_streak = 0;
                continue;
            }

            // 两段判定：QUNS 是必要条件，窗口扫描/去抖负责排除"幽灵全屏"。
            let quns = quns_fullscreen();
            if quns {
                quns_streak = quns_streak.saturating_add(1);
            } else {
                quns_streak = 0;
            }

            let real_fullscreen = quns && {
                match app.get_webview_window("main").and_then(|w| w.hwnd().ok()) {
                    // SAFETY: 只是把本进程窗口句柄的裸值转成 windows crate 的 HWND 再查询。
                    Some(h) => {
                        let raw = h.0 as isize;
                        fullscreen_window_on_island_monitor(
                            windows::Win32::Foundation::HWND(raw as *mut core::ffi::c_void),
                        )
                    }
                    None => false,
                }
            };

            // 真全屏窗口 → 立刻隐藏；只有 QUNS 成立（D3D 独占全屏、或幽灵窗口）
            // → 要连续成立 QUNS_STREAK_TO_HIDE 次才隐藏。
            let fullscreen = quns && (real_fullscreen || quns_streak >= QUNS_STREAK_TO_HIDE);

            if fullscreen == was_fullscreen {
                continue;
            }
            was_fullscreen = fullscreen;

            if fullscreen {
                request_hide(&app);
            } else {
                restore(&app);
            }
        }
    });
}

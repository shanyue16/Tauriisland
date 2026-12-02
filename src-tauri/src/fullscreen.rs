//! 全屏隐藏 — 检测系统「当前不应被打扰」状态，全屏时把岛收起来。
//!
//! ## 两路判据（任一成立即隐藏）
//!
//! ```text
//! hide = (岛所在显示器上有"真全屏"窗口 && 它在前台 && 连续 2 次)
//!     || (QUNS 报全屏 && 连续 4 次 ≈ 2s)
//! ```
//!
//! 第一路（窗口扫描）覆盖**绝大多数**用户说的全屏：浏览器 F11、视频播放器、
//! 各种 Electron 应用的「进入全屏」。
//!
//! 第二路（QUNS）覆盖扫描看不到的情况：D3D 独占全屏（游戏自己持有交换链，
//! 桌面没有对应的普通窗口）、演示模式（PPT 放映）。
//!
//! ## 为什么 2026-11-28 把两路改成「或」
//!
//! 原来写的是 `QUNS && (窗口扫描 || QUNS 连续 2s)` —— QUNS 是**必要条件**。
//! 这个写法修好了幽灵全屏（见下），但也带来新问题：`SHQueryUserNotificationState()`
//! 只在应用真的"独占"屏幕时才回 `QUNS_BUSY`，**浏览器 F11、普通视频全屏它一律回
//! `QUNS_ACCEPTS_NOTIFICATIONS`**。于是用户按 F11 看视频时岛纹丝不动 —— 这就是
//! 用户报的「全屏不隐藏」。窗口扫描本身已经把幽灵窗口挡在外面（见过滤条件），
//! 不需要再靠 QUNS 当总闸。
//!
//! ## 为什么还要窗口扫描（幽灵全屏）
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

/// 当前是否**由本模块**把窗口藏起来了。
///
/// 两个作用：① 避免重复 hide/show；② 区分「我们藏的还是用户用托盘藏的」——
/// 托盘隐藏时这个标记是 false，退出全屏就不该把岛擅自弹回来。
static HIDDEN: AtomicBool = AtomicBool::new(false);

/// 已经通知前端"要藏了"、但还没真正 hide 的时间点。
/// `Some(t)` = 自 t 起挂起中；`None` = 没有挂起的隐藏请求。
static PENDING: Mutex<Option<Instant>> = Mutex::new(None);

/// QUNS 需要连续成立多少次才触发隐藏（500ms × 4 ≈ 2s）。
///
/// 幽灵窗口（关窗特效）只活几百毫秒，凑不够 4 次；真正的 D3D 独占全屏会稳定成立。
const QUNS_STREAK_TO_HIDE: u32 = 4;

/// 窗口扫描需要连续成立多少次才触发隐藏（500ms × 2 ≈ 1s）。
///
/// 比 QUNS 那路更短，因为它的证据更硬：确实有一个铺满岛所在显示器、无 tool/layered
/// 样式、且当前在前台的普通窗口。1s 只用来滤掉"切窗口时恰好一帧"的抖动。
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

/// 窗口扫描的共享上下文（`EnumWindows` 的回调没法捕获环境，只能走 `LPARAM`）。
#[cfg(windows)]
struct ScanCtx {
    /// 岛所在显示器的 `HMONITOR`，比较时按裸地址比。
    monitor: isize,
    /// 该显示器的物理矩形（`rcMonitor`）。
    target: windows::Win32::Foundation::RECT,
    /// 找到的那个窗口（`None` = 没找到）。
    found: Option<windows::Win32::Foundation::HWND>,
}

/// 在岛所在显示器上找**真的**占满整块屏、且当前在前台的普通窗口。
///
/// 三道过滤把动画 ghost 与系统壳窗口挡在外面：
/// 1. 只看岛所在那块显示器（`MonitorFromWindow`）；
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
fn fullscreen_window_on_island_monitor(
    island: windows::Win32::Foundation::HWND,
) -> Option<windows::Win32::Foundation::HWND> {
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::EnumWindows;

    // SAFETY: 只读查询；`island` 是本进程仍存活的窗口句柄。
    let monitor = unsafe { MonitorFromWindow(island, MONITOR_DEFAULTTONEAREST) };
    if monitor.0.is_null() {
        return None;
    }
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: info 的 cbSize 已按结构体大小填好。
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return None;
    }

    let mut ctx = ScanCtx {
        monitor: monitor.0 as isize,
        target: info.rcMonitor,
        found: None,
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
        ctx.found = Some(hwnd);
        return BOOL(0);
    }
    BOOL(1)
}

/// 这个窗口是否在前台（含"前台是它的 owner / 根窗口"）。
///
/// 全屏应用常把内容放在子窗口里，`GetForegroundWindow` 拿到的可能是根窗口，
/// 也可能恰好是它；三种比较都算命中。
#[cfg(windows)]
fn is_foreground_window(hwnd: windows::Win32::Foundation::HWND) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetForegroundWindow, GA_ROOT, GA_ROOTOWNER,
    };
    let fg = unsafe { GetForegroundWindow() };
    if fg.0.is_null() {
        return false;
    }
    if fg == hwnd {
        return true;
    }
    let root = unsafe { GetAncestor(fg, GA_ROOT) };
    if root == hwnd {
        return true;
    }
    let owner = unsafe { GetAncestor(fg, GA_ROOTOWNER) };
    owner == hwnd
}

#[cfg(not(windows))]
fn is_foreground_window(_hwnd: windows::Win32::Foundation::HWND) -> bool {
    false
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

#[cfg(not(windows))]
fn fullscreen_window_on_island_monitor(
    _island: windows::Win32::Foundation::HWND,
) -> Option<windows::Win32::Foundation::HWND> {
    None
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
    crate::boot_log::info("fullscreen", "hide_now islands");
    // 多显示器多选时每一块岛都要一起收起来，不能只藏主窗口。
    crate::island_windows::hide_all(app);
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
        crate::boot_log::info("fullscreen", "restore islands");
        // 快捷键手动隐藏优先：全屏检测不得把用户藏起来的岛抢回来
        // （规格硬约束；否则 Alt+C 藏好后看个 PPT 回来岛又自己蹦出来）。
        if !crate::hotkeys::is_manual_hidden() {
            crate::island_windows::show_all(app);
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
        // QUNS 连续成立的次数（滤掉只活几百毫秒的关窗特效幽灵窗口）。
        let mut quns_streak: u32 = 0;
        // 窗口扫描连续成立的次数（滤掉切换窗口时的一帧抖动）。
        let mut scan_streak: u32 = 0;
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
                scan_streak = 0;
                continue;
            }

            // 第一路：窗口扫描。必须"在前台"，否则全屏应用被切到后台时也会继续藏岛。
            #[cfg(windows)]
            let scan_hit = {
                match app.get_webview_window("main").and_then(|w| w.hwnd().ok()) {
                    // SAFETY: 只是把本进程窗口句柄的裸值转成 windows crate 的 HWND 再查询。
                    Some(h) => {
                        let raw = h.0 as isize;
                        let island = windows::Win32::Foundation::HWND(
                            raw as *mut core::ffi::c_void,
                        );
                        fullscreen_window_on_island_monitor(island)
                            .map(is_foreground_window)
                            .unwrap_or(false)
                    }
                    None => false,
                }
            };
            #[cfg(not(windows))]
            let scan_hit = false;

            if scan_hit {
                scan_streak = scan_streak.saturating_add(1);
            } else {
                scan_streak = 0;
            }

            // 第二路：QUNS（覆盖 D3D 独占全屏、演示模式）。
            let quns = quns_fullscreen();
            if quns {
                quns_streak = quns_streak.saturating_add(1);
            } else {
                quns_streak = 0;
            }

            let fullscreen =
                scan_streak >= SCAN_STREAK_TO_HIDE || quns_streak >= QUNS_STREAK_TO_HIDE;

            if fullscreen == was_fullscreen {
                continue;
            }
            was_fullscreen = fullscreen;

            // 诊断：多显示器/多窗口下出现「岛忽然被藏起来」时需要知道是谁判的全屏。
            if fullscreen {
                let line = format!(
                    "detect quns={quns} scan_hit={scan_hit} streaks={scan_streak}/{quns_streak}"
                );
                crate::boot_log::info("fullscreen", &line);
            }

            if fullscreen {
                request_hide(&app);
            } else {
                restore(&app);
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
    /// `scan=true foreground=...`；若 QUNS 一直是 5 而 scan 命中，说明修复点正确。
    #[test]
    #[ignore = "需要用户手动切换全屏，30 秒采样，落盘 Temp/fullscreen-state.json"]
    fn probe_fullscreen_state() {
        use std::io::Write;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetClassNameW, GetForegroundWindow, GetWindowTextW, GetWindowLongPtrW, GWL_EXSTYLE,
        };

        fn class_of(hwnd: windows::Win32::Foundation::HWND) -> String {
            let mut buf = [0u16; 128];
            let len = unsafe { GetClassNameW(hwnd, &mut buf) };
            String::from_utf16_lossy(&buf[..len.max(0) as usize])
        }
        fn title_of(hwnd: windows::Win32::Foundation::HWND) -> String {
            let mut buf = [0u16; 160];
            let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
            String::from_utf16_lossy(&buf[..len.max(0) as usize])
        }

        // 用本测试进程自己的窗口当"岛"：取任意一个可见的同进程窗口都行，
        // 这里退化成屏幕原点所在显示器（MonitorFromWindow 需要真 HWND）。
        let island = unsafe { GetForegroundWindow() };
        assert!(
            !island.0.is_null(),
            "拿不到前台窗口，请先随便点一个窗口再跑"
        );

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
            let found = fullscreen_window_on_island_monitor(island);
            let fg = unsafe { GetForegroundWindow() };
            let (hit, fg_class, fg_title, fg_ex) = match found {
                Some(h) => (
                    is_foreground_window(h),
                    class_of(h),
                    title_of(h),
                    unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) } as u32,
                ),
                None => (false, String::new(), String::new(), 0),
            };
            rows.push(format!(
                "[{i:02}] quns={quns} scan={} foreground={hit} class={fg_class:?} ex=0x{fg_ex:08X} title={fg_title:?} fg_class={:?} | {} ",
                found.is_some(),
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

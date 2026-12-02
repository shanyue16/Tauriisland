//! 全局快捷键：ALT+Z 退出应用、ALT+C 显示/隐藏灵动岛（可在设置里改键）。
//!
//! 实现方式：Win32 `RegisterHotKey` + 专用线程 `GetMessageW` 循环
//! （不引入 tauri-plugin-global-shortcut 依赖、不动 capability）。
//!
//! 左右修饰键（设置 → 快捷键 → 区分左右修饰键）：`RegisterHotKey` 的 MOD_CONTROL
//! 等不区分左右，注册一次就会吃掉两侧的同组合键。所以组合键一律按「基础修饰符 +
//! 主键」注册一次，命中 `WM_HOTKEY` 时再用 `GetAsyncKeyState` 看**当前按下的**
//! 修饰键是哪一侧，跟文本里的 `LCtrl` / `RCtrl` 前缀比对，不匹配就忽略。
//! 这样 `LCtrl+K` 与 `RCtrl+K` 可以分别绑定到两个动作（注册共用一个 id）。
//!
//! 线程归属（关键坑，改这里前先读）：`RegisterHotKey(None, …)` 生成的 WM_HOTKEY
//! 投递到**调用线程**的消息队列。前端 invoke 的命令跑在 tokio/主线程上，
//! 若直接在命令里注册，消息永远到不了本模块的监听线程 —— 注册成功却永远不触发。
//! 所以注册/注销一律写进 `PENDING_CMD`，由监听线程在自己的消息循环里执行；
//! 监听线程用 50ms 定时器（WM_TIMER）兜底取命令，顺带省掉 PostThreadMessageW
//! （那需要 Win32_System_Threading 的线程号 feature）。
//!
//! 其余关键约束（历史坑）：
//! - 注册失败（键被其他程序占用）**必须上报可见**：emit `hotkey://error` 给设置页显示，
//!   不能静默吞掉；两键全部成功才 emit `hotkey://registered` 让设置页清掉旧错误。
//! - 快捷键录制期间前端传两个空键名 = 静默卸载全部热键（register 的全空分支）。
//!   不卸的话用户按下 Alt+Z 录制新键时旧热键会先触发（实测直接退出应用）——
//!   WM_HOTKEY 是系统级的，DOM keydown 的 preventDefault 拦不住。
//! - 改键 = 先注销旧键再注册新键，两个键要么都成功要么整体回滚，
//!   避免"一个生效一个失效"的半残状态。
//! - 快捷键手动隐藏后全屏检测线程不得抢回显示：以 `MANUAL_HIDDEN` 标记区分
//!   （fullscreen.rs 的 restore 与 lib.rs 的 show_or_create_island 都要看它）。
//! - 退出走 `QUITTING` + `app.exit(0)`，与托盘「退出」完全同一条路径。
//! - 窗口显示/创建一律 marshal 回主线程（`run_on_main_thread`），不在监听线程直接碰。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager};
// RegisterHotKey 一族在 KeyboardAndMouse 模块（不是 WindowsAndMessaging）
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_ALT, MOD_CONTROL,
    MOD_SHIFT, MOD_WIN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, SetTimer, TranslateMessage, MSG,
};

/// 热键 id：退出 / 显示隐藏。GetMessageW 循环按 id 分发。
const ID_QUIT: i32 = 1;
const ID_TOGGLE: i32 = 2;

/// WM_HOTKEY 消息号。
const WM_HOTKEY: u32 = 0x0312;
/// WM_TIMER 消息号（定时器兜底取待办命令用）。
const WM_TIMER: u32 = 0x0113;
/// 命令兜底轮询周期（毫秒）：改键后最多这个延迟生效。50ms 是为压住
/// 「点录制框后立刻按键」的竞态 —— 热键晚卸 200ms 就可能被快手按出来。
const CMD_POLL_MS: u32 = 50;
/// 定时器 id（本线程私有）。
const ID_CMD_TIMER: usize = 1;

/// 修饰键侧位掩码：文本里出现 `LCtrl` / `RCtrl` 等才置位。
const SIDE_LCTRL: u8 = 1 << 0;
const SIDE_RCTRL: u8 = 1 << 1;
const SIDE_LALT: u8 = 1 << 2;
const SIDE_RALT: u8 = 1 << 3;
const SIDE_LSHIFT: u8 = 1 << 4;
const SIDE_RSHIFT: u8 = 1 << 5;
const SIDE_LWIN: u8 = 1 << 6;
const SIDE_RWIN: u8 = 1 << 7;

/// 物理键虚拟码（GetAsyncKeyState 用）。
const VK_LCONTROL: i32 = 0xA2;
const VK_RCONTROL: i32 = 0xA3;
const VK_LMENU: i32 = 0xA4;
const VK_RMENU: i32 = 0xA5;
const VK_LSHIFT: i32 = 0xA0;
const VK_RSHIFT: i32 = 0xA1;
const VK_LWIN: i32 = 0x5B;
const VK_RWIN: i32 = 0x5C;

/// 侧位 → 虚拟码
const SIDE_KEYS: [(u8, i32); 8] = [
    (SIDE_LCTRL, VK_LCONTROL),
    (SIDE_RCTRL, VK_RCONTROL),
    (SIDE_LALT, VK_LMENU),
    (SIDE_RALT, VK_RMENU),
    (SIDE_LSHIFT, VK_LSHIFT),
    (SIDE_RSHIFT, VK_RSHIFT),
    (SIDE_LWIN, VK_LWIN),
    (SIDE_RWIN, VK_RWIN),
];

/// 快捷键手动隐藏了岛：全屏检测线程别把它抢回来。
static MANUAL_HIDDEN: AtomicBool = AtomicBool::new(false);

/// 当前已注册的组合键（监听线程写，分发时读）。
/// `quit_id` / `toggle_id` 指向 RegisterHotKey 用的 id：两侧同组合共用一个 id。
#[derive(Clone, Copy)]
struct Registered {
    quit: Hotkey,
    toggle: Hotkey,
    quit_id: i32,
    toggle_id: i32,
}

static REGISTERED: Mutex<Option<Registered>> = Mutex::new(None);

/// 解析后的组合键：Win32 修饰符 + 虚拟键码 + 修饰键侧位要求（0 = 任意一侧）。
#[derive(Clone, Copy, Debug, PartialEq)]
struct Hotkey {
    mods: u32,
    vk: u32,
    sides: u8,
}

impl Hotkey {
    /// 基础组合（修饰符 + 主键）相同 → 只能注册一次
    fn same_combo(&self, other: &Self) -> bool {
        self.mods == other.mods && self.vk == other.vk
    }
}

/// 待监听线程执行的注册命令。改键是"最新覆盖旧的"语义，不需要队列。
enum Cmd {
    Register {
        quit: Hotkey,
        toggle: Hotkey,
        quit_text: String,
        toggle_text: String,
    },
    Unregister,
}

static PENDING_CMD: Mutex<Option<Cmd>> = Mutex::new(None);

/// 解析文本组合键（如 "Alt+Z"、"Ctrl+Shift+F1"、"LCtrl+R"）成 Win32 修饰符 + 虚拟键码。
///
/// 支持修饰符：Alt / Ctrl(Control) / Shift / Win(Meta/Super)，可带 L/R 前缀区分左右；
/// 主键：A-Z / 0-9 / F1-F12。至少带一个修饰键（裸主键全局热键会劫持打字，
/// 前端也拦了，这里是手改 settings.json 的兜底）。解析失败返回 None。
fn parse_combo(text: &str) -> Option<Hotkey> {
    let mut mods = 0u32;
    let mut sides = 0u8;
    let mut vk: Option<u32> = None;

    for part in text.split('+').map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "alt" => mods |= MOD_ALT.0,
            "lalt" => {
                mods |= MOD_ALT.0;
                sides |= SIDE_LALT;
            }
            "ralt" => {
                mods |= MOD_ALT.0;
                sides |= SIDE_RALT;
            }
            "ctrl" | "control" => mods |= MOD_CONTROL.0,
            "lctrl" | "lcontrol" => {
                mods |= MOD_CONTROL.0;
                sides |= SIDE_LCTRL;
            }
            "rctrl" | "rcontrol" => {
                mods |= MOD_CONTROL.0;
                sides |= SIDE_RCTRL;
            }
            "shift" => mods |= MOD_SHIFT.0,
            "lshift" => {
                mods |= MOD_SHIFT.0;
                sides |= SIDE_LSHIFT;
            }
            "rshift" => {
                mods |= MOD_SHIFT.0;
                sides |= SIDE_RSHIFT;
            }
            "win" | "meta" | "super" => mods |= MOD_WIN.0,
            "lwin" => {
                mods |= MOD_WIN.0;
                sides |= SIDE_LWIN;
            }
            "rwin" => {
                mods |= MOD_WIN.0;
                sides |= SIDE_RWIN;
            }
            _ => {
                if lower.len() == 1 {
                    let c = lower.chars().next().unwrap();
                    if c.is_ascii_alphanumeric() {
                        vk = Some(c.to_ascii_uppercase() as u32);
                        continue;
                    }
                }
                // F1-F12（VK_F1 = 0x70）
                if let Some(num) = lower.strip_prefix('f') {
                    if let Ok(n) = num.parse::<u8>() {
                        if (1..=12).contains(&n) {
                            vk = Some(0x70 + (n as u32 - 1));
                            continue;
                        }
                    }
                }
                return None;
            }
        }
    }

    if mods == 0 {
        return None;
    }
    vk.map(|v| Hotkey {
        mods,
        vk: v,
        sides,
    })
}

/// 组合键要求的修饰键侧位此刻是否都按着（sides == 0 恒为 true）。
fn sides_down(hk: &Hotkey) -> bool {
    SIDE_KEYS.iter().all(|&(bit, vk)| {
        hk.sides & bit == 0 || unsafe { GetAsyncKeyState(vk) } < 0
    })
}

/// 登记（或改键后重新登记）全局快捷键 —— 真正的 RegisterHotKey 由监听线程执行
/// （线程归属坑见文件头）。解析失败立即 emit `hotkey://error`。
pub fn register(app: &AppHandle, quit_text: &str, toggle_text: &str) {
    // 两个键都传空 = 静默卸载全部热键（快捷键录制期间用，见 ShortcutsSettings）。
    if quit_text.trim().is_empty() && toggle_text.trim().is_empty() {
        if let Ok(mut slot) = PENDING_CMD.lock() {
            *slot = Some(Cmd::Unregister);
        }
        return;
    }
    let Some(quit) = parse_combo(quit_text) else {
        let _ = app.emit(
            "hotkey://error",
            format!("无效的退出快捷键: {quit_text}（需要修饰键+主键，如 Alt+Z）"),
        );
        return;
    };
    let Some(toggle) = parse_combo(toggle_text) else {
        let _ = app.emit(
            "hotkey://error",
            format!("无效的显示/隐藏快捷键: {toggle_text}（需要修饰键+主键，如 Alt+C）"),
        );
        return;
    };
    if let Ok(mut slot) = PENDING_CMD.lock() {
        *slot = Some(Cmd::Register {
            quit,
            toggle,
            quit_text: quit_text.to_string(),
            toggle_text: toggle_text.to_string(),
        });
    }
}

/// 登记注销全部全局快捷键（改键时由 Register 流程先注销再注册；退出不需要 —— 进程退出系统自动回收）。
#[allow(dead_code)]
pub fn unregister() {
    if let Ok(mut slot) = PENDING_CMD.lock() {
        *slot = Some(Cmd::Unregister);
    }
}

/// 当前是否处于快捷键手动隐藏状态（供 fullscreen.rs 的 restore 与
/// lib.rs 的 show_or_create_island 判定）。
pub fn is_manual_hidden() -> bool {
    MANUAL_HIDDEN.load(Ordering::SeqCst)
}

/// 清除手动隐藏标记（托盘「显示」等外部显式显示走这条）。
pub fn clear_manual_hidden() {
    MANUAL_HIDDEN.store(false, Ordering::SeqCst);
}

/// 专用消息循环线程：`GetMessageW` 阻塞等热键消息，按 id 分发。
pub fn spawn_listener(app: AppHandle) {
    std::thread::spawn(move || {
        unsafe {
            // 先建定时器：保证「待办命令永远能被取走」（消息循环不会因没消息而死等）。
            SetTimer(None, ID_CMD_TIMER, CMD_POLL_MS, None);
            let mut msg = MSG::default();
            // GetMessageW 返回 0 = WM_QUIT，-1 = 错误；两者都退出循环。
            while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                match msg.message {
                    WM_HOTKEY => dispatch_hotkey(&app, msg.wParam.0 as i32),
                    WM_TIMER => {
                        // 在**本线程**执行 Register/Unregister —— WM_HOTKEY 才会投递到本线程。
                        let cmd = PENDING_CMD.lock().ok().and_then(|mut g| g.take());
                        if let Some(cmd) = cmd {
                            apply_cmd(&app, cmd);
                        }
                    }
                    _ => {}
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    });
}

/// WM_HOTKEY 分发：同组合可能绑了两个动作（左右侧不同），按当前侧位判断。
fn dispatch_hotkey(app: &AppHandle, id: i32) {
    let reg = match REGISTERED.lock().ok().and_then(|g| *g) {
        Some(reg) => reg,
        None => return,
    };
    if reg.quit_id == id && sides_down(&reg.quit) {
        quit_app(app);
        return;
    }
    if reg.toggle_id == id && sides_down(&reg.toggle) {
        toggle_island(app);
    }
}

/// 在监听线程上真正执行注册/注销。
///
/// 两键要么都注册成功、要么整体回滚并报错 —— 避免"一个生效一个失效"的半残状态。
/// 基础组合相同的两个键（如 LCtrl+K / RCtrl+K）只注册一次，靠侧位分发。
fn apply_cmd(app: &AppHandle, cmd: Cmd) {
    do_unregister();
    if let Cmd::Register {
        quit,
        toggle,
        quit_text,
        toggle_text,
    } = cmd
    {
        if quit.same_combo(&toggle) && quit.sides == toggle.sides {
            let _ = app.emit(
                "hotkey://error",
                format!(
                    "退出快捷键与显示/隐藏快捷键不能完全相同（{quit_text} / {toggle_text}）"
                ),
            );
            return;
        }

        let (quit_id, toggle_id) = if quit.same_combo(&toggle) {
            (ID_QUIT, ID_QUIT)
        } else {
            (ID_QUIT, ID_TOGGLE)
        };

        unsafe {
            if let Err(e) = RegisterHotKey(None, quit_id, HOT_KEY_MODIFIERS(quit.mods), quit.vk) {
                let _ = app.emit(
                    "hotkey://error",
                    format!("退出快捷键 {quit_text} 注册失败（可能被其他程序占用）: {e}"),
                );
                return;
            }
            if !quit.same_combo(&toggle) {
                if let Err(e) =
                    RegisterHotKey(None, toggle_id, HOT_KEY_MODIFIERS(toggle.mods), toggle.vk)
                {
                    let _ = UnregisterHotKey(None, quit_id);
                    let _ = app.emit(
                        "hotkey://error",
                        format!(
                            "显示/隐藏快捷键 {toggle_text} 注册失败（可能被其他程序占用）: {e}"
                        ),
                    );
                    return;
                }
            }
        }

        if let Ok(mut slot) = REGISTERED.lock() {
            *slot = Some(Registered {
                quit,
                toggle,
                quit_id,
                toggle_id,
            });
        }
        // 全部成功才通知设置页清掉旧错误
        let _ = app.emit("hotkey://registered", ());
    }
}

fn do_unregister() {
    unsafe {
        let _ = UnregisterHotKey(None, ID_QUIT);
        let _ = UnregisterHotKey(None, ID_TOGGLE);
    }
    if let Ok(mut slot) = REGISTERED.lock() {
        *slot = None;
    }
}

/// 退出应用：与托盘「退出」同一条路径（marshal 回主线程）。
fn quit_app(app: &AppHandle) {
    let inner = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::request_quit(&inner);
    });
}

/// 显示/隐藏切换（窗口操作 marshal 回主线程）。
///
/// 托盘菜单的「显示 / 隐藏灵动岛」也调它：两处必须是同一套状态机，
/// 否则手动隐藏标记（MANUAL_HIDDEN）会和实际可见性打架。
pub(crate) fn toggle_island(app: &AppHandle) {
    let inner = app.clone();
    let _ = app.run_on_main_thread(move || {
        if is_manual_hidden() {
            clear_manual_hidden();
            crate::show_or_create_island(&inner);
            return;
        }
        if let Some(_window) = inner.get_webview_window("main") {
            crate::island_windows::hide_all(&inner);
            MANUAL_HIDDEN.store(true, Ordering::SeqCst);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plain_modifiers_as_any_side() {
        let hk = parse_combo("Ctrl+Alt+K").expect("应当解析成功");
        assert_eq!(hk.mods, MOD_CONTROL.0 | MOD_ALT.0);
        assert_eq!(hk.vk, 'K' as u32);
        assert_eq!(hk.sides, 0);
    }

    #[test]
    fn parses_left_and_right_prefixes() {
        let left = parse_combo("LCtrl+R").expect("LCtrl 应当被识别");
        assert_eq!(left.sides, SIDE_LCTRL);
        assert_eq!(left.vk, 'R' as u32);

        let right = parse_combo("RCtrl+Shift+F2").expect("RCtrl 应当被识别");
        assert_eq!(right.sides, SIDE_RCTRL);
        assert_eq!(right.vk, 0x71);
        assert_eq!(right.mods, MOD_CONTROL.0 | MOD_SHIFT.0);
    }

    #[test]
    fn same_combo_ignores_side() {
        let a = parse_combo("LCtrl+K").unwrap();
        let b = parse_combo("RCtrl+K").unwrap();
        assert!(a.same_combo(&b));
        assert_ne!(a.sides, b.sides);
    }

    #[test]
    fn rejects_invalid_or_bare_combos() {
        assert!(parse_combo("K").is_none());
        assert!(parse_combo("Ctrl+Shift").is_none());
        assert!(parse_combo("LCtrl+???").is_none());
        assert!(parse_combo("Hyper+K").is_none());
    }
}

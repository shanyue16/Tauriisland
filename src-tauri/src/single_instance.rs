//! 单实例守卫（Windows 命名事件）。
//!
//! 为什么不用插件：`tauri-plugin-single-instance` 会给多平台加一串依赖，这里只需要
//! Windows 上「第二个实例发现第一个已经在跑 → 叫醒它 → 自己退出」。
//!
//! 用**命名事件**而不是互斥量：
//! - 事件名存在 ⟺ 第一个实例还活着（内核对象随最后一个句柄关闭而消失，崩溃也不会留残骸）；
//! - 第二个实例 `OpenEventW` 成功就 `SetEvent`，第一个实例的监听线程收到后把窗口拉出来
//!   并置前，比「静默退出」符合直觉。
//!
//! 非 Windows 平台不做限制（macOS/Linux 由各自的桌面环境管，不属于本次需求）。

#[cfg(windows)]
mod imp {
    use std::sync::OnceLock;

    use tauri::Manager;
    use windows::core::w;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::Threading::{
        CreateEventW, OpenEventW, SetEvent, WaitForSingleObject, EVENT_MODIFY_STATE,
    };

    /// `Local\` 前缀 = 本会话内唯一（同一用户登录的多个会话互不干扰，也不需要管理员权限）。
    const EVENT_NAME: windows::core::PCWSTR = w!("Local\\TauriIsland.Activate");

    /// 「打开设置窗口」专用事件。
    ///
    /// 为什么不复用激活事件：命名事件没有负载，一个信号表达不了两种意图。
    /// 第二个进程带 `--settings` 启动时置位这条事件，第一个实例收到后直接建设置窗口。
    const SETTINGS_EVENT_NAME: windows::core::PCWSTR = w!("Local\\TauriIsland.OpenSettings");

    static ACTIVATE_EVENT: OnceLock<usize> = OnceLock::new();
    static SETTINGS_EVENT: OnceLock<usize> = OnceLock::new();

    /// 已有实例在跑 → 叫醒它并返回 true（调用方应当直接退出）。
    pub fn try_activate_existing() -> bool {
        let handle = match unsafe { OpenEventW(EVENT_MODIFY_STATE, false, EVENT_NAME) } {
            Ok(h) => h,
            Err(e) => {
                let code = e.code().0 as u32;
                // ERROR_FILE_NOT_FOUND = 没有别的实例，这是**正常路径**，不是故障。
                // 之前把它写成 "OpenEventW failed"，每次正常启动都在日志里留一条红字，
                // 用户没法分辨真正的失败。
                if code == 0x8007_0002 {
                    crate::boot_log::debug("single", "没有正在运行的实例（正常）");
                } else {
                    crate::boot_log::warn("single", &format!("OpenEventW failed: {e}"));
                }
                // ACCESS_DENIED = 已有实例在**更高完整性**下运行（管理员启动）。
                // 我们既唤不醒它也建不了同名事件，用户看到的就是「双击没反应」——
                // 必须给一句人话，而不是静默继续。
                if code == 0x8007_0005 {
                    crate::boot_log::fail_dialog(
                        "检测到另一个以管理员身份运行的 Tauriisland。\n\n\
                         普通权限无法唤醒它：请先在该实例的托盘菜单选「退出」，\n\
                         或在任务管理器里结束它，再重新双击启动。\n\n\
                         日志：%LOCALAPPDATA%\\Tauriisland\\logs\\startup.log",
                    );
                }
                return false;
            }
        };
        // 叫醒可能失败（对方正在退出），失败也照样退出：文档要求就是「不允许两个实例」。
        let _ = unsafe { SetEvent(handle) };
        let _ = unsafe { CloseHandle(handle) };
        crate::boot_log::info("single", "handoff to existing instance -> exit(0)");
        true
    }

    /// 第一个实例：创建事件并常驻持有句柄。句柄故意不关闭，随进程退出释放。
    pub fn create_activate_event() {
        match unsafe { CreateEventW(None, false, false, EVENT_NAME) } {
            Ok(handle) => {
                let _ = ACTIVATE_EVENT.set(handle.0 as usize);
                crate::boot_log::debug("single", "activate event created");
            }
            Err(e) => {
                crate::boot_log::warn(
                    "single",
                    &format!("create activate event failed（将允许多开）: {e}"),
                );
            }
        }
    }

    /// 第二个实例：请求已有实例打开设置窗口（对方不在就静默失败，反正我们马上退出）。
    pub fn signal_open_settings() {
        match unsafe { OpenEventW(EVENT_MODIFY_STATE, false, SETTINGS_EVENT_NAME) } {
            Ok(handle) => {
                let _ = unsafe { SetEvent(handle) };
                let _ = unsafe { CloseHandle(handle) };
            }
            Err(e) => crate::boot_log::warn(
                "single",
                &format!("通知已有实例打开设置失败: {e}"),
            ),
        }
    }

    /// 第一个实例：创建「打开设置」事件并常驻持有。
    pub fn create_settings_event() {
        match unsafe { CreateEventW(None, false, false, SETTINGS_EVENT_NAME) } {
            Ok(handle) => {
                let _ = SETTINGS_EVENT.set(handle.0 as usize);
                crate::boot_log::debug("single", "settings event created");
            }
            Err(e) => {
                crate::boot_log::warn(
                    "single",
                    &format!("create settings event failed（--settings 将只能开新实例）: {e}"),
                );
            }
        }
    }

    /// 监听「第二个实例被启动」的信号：把主窗口显示出来并置前。
    pub fn spawn_activation_listener(app: tauri::AppHandle) {
        // 只把裸指针值（usize）搬进线程：HANDLE 本身不是 Send，按 usize 传递再就地重建。
        let Some(raw) = ACTIVATE_EVENT.get().copied() else {
            return;
        };
        std::thread::Builder::new()
            .name("single-instance".into())
            .spawn(move || loop {
                let handle = HANDLE(raw as *mut _);
                // 自动重置事件：等到信号后事件自动回到无信号态。
                let _ = unsafe { WaitForSingleObject(handle, u32::MAX) };
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            })
            .ok();
    }

    /// 监听「有人带了 --settings 启动」的信号：在窗口线程上把设置窗口建出来。
    ///
    /// 建窗口必须在主线程，所以这里不用独立线程直接 build，而是转一手 run_on_main_thread。
    pub fn spawn_settings_listener(app: tauri::AppHandle) {
        let Some(raw) = SETTINGS_EVENT.get().copied() else {
            return;
        };
        std::thread::Builder::new()
            .name("open-settings".into())
            .spawn(move || loop {
                let handle = HANDLE(raw as *mut _);
                let _ = unsafe { WaitForSingleObject(handle, u32::MAX) };
                let app_inner = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Err(e) = crate::create_settings_window(&app_inner) {
                        crate::boot_log::error("window", &format!("打开设置窗口失败: {e}"));
                    }
                });
            })
            .ok();
    }
}

/// 应用入口调用：非首实例直接退出（不返回）。
///
/// `open_settings` = 本次启动带了 `--settings`：若是第二个实例，
/// 除了叫醒已有实例，还请求它把设置窗口打开。
pub fn ensure_single_instance(open_settings: bool) {
    crate::boot_log::debug(
        "single",
        &format!("ensure_single_instance(open_settings={open_settings})"),
    );
    #[cfg(windows)]
    {
        if imp::try_activate_existing() {
            if open_settings {
                imp::signal_open_settings();
            }
            std::process::exit(0);
        }
        imp::create_activate_event();
        imp::create_settings_event();
    }
    #[cfg(not(windows))]
    let _ = open_settings;
}

/// 首个实例在 setup 里调用，注册「被叫醒」的处理。
pub fn spawn_activation_listener(_app: tauri::AppHandle) {
    #[cfg(windows)]
    imp::spawn_activation_listener(_app);
}

/// 首个实例在 setup 里调用，注册「有人请求打开设置窗口」的处理。
pub fn spawn_settings_listener(_app: tauri::AppHandle) {
    #[cfg(windows)]
    imp::spawn_settings_listener(_app);
}

// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
  // 启动日志必须在**任何东西之前**装好：release 版没有控制台，
  // 「双击没反应」这种症状只能靠这行日志区分「根本没进来 / 进来了但交棒退出 / panic」。
  tauriisland_lib::boot_log::install_panic_hook();
  tauriisland_lib::boot_log::info(
    "boot",
    &format!(
      "main entered; exe={:?}; cwd={:?}; args={:?}",
      std::env::current_exe().ok(),
      std::env::current_dir().ok(),
      std::env::args().collect::<Vec<_>>()
    ),
  );
  tauriisland_lib::run();
  tauriisland_lib::boot_log::info("boot", "run() returned");
}

import { invoke } from "@tauri-apps/api/core";

/**
 * 一台显示器（与 Rust `list_monitors` 一一对应）。
 *
 * 坐标 / 尺寸都是**物理像素**，而且处在虚拟桌面坐标系里：副屏在主屏左边时
 * x 是负数、在上面时 y 是负数。窗口摆放要用逻辑像素，所以必须除以各自显示器
 * 的 `scaleFactor` —— 直接拿物理像素去 setPosition，高 DPI 副屏上会偏出去半屏。
 */
export interface MonitorInfo {
  key: string;
  name: string;
  /** EDID 友好名称（如 `DELL U2419H`），与 Windows 设置 → 显示 中的名称一致；读不到为 null */
  friendlyName?: string | null;
  /** 是否内置屏：内置屏通常没有型号名，Windows 设置里显示为「内部显示器」 */
  internal?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  primary: boolean;
}

/**
 * 枚举显示器。
 *
 * 失败（旧构建没有该命令 / 主窗口不存在）时返回空数组，调用方据此降级
 * 显示「无法枚举显示器」，不抛异常 —— 位置设置不该因为枚举失败整页白掉。
 */
export async function listMonitors(): Promise<MonitorInfo[]> {
  try {
    return await invoke<MonitorInfo[]>("list_monitors");
  } catch (err) {
    console.warn("[monitors] list_monitors failed:", err);
    return [];
  }
}

/** 显示器在**逻辑像素**下的矩形（窗口 setPosition / 布局用这套坐标）。 */
export function monitorRect(monitor: MonitorInfo): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const scale = monitor.scaleFactor > 0 ? monitor.scaleFactor : 1;
  return {
    x: monitor.x / scale,
    y: monitor.y / scale,
    width: monitor.width / scale,
    height: monitor.height / scale,
  };
}

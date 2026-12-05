/**
 * 多个岛窗口之间的轻量状态同步。
 *
 * 每个岛窗口是独立 webview、独立 store 实例：在设置页改了日程、在一块屏上点了
 * 「清空通知」，别的窗口不会自己刷新。这里包一层 Rust 广播命令（`broadcast_islands_sync`）：
 * 发起方 `invoke` → Rust `emit("islands://sync", { topic, payload })` 给所有窗口 →
 * 其它窗口按 topic 重新加载（日程直接套用 payload，避免读盘去抖造成的旧值）。
 *
 * 只用于「小份、低频」状态；通知列表本身仍由各自的轮询/增量合并维护。
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type IslandsSyncTopic =
  | "schedule"
  | "notifications-cleared"
  | "lyric-source"
  | "lyric-source-request";

export interface IslandsSyncEvent {
  topic: IslandsSyncTopic;
  /** 字符串载荷；日程是 JSON 数组，通知清空是逗号分隔的 id。 */
  payload: string;
}

/** 广播一次状态变化（失败只打警告：同步是增强项，不能阻断本地操作）。 */
export async function broadcastIslandsSync(
  topic: IslandsSyncTopic,
  payload = ""
): Promise<void> {
  try {
    await invoke("broadcast_islands_sync", { topic, payload });
  } catch (e) {
    console.warn("[islands] broadcast failed:", e);
  }
}

/** 订阅所有窗口的同步事件。 */
export async function onIslandsSync(
  handler: (event: IslandsSyncEvent) => void
): Promise<UnlistenFn> {
  return listen<IslandsSyncEvent>("islands://sync", (e) => {
    const payload = e.payload;
    if (payload && typeof payload.topic === "string") handler(payload);
  });
}

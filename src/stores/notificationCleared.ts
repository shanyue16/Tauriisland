/**
 * 「通知历史里已清空」的共享状态（跨岛窗口同步）。
 *
 * 清空只是本页显示层隐藏（不动系统通知中心），所以不需要落盘；但用户在多显示器上
 * 通常会在任意一块岛里点「清空」，另一块屏的历史列表也应该同步空掉 —— 这是 m04059
 * 「通知历史需要同步」的具体含义。清空动作通过 `islands://sync`（topic=
 * `notifications-cleared`）广播，其它窗口调用 `applyRemote` 覆盖。
 */

import { create } from "zustand";
import { broadcastIslandsSync } from "../services/islands";

/** 只保留最近这么多个 id：通知 id 单调递增，超出部分不会再出现。 */
const MAX_CLEARED = 500;

interface ClearedNotificationsStore {
  cleared: number[];
  /** 清空给出的一批通知（并广播给其它窗口）。 */
  clear: (ids: number[]) => void;
  /** 收到别的窗口的广播（不再回广播）。 */
  applyRemote: (ids: number[]) => void;
}

export const useClearedNotifications = create<ClearedNotificationsStore>((set, get) => ({
  cleared: [],

  clear: (ids) => {
    if (ids.length === 0) return;
    const next = Array.from(new Set([...get().cleared, ...ids])).slice(-MAX_CLEARED);
    set({ cleared: next });
    void broadcastIslandsSync("notifications-cleared", next.join(","));
  },

  applyRemote: (ids) => {
    set({ cleared: ids.slice(-MAX_CLEARED) });
  },
}));

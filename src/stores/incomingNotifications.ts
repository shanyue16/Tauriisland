/**
 * 非 toast 来源的通知常驻存储。
 *
 * 为什么需要这个 store：`useNotifications` 只在通知页可见时挂载，而 HTTP/UIA 事件
 * 可能在岛收起时到达，必须有个常驻落点。本 store 只存非 toast 来源（wechat/feishu/ipc），
 * toast 仍走数据库 + `useNotifications` 轮询。
 *
 * 合并规则：`useNotifications.load()` 把数据库列表与本 store 的 `items` 按 id 合并，
 * 按 `createdAt` 倒序，再统一过 `isBlacklisted()`。
 */

import { create } from "zustand";
import type { NotificationItem } from "../types/notification";

interface IncomingState {
  items: NotificationItem[];
  /** 新增或覆盖更新一条（幂等：同 id 覆盖，刷新 createdAt） */
  upsert: (item: NotificationItem) => void;
  /** 按 id 移除（HTTP DELETE、ttl 到期、UIA 会话消失时调用） */
  remove: (id: number) => void;
  /** 清空所有（设置页关闭 HTTP 桥、或 UIA 全部禁用时调用） */
  clear: () => void;
}

export const useIncomingNotifications = create<IncomingState>((set) => ({
  items: [],

  upsert: (item) =>
    set((state) => {
      const idx = state.items.findIndex((it) => it.id === item.id);
      const next = [...state.items];
      if (idx >= 0) {
        next[idx] = item;
      } else {
        next.push(item);
      }
      return { items: next };
    }),

  remove: (id) =>
    set((state) => ({
      items: state.items.filter((it) => it.id !== id),
    })),

  clear: () => set({ items: [] }),
}));

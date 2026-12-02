import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { NotificationItem, RawNotificationItem } from '../types/notification';
import { fromRaw } from '../types/notification';
import { useIncomingNotifications } from '../stores/incomingNotifications';
import { sendNotificationUnchecked } from './notify';

/**
 * 系统通知只由主窗口发。
 *
 * 多显示器多选后每块屏一个岛窗口，都会收到同一个 `notifications://system-notify`
 * 广播；不拦的话每块屏各弹一次 Windows toast。
 */
function isPrimaryIslandWindow(): boolean {
  try {
    return getCurrentWindow().label === 'main';
  } catch {
    return true;
  }
}

/**
 * 把桥事件 payload 规整成前端 `NotificationItem`。
 *
 * ⚠️ 这里必须做映射：Rust 侧 `NotificationItem` 序列化出来是 **snake_case**
 * （`app_id` / `app_name` / `created_at` / `external_id`）。早先直接把 payload 当
 * camelCase 用，结果是 `appId` / `appName` / `createdAt` 全 undefined —— 提醒层应用名空白，
 * 通知列表 `isBlacklisted` 里的 `item.appId.toLowerCase()` 直接抛 TypeError。
 * React 19 在渲染期抛错且没有 error boundary 时会**卸载整棵树**，
 * 岛窗口就只剩一块透明空壳（用户看到的「灵动岛消失」）。
 *
 * 同时兼容已经映射过的 camelCase（以后前后端同形也不用改这里）。
 */
function normalizeBridgeItem(raw: unknown): NotificationItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<RawNotificationItem> & Partial<NotificationItem>;
  if (typeof r.id !== 'number' || !Number.isFinite(r.id)) return null;

  // 只要出现 snake_case 字段就走统一映射（fromRaw 内部字段全有兜底）
  if (typeof r.app_id === 'string' || typeof r.app_name === 'string' || typeof r.created_at === 'number') {
    return fromRaw(r as RawNotificationItem);
  }

  // 已经是 camelCase：仍补一次兜底，免得外部少字段时上层拿到 undefined
  const appId = typeof r.appId === 'string' && r.appId ? r.appId : 'ipc:bridge';
  return {
    id: r.id,
    appId,
    appName: typeof r.appName === 'string' && r.appName ? r.appName : appId,
    title: typeof r.title === 'string' ? r.title : '',
    body: typeof r.body === 'string' ? r.body : '',
    createdAt:
      typeof r.createdAt === 'number' && Number.isFinite(r.createdAt)
        ? r.createdAt
        : Math.floor(Date.now() / 1000),
    kind: typeof r.kind === 'string' && r.kind ? r.kind : 'toast',
    source: 'ipc',
    externalId: typeof r.externalId === 'string' ? r.externalId : undefined,
    icon: typeof r.icon === 'string' && r.icon ? r.icon : undefined,
  };
}

/**
 * 监听 HTTP 回环桥事件，将外部推送的通知写入 incoming store
 *
 * 监听四个事件：
 * - `notifications://incoming`：新通知到达（返回新条目，供调用 showAlert）
 * - `notifications://system-notify`：请求体显式 `system_notification: true` 时，
 *   额外进 Windows 系统通知中心（不受「通知 → 发送通知」总开关限制）
 * - `notifications://updated`：幂等覆盖更新（不触发提醒）
 * - `notifications://withdrawn`：通知被撤回（DELETE 或 ttl 到期）
 *
 * @param onNew 新通知到达时的回调，用于触发 showAlert
 * @returns 取消订阅函数
 */
export function listenBridge(onNew?: (item: NotificationItem) => void): () => void {
  const unlisteners: Promise<() => void>[] = [];

  // 监听新通知到达
  unlisteners.push(
    listen<unknown>('notifications://incoming', (event) => {
      const item = normalizeBridgeItem(event.payload);
      if (!item) return;
      useIncomingNotifications.getState().upsert(item);
      // 新条目触发回调（Island.tsx 会调用 showAlert）
      onNew?.(item);
    })
  );

  // 监听幂等覆盖更新（同 id 条目被刷新，不触发提醒）
  unlisteners.push(
    listen<unknown>('notifications://updated', (event) => {
      const item = normalizeBridgeItem(event.payload);
      if (!item) return;
      useIncomingNotifications.getState().upsert(item);
    })
  );

  // 系统通知：后端只在请求显式 `system_notification: true` 时才 emit 这个事件。
  // 这里用 `sendNotificationUnchecked()`：它是调用方点名要的 toast，
  // 不再经过设置页「通知 → 发送通知」总开关。
  unlisteners.push(
    listen<{ title?: unknown; body?: unknown }>('notifications://system-notify', (event) => {
      if (!isPrimaryIslandWindow()) return;
      const title = typeof event.payload?.title === 'string' ? event.payload.title : '';
      if (!title.trim()) return;
      const body = typeof event.payload?.body === 'string' ? event.payload.body : undefined;
      void sendNotificationUnchecked({ title, body });
    })
  );

  // 监听通知撤回
  unlisteners.push(
    listen<{ id: number }>('notifications://withdrawn', (event) => {
      const id = event.payload?.id;
      if (typeof id === 'number') useIncomingNotifications.getState().remove(id);
    })
  );

  // 返回取消订阅函数
  return () => {
    unlisteners.forEach((unlistener) => {
      unlistener.then((fn) => fn());
    });
  };
}

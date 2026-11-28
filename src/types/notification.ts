/**
 * 系统通知的数据模型 —— 与 Rust 侧 `notifications::NotificationItem` 字段一一对应。
 */

/** 通知来源：toast = Windows 系统通知，wechat/feishu = UIA 读取，ipc = HTTP 回环 */
export type NotificationSource = "toast" | "wechat" | "feishu" | "ipc";

export interface NotificationItem {
  /** `Notification.Id` */
  id: number;
  /** `NotificationHandler.PrimaryId` 原文（包标识 / 文件路径 / 含 `!` 的复合串） */
  appId: string;
  /** Rust 侧推导出的显示名（取不到时等于 appId） */
  appName: string;
  /** 第 1 个非空 `<text>` */
  title: string;
  /** 其余 `<text>` 用 `\n` 连接（可能为空串） */
  body: string;
  /** Unix 秒 */
  createdAt: number;
  /** "toast" */
  kind: string;
  /** 来源标识，缺省为 "toast"（向后兼容旧数据） */
  source: NotificationSource;
  /** 外部来源的原始 id（UIA 会话 id、HTTP 幂等键等），系统通知为 undefined */
  externalId?: string;
  /**
   * 可选图标（data URL，`data:image/png;base64,…`）。
   * 只有 HTTP 回环桥会带；提醒里画在蓝色竖线左侧。系统通知没有图标。
   */
  icon?: string;
}

/** Rust 侧 serde 用 snake_case，这里做一次映射，避免上层到处写 snake_case */
export interface RawNotificationItem {
  id: number;
  app_id: string;
  app_name: string;
  title: string;
  body: string;
  created_at: number;
  kind: string;
  source?: string;
  external_id?: string;
  /** 可选图标（data URL），仅 HTTP 回环桥会带 */
  icon?: string;
}

const VALID_SOURCES = new Set(["toast", "wechat", "feishu", "ipc"]);

export function fromRaw(raw: RawNotificationItem): NotificationItem {
  const source = raw.source && VALID_SOURCES.has(raw.source) ? raw.source : "toast";
  return {
    id: raw.id,
    appId: raw.app_id ?? "",
    appName: raw.app_name || raw.app_id || "未知应用",
    title: raw.title ?? "",
    body: raw.body ?? "",
    createdAt: raw.created_at ?? 0,
    kind: raw.kind ?? "toast",
    source: source as NotificationSource,
    externalId: raw.external_id ?? undefined,
    icon: raw.icon ?? undefined,
  };
}

/**
 * 黑名单匹配 —— 忽略大小写 + 子串匹配（与音乐白名单同口径）。
 *
 * 匹配 `appId`（写入黑名单的值）**或** `appName`（用户看到的显示名）任一命中即屏蔽。
 * 理由：用户点"不再显示该应用"时写入的是 appId，但他在设置页里可能想手输
 * "QQ" 这种显示名；两个都认最符合直觉，也覆盖"同一应用换了上报标识"的情况。
 *
 * 黑名单为空 = 不过滤（默认全读，见 Temp/plans/notifications-plan.md §3.6）。
 */
export function isBlacklisted(item: NotificationItem, blacklist: string[]): boolean {
  if (blacklist.length === 0) return false;
  // 兜底：任何来源（尤其 HTTP 桥、以及没有 source 的旧数据）字段缺失时都不能抛。
  // 这里一旦抛 TypeError，React 19 渲染期无 boundary → 卸载整棵树，岛会变成透明空窗口。
  const appId = (item.appId ?? "").toLowerCase();
  const appName = (item.appName ?? "").toLowerCase();
  return blacklist.some((entry) => {
    const needle = entry.trim().toLowerCase();
    if (!needle) return false;
    return appId.includes(needle) || appName.includes(needle);
  });
}

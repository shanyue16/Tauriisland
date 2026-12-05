/**
 * 订阅日程的同步层：拉取 → 解析 → 生成带前缀的 uid → 落盘/清理。
 *
 * uid 前缀（`icsurl<hash>:`）是这套东西的关键：
 * - 同一个链接重复同步必须命中同一批事件（upsert 按 uid 比对），否则每次都会新增一份；
 * - 两个不同链接里出现相同 UID（很常见：导出再导入同一份日历）时不能互相覆盖；
 * - 远端删掉某条日程时，只能删「这份订阅上次带来、这次没有」的那些，
 *   不能碰用户手动建的，也不能碰别的订阅。
 */
import { parseIcs } from "./ics";
import { fetchIcsUrl, type IcsFetchFailure } from "./icsUrl";
import { fetchCalDavCalendar, type CalDavAuth, type CalDavFailure } from "./caldav";
import { useScheduleStore } from "../stores/schedule";
import type { CalendarEvent } from "../types/schedule";

export type IcsPullFailure =
  | IcsFetchFailure
  | { kind: "empty" }
  /** CalDAV：账号密码不对 */
  | { kind: "unauthorized" }
  /** CalDAV：本机解不开保存的密码（换了 Windows 账户/机器），要重新填一次 */
  | { kind: "credentials" }
  /** CalDAV：这个地址不是 CalDAV 服务，或者账号下没有日历 */
  | { kind: "not-caldav" };

export interface IcsPullOk {
  ok: true;
  url: string;
  /** X-WR-CALNAME，缺省为空 */
  name: string;
  events: CalendarEvent[];
  uids: string[];
  added: number;
  updated: number;
  /** 远端已不存在、本地要删掉的条数（只计数，真正删除在 apply 里做） */
  removed: number;
  staleUids: string[];
  warnings: string[];
  total: number;
}

export type IcsPullResult = IcsPullOk | { ok: false; failure: IcsPullFailure };

/** 稳定的短哈希（FNV-1a → base36），只用来做 uid 前缀，不需要密码学强度 */
function hashKey(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function subscriptionUidPrefix(url: string): string {
  return `icsurl${hashKey(url)}:`;
}

/** 读日历自带的 X-WR-CALNAME（Google/飞书/Nextcloud 导出都带），没有就用域名 */
function readCalendarName(text: string, url: string): string {
  const unfolded = text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
  const match = /^X-WR-CALNAME:(.*)$/im.exec(unfolded);
  const raw = match?.[1]?.trim();
  if (raw) return raw.replace(/\\,/g, ",").replace(/\\n/gi, " ");
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * 把一段 iCalendar 文本整理成「这次会带来什么」；不写盘。
 *
 * .ics 链接与 CalDAV 的差别只在怎么拿到文本，拿到之后的新增/更新/删除算法
 * 必须只有一份，否则两条入口的幂等行为迟早会漂移。
 */
function buildPull(input: {
  text: string;
  url: string;
  previousUids: string[];
  fallbackName?: string;
}): IcsPullResult {
  const parsed = parseIcs(input.text);
  if (parsed.events.length === 0) return { ok: false, failure: { kind: "empty" } };

  const prefix = subscriptionUidPrefix(input.url);
  const events: CalendarEvent[] = parsed.events.map((event) => ({
    ...event,
    // 缺 UID 的事件在 ics.ts 里已按内容生成稳定键，这里直接带上前缀
    uid: `${prefix}${event.uid ?? event.id}`,
    source: "ics",
  }));

  const uids = events.map((event) => event.uid as string);
  const existingUids = new Set(
    useScheduleStore
      .getState()
      .events.map((event) => event.uid)
      .filter((uid): uid is string => typeof uid === "string")
  );
  const incoming = new Set(uids);
  const added = uids.filter((uid) => !existingUids.has(uid)).length;
  const updated = uids.length - added;
  const staleUids = input.previousUids.filter((uid) => !incoming.has(uid));

  return {
    ok: true,
    url: input.url,
    name: input.fallbackName?.trim() || readCalendarName(input.text, input.url),
    events,
    uids,
    added,
    updated,
    removed: staleUids.length,
    staleUids,
    warnings: parsed.warnings,
    total: parsed.stats.vevents,
  };
}

/**
 * 拉取并解析一份订阅，返回「这次会带来什么」；不写盘。
 *
 * 手动导入走预览（用户确认后才落盘），自动同步直接 apply —— 两条路径共用这里，
 * 保证「新增/更新/删除」的算法只有一份。
 */
export async function pullIcsSubscription(input: {
  url: string;
  previousUids: string[];
  /** 已知的日历名（CalDAV 的 REPORT 不返回 displayname，由发现阶段带进来） */
  name?: string;
}): Promise<IcsPullResult> {
  const fetched = await fetchIcsUrl(input.url);
  if (!fetched.ok) return { ok: false, failure: fetched.failure };
  return buildPull({
    text: fetched.text,
    url: fetched.url,
    previousUids: input.previousUids,
    fallbackName: input.name,
  });
}

function calDavFailure(failure: CalDavFailure): IcsPullFailure {
  switch (failure.kind) {
    case "empty":
      return { kind: "empty" };
    case "unauthorized":
      return { kind: "unauthorized" };
    case "not-caldav":
      return { kind: "not-caldav" };
    default:
      return failure;
  }
}

/** CalDAV 订阅的拉取：REPORT 拿事件，其余（uid 前缀、差集、预览）与 .ics 完全相同 */
export async function pullCalDavSubscription(input: {
  url: string;
  auth: CalDavAuth;
  previousUids: string[];
  name?: string;
}): Promise<IcsPullResult> {
  const fetched = await fetchCalDavCalendar({ url: input.url, auth: input.auth });
  if (!fetched.ok) return { ok: false, failure: calDavFailure(fetched.failure) };
  return buildPull({
    text: fetched.text,
    // uid 前缀必须挂在「用户导入的那个日历集合 URL」上，而不是服务端重写后的地址，
    // 否则同一份日历因为一次重定向就会换一套 uid，重复导入变成大批新增。
    url: input.url,
    previousUids: input.previousUids,
    fallbackName: input.name,
  });
}

export interface IcsApplyResult {
  added: number;
  updated: number;
  removed: number;
}

/** 落盘：先 upsert 新的一批，再清掉远端已删除的（顺序反了会误删刚更新的事件） */
export function applyIcsPull(pull: IcsPullOk): IcsApplyResult {
  const store = useScheduleStore.getState();
  const { added, updated } = store.upsertImported(pull.events);
  const removed = store.removeImportedByUid(pull.staleUids);
  return { added, updated, removed };
}

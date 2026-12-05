/**
 * CalDAV 发现与拉取。
 *
 * CalDAV 和 .ics 链接的区别只在「怎么问」：.ics 是一次 GET 拿整份日历；
 * CalDAV 要先 PROPFIND 找用户的 calendar-home，再 PROPFIND 列出日历集合，
 * 最后 REPORT（calendar-query）按时间范围取事件。取回来的仍是 iCalendar 文本，
 * 所以解析、uid 前缀、预览、落盘全部复用 ics 那一套 —— 两条导入路径的行为不会漂移。
 *
 * 认证只用 HTTP Basic（Nextcloud / Radicale / iCloud / Fastmail / Feishu 都支持）；
 * 凭据由调用方保存，这里不落盘。
 *
 * ⚠️ 请求必须走 Rust 侧的 `caldav_request`（见 src-tauri/src/caldav.rs），不能用
 * `plugin-http`：后者会给每个请求强加 `Origin` 头，Feishu 的 CalDAV 网关见到
 * `Origin` 直接回 403（去掉就是 207），而 `Origin` 是 fetch 的 forbidden header，
 * 前端改不了也删不掉。
 */
import { invoke } from "@tauri-apps/api/core";
import { normalizeIcsUrl } from "./icsUrl";

export interface CalDavAuth {
  username: string;
  /**
   * DPAPI 加密后的密码（base64，由 Rust 侧 `dpapi_protect` 生成）。
   * 明文只在「用户刚输入、还没加密」的那一瞬存在，订阅表里永远只存密文。
   */
  secret: string;
}

export interface CalDavCalendar {
  /** scope 里的绝对 URL */
  url: string;
  name: string;
  /** Apple 的 calendar-color（#rrggbb 或 #rrggbbaa），没有则 null */
  color: string | null;
}

export type CalDavFailure =
  | { kind: "bad-url" }
  | { kind: "unauthorized" }
  /** 本机解不开这段密文（换 Windows 账户/换机器后才会出现） */
  | { kind: "credentials" }
  | { kind: "not-caldav" }
  | { kind: "timeout" }
  | { kind: "http"; status: number }
  | { kind: "network" }
  | { kind: "empty" };

export type CalDavResult<T> = ({ ok: true } & T) | { ok: false; failure: CalDavFailure };

/** 最近半年 ~ 未来一年，订阅日历常见的用途范围；更远的按需再调 */
const PAST_DAYS = 180;
const FUTURE_DAYS = 365;

/** 解密后的明文在内存里最多留 60 秒（够覆盖一次导入/同步的全部请求） */
const SECRET_CACHE_MS = 60_000;
const secretCache = new Map<string, { value: string; expiresAt: number }>();

const PRINCIPAL_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:current-user-principal/>
    <c:calendar-home-set/>
  </d:prop>
</d:propfind>`;

const HOME_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <c:calendar-home-set/>
  </d:prop>
</d:propfind>`;

const CALENDARS_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ical="http://apple.com/ns/ical/">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
    <ical:calendar-color/>
  </d:prop>
</d:propfind>`;

function reportBody(startIso: string, endIso: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${startIso}" end="${endIso}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;
}

/**
 * 把明文密码变成可落盘的密文（DPAPI，当前 Windows 用户作用域）。
 *
 * 一次拉取要发好几次请求（discover 三次 PROPFIND + 一次 REPORT + N 次
 * calendar-multiget），每次解密都要过一遍系统调用，所以解密结果在内存里缓存
 * 一段时间：60 秒足够覆盖一次导入/同步，也不至于把明文长期留在内存里。
 */
export async function encryptPassword(plain: string): Promise<string> {
  const token = await invoke<string>("dpapi_protect", { secret: plain });
  if (token) secretCache.set(token, { value: plain, expiresAt: Date.now() + SECRET_CACHE_MS });
  return token;
}

async function decryptSecret(secret: string): Promise<string> {
  if (!secret) throw new Error("credentials: empty secret");
  const cached = secretCache.get(secret);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = await invoke<string>("dpapi_unprotect", { token: secret });
  secretCache.set(secret, { value, expiresAt: Date.now() + SECRET_CACHE_MS });
  return value;
}

async function basicAuthHeader(auth: CalDavAuth): Promise<string> {
  const password = await decryptSecret(auth.secret);
  const bytes = new TextEncoder().encode(`${auth.username}:${password}`);
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return `Basic ${btoa(binary)}`;
}

/** iCalendar 的 UTC 时间戳：20261203T000000Z */
function icsStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

type DavResponse = { status: number; text: string; url: string };

async function davRequest(
  url: string,
  init: { method: string; body?: string; depth: string; auth: CalDavAuth }
): Promise<DavResponse | { failure: CalDavFailure }> {
  let authorization: string;
  try {
    authorization = await basicAuthHeader(init.auth);
  } catch {
    // 密文解不开（换了 Windows 账户 / 换机器）：报「凭据不可用」，别报成网络错误
    return { failure: { kind: "credentials" } };
  }

  try {
    const result = await invoke<{ status: number; body: string; url: string }>(
      "caldav_request",
      {
        url,
        method: init.method,
        authorization,
        depth: init.depth,
        body: init.body ?? null,
      }
    );
    if (result.status === 401 || result.status === 403) {
      return { failure: { kind: "unauthorized" } };
    }
    // 207 Multi-Status 是 PROPFIND/REPORT 的正常返回；少数服务端回 200
    if (result.status !== 207 && result.status !== 200) {
      return { failure: { kind: "http", status: result.status } };
    }
    return { status: result.status, text: result.body, url: result.url || url };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("timeout")) return { failure: { kind: "timeout" } };
    return { failure: { kind: "network" } };
  }
}

function parseXml(text: string): Document | null {
  try {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    return doc.getElementsByTagName("parsererror").length > 0 ? null : doc;
  } catch {
    return null;
  }
}

/** 把 href（可能是相对路径）解析成绝对 URL；服务端偶尔给 host-relative */
function resolveHref(href: string, base: string): string | null {
  try {
    return new URL(href.trim(), base).toString();
  } catch {
    return null;
  }
}

/** 取某个响应块里第一个指定命名空间的子元素文本 */
function firstChildTextNS(node: Element, ns: string, local: string): string | null {
  const list = node.getElementsByTagNameNS(ns, local);
  const raw = list[0]?.textContent?.trim();
  return raw || null;
}

/** 从带命名空间的 href 列表里取第一个，并转成绝对 URL（parent 的命名空间要显式给） */
function firstHref(
  doc: Document,
  ns: string,
  parentLocalName: string,
  base: string
): string | null {
  const parents = doc.getElementsByTagNameNS(ns, parentLocalName);
  for (let i = 0; i < parents.length; i++) {
    const hrefs = parents[i].getElementsByTagNameNS("DAV:", "href");
    for (let j = 0; j < hrefs.length; j++) {
      const href = hrefs[j].textContent?.trim();
      if (!href) continue;
      const absolute = resolveHref(href, base);
      if (absolute) return absolute;
    }
  }
  return null;
}

function hasCalendarResourceType(response: Element): boolean {
  const types = response.getElementsByTagNameNS("DAV:", "resourcetype");
  for (let i = 0; i < types.length; i++) {
    if (types[i].getElementsByTagNameNS("urn:ietf:params:xml:ns:caldav", "calendar").length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * 发现账号下的日历集合。
 *
 * 查找顺序故意做成「先问根，再问 principal」：Nextcloud / Radicale 在根上就回
 * calendar-home-set；iCloud 只回 current-user-principal，得再问一次 principal。
 * 两条路都不通时最后退化成「把根当 calendar-home 深搜一层」。
 */
export async function discoverCalendars(input: {
  serverUrl: string;
  auth: CalDavAuth;
}): Promise<CalDavResult<{ calendars: CalDavCalendar[] }>> {
  const base = normalizeIcsUrl(input.serverUrl);
  if (!base) return { ok: false, failure: { kind: "bad-url" } };

  const root = await davRequest(base, {
    method: "PROPFIND",
    depth: "0",
    body: PRINCIPAL_BODY,
    auth: input.auth,
  });
  if ("failure" in root) return { ok: false, failure: root.failure };

  const rootDoc = parseXml(root.text);
  if (!rootDoc) return { ok: false, failure: { kind: "not-caldav" } };

  let home: string | null = firstHref(
    rootDoc,
    "urn:ietf:params:xml:ns:caldav",
    "calendar-home-set",
    root.url
  );
  if (!home) {
    const principal = firstHref(rootDoc, "DAV:", "current-user-principal", root.url);
    if (principal) {
      const principalRes = await davRequest(principal, {
        method: "PROPFIND",
        depth: "0",
        body: HOME_BODY,
        auth: input.auth,
      });
      if ("failure" in principalRes) return { ok: false, failure: principalRes.failure };
      const principalDoc = parseXml(principalRes.text);
      if (principalDoc) {
        home = firstHref(
          principalDoc,
          "urn:ietf:params:xml:ns:caldav",
          "calendar-home-set",
          principalRes.url
        );
      }
    }
  }

  const homeUrl = home ?? base;
  const listing = await davRequest(homeUrl, {
    method: "PROPFIND",
    depth: "1",
    body: CALENDARS_BODY,
    auth: input.auth,
  });
  if ("failure" in listing) return { ok: false, failure: listing.failure };

  const listingDoc = parseXml(listing.text);
  if (!listingDoc) return { ok: false, failure: { kind: "not-caldav" } };

  const responses = listingDoc.getElementsByTagNameNS("DAV:", "response");
  const calendars: CalDavCalendar[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < responses.length; i++) {
    const response = responses[i];
    if (!hasCalendarResourceType(response)) continue;
    const hrefs = response.getElementsByTagNameNS("DAV:", "href");
    const href = hrefs[0]?.textContent?.trim();
    if (!href) continue;
    const url = resolveHref(href, listing.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const color = firstChildTextNS(response, "http://apple.com/ns/ical/", "calendar-color");
    calendars.push({
      url,
      name: firstChildTextNS(response, "DAV:", "displayname") ?? url,
      color: color ? color.slice(0, 7) : null,
    });
  }

  if (calendars.length === 0) return { ok: false, failure: { kind: "not-caldav" } };
  return { ok: true, calendars };
}

/** 列出集合里所有 .ics 资源（有些服务端不支持 calendar-query 的时间过滤，用它兜底） */
const EVENT_LIST_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop><d:getetag/><d:getcontenttype/><d:resourcetype/></d:prop>
</d:propfind>`;

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 多资源读取：Feishu 这类服务端在 calendar-query 里只回 href，得再 multiget 一次拿正文 */
function multigetBody(hrefs: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
${hrefs.map((href) => `  <d:href>${escapeXml(href)}</d:href>`).join("\n")}
</c:calendar-multiget>`;
}

/** multiget 的 d:href 用路径形式最通用（部分服务端拒绝绝对 URL） */
function hrefPath(href: string): string {
  try {
    const url = new URL(href);
    return `${url.pathname}${url.search}`;
  } catch {
    return href;
  }
}

function calendarDataChunks(doc: Document): string[] {
  const data = doc.getElementsByTagNameNS("urn:ietf:params:xml:ns:caldav", "calendar-data");
  const chunks: string[] = [];
  for (let i = 0; i < data.length; i++) {
    const text = data[i].textContent;
    if (text && text.includes("BEGIN:VEVENT")) chunks.push(text);
  }
  return chunks;
}

function responseHrefs(doc: Document, base: string): string[] {
  const responses = doc.getElementsByTagNameNS("DAV:", "response");
  const hrefs: string[] = [];
  for (let i = 0; i < responses.length; i++) {
    const href = responses[i].getElementsByTagNameNS("DAV:", "href")[0]?.textContent?.trim();
    if (!href) continue;
    const absolute = resolveHref(href, base);
    if (absolute) hrefs.push(absolute);
  }
  return hrefs;
}

/**
 * 取一份日历集合里的事件。
 *
 * 两步走：先 REPORT calendar-query 按时间范围问「有哪些资源命中」，再对命中的
 * href 做 calendar-multiget 取正文。iCloud / Nextcloud 会在第一步就把
 * calendar-data 内联回来，那时不再发第二步；Feishu 只回 href（正文 404），
 * 必须走 multiget —— 直接 GET 那个 .ics 它会回 403。
 *
 * 返回的是把多个 calendar-data 拼起来的 iCalendar 文本：parseIcs 只认 VEVENT
 * 块，多包几个 VCALENDAR 不受影响。
 */
export async function fetchCalDavCalendar(input: {
  url: string;
  auth: CalDavAuth;
}): Promise<CalDavResult<{ text: string; url: string }>> {
  const now = Date.now();
  const start = icsStamp(new Date(now - PAST_DAYS * 86_400_000));
  const end = icsStamp(new Date(now + FUTURE_DAYS * 86_400_000));

  const query = await davRequest(input.url, {
    method: "REPORT",
    depth: "1",
    body: reportBody(start, end),
    auth: input.auth,
  });
  if ("failure" in query) return { ok: false, failure: query.failure };

  const queryDoc = parseXml(query.text);
  const inline = queryDoc ? calendarDataChunks(queryDoc) : [];
  if (inline.length > 0) return { ok: true, text: inline.join("\r\n"), url: query.url };

  let hrefs = queryDoc ? responseHrefs(queryDoc, query.url) : [];

  // 服务端不认 calendar-query：退化成「列出集合里所有 .ics」
  if (hrefs.length === 0) {
    const listing = await davRequest(input.url, {
      method: "PROPFIND",
      depth: "1",
      body: EVENT_LIST_BODY,
      auth: input.auth,
    });
    if ("failure" in listing) return { ok: false, failure: listing.failure };
    const listingDoc = parseXml(listing.text);
    hrefs = listingDoc ? responseHrefs(listingDoc, listing.url) : [];
    hrefs = hrefs.filter((href) => /\.ics(\?|$)/i.test(href));
  }

  if (hrefs.length === 0) return { ok: false, failure: { kind: "empty" } };

  const chunks: string[] = [];
  const BATCH = 50;
  for (let i = 0; i < hrefs.length; i += BATCH) {
    const batch = hrefs.slice(i, i + BATCH).map(hrefPath);
    const multi = await davRequest(input.url, {
      method: "REPORT",
      depth: "1",
      body: multigetBody(batch),
      auth: input.auth,
    });
    if ("failure" in multi) {
      // 有部分正文就已经能用了；一条都没有才算失败
      if (chunks.length > 0) break;
      return { ok: false, failure: multi.failure };
    }
    const multiDoc = parseXml(multi.text);
    if (multiDoc) chunks.push(...calendarDataChunks(multiDoc));
  }

  if (chunks.length === 0) return { ok: false, failure: { kind: "empty" } };
  return { ok: true, text: chunks.join("\r\n"), url: query.url };
}

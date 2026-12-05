/**
 * 从链接拉一个 .ics（iCalendar 订阅源）。
 *
 * 为什么必须用 plugin-http 的 fetch 而不是全局 fetch：WebView2 里全局 fetch
 * 会走页面同源策略，跨域日历源直接被 CORS 拦死；plugin-http 走 Rust 侧，
 * 不受 CORS 约束，但要在 capabilities/default.json 的 http 作用域里放行域名。
 *
 * 这里只负责「拿到文本」，解析与落盘交给 ics.ts / sync 层 —— 这样 URL 导入
 * 与文件导入共用同一套解析与预览逻辑，两条入口的行为不会漂移。
 */
import { fetch } from "@tauri-apps/plugin-http";

export type IcsFetchFailure =
  | { kind: "bad-url" }
  | { kind: "timeout" }
  | { kind: "http"; status: number }
  | { kind: "network" }
  | { kind: "not-ics" };

export type IcsFetchResult =
  | { ok: true; text: string; url: string }
  | { ok: false; failure: IcsFetchFailure };

/** 订阅源常是静态文件/生成接口，十几秒还没回来基本就是不通 */
const FETCH_TIMEOUT_MS = 12_000;

/**
 * 规范化用户输入的链接：
 * - `webcal://` / `webcals://` 是日历订阅的惯用协议，实质就是 https；
 * - 没写协议时按 https 补全（用户习惯直接粘 `example.com/a.ics`）；
 * - 只接受 http(s)，其余返回 null。
 */
export function normalizeIcsUrl(input: string): string | null {
  let raw = input.trim();
  if (!raw) return null;
  if (/^webcal:\/\//i.test(raw)) raw = raw.replace(/^webcal:\/\//i, "https://");
  else if (/^webcals:\/\//i.test(raw)) raw = raw.replace(/^webcals:\/\//i, "https://");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** 判定响应体是不是 iCalendar：只认 VCALENDAR 头，避免把登录页/404 页面当日历解析 */
export function looksLikeIcs(text: string): boolean {
  const head = text.slice(0, 4096).toUpperCase();
  return head.includes("BEGIN:VCALENDAR");
}

export async function fetchIcsUrl(input: string): Promise<IcsFetchResult> {
  const url = normalizeIcsUrl(input);
  if (!url) return { ok: false, failure: { kind: "bad-url" } };

  let timer: number | null = null;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = window.setTimeout(() => resolve("timeout"), FETCH_TIMEOUT_MS);
  });

  try {
    const response = await Promise.race([
      fetch(url, { method: "GET", headers: { Accept: "text/calendar, text/plain, */*" } }),
      timeout,
    ]);
    if (response === "timeout") return { ok: false, failure: { kind: "timeout" } };
    if (!response.ok) {
      return { ok: false, failure: { kind: "http", status: response.status } };
    }
    const text = await response.text();
    if (!looksLikeIcs(text)) return { ok: false, failure: { kind: "not-ics" } };
    return { ok: true, text, url };
  } catch {
    return { ok: false, failure: { kind: "network" } };
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

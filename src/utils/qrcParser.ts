/**
 * QRC（QQ 音乐逐字歌词）解析。
 *
 * QRC 是 QQ 音乐的原生逐字格式，正文每行形如：
 *
 *     [行起点ms,行时长ms]词(相对行起点ms,时长ms)词(相对行起点ms,时长ms)…
 *
 * 头部是 `[ti:…]` / `[ar:…]` / `[offset:0]` 这类标签，正文行才带两个时间数字。
 * 另外 QQ 有的曲目会把整段以 Base64 或 `<LyricContent><![CDATA[…]]>` 包一层，
 * 这里统一先剥壳再解析。
 *
 * 与 LRC 的区别：每个切片自带起止时间，所以可以直接当卡拉OK时间轴用，
 * 不需要 lyricSweep 那种「按时长均摊」的合成。
 */

import type { LyricLine, LyricWord } from "../types/lyrics";
import { b64ToUtf8 } from "./base64";

/** `[起点,时长]正文` */
const QRC_LINE_RE = /^\[(\d+)\s*,\s*(\d+)\]\s*(.*)$/;
/** `词(起点,时长)` —— 正文里的每个切片 */
const QRC_WORD_RE = /([^()]*?)\(\s*(\d+)\s*,\s*(\d+)\s*\)/g;
/** QRC 的富文本标记：`<0,300,0>` 这类注音/逐字标记，不参与显示 */
const QRC_MARKER_RE = /<\s*\d+(?:\s*,\s*\d+){1,2}\s*>/g;
/** 头部 offset（毫秒）；正数表示整体往后推 */
const QRC_OFFSET_RE = /^\[offset:\s*(-?\d+)\s*\]$/i;

/** 去掉富文本标记与空字符，但保留词之间的空格（英文断词要靠它） */
function cleanSegment(raw: string): string {
  return raw.replace(QRC_MARKER_RE, "").replace(/\u0000/g, "").replace(/\r/g, "");
}

/** Base64 剥壳：只在「看起来不像歌词文本」时才尝试，避免把正文误当 Base64 */
function tryBase64(text: string): string {
  if (!/^[A-Za-z0-9+/=\s]+$/.test(text)) return "";
  try {
    const decoded = b64ToUtf8(text.replace(/\s+/g, ""));
    return decoded.includes("[") || decoded.includes("(") ? decoded : "";
  } catch {
    return "";
  }
}

/** 剥掉 XML / CDATA / Base64 外壳，返回纯 QRC 文本 */
export function unwrapQrcPayload(raw: string): string {
  let text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return "";

  const cdata =
    /<LyricContent>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/LyricContent>/i.exec(text) ??
    /<!\[CDATA\[([\s\S]*?)\]\]>/i.exec(text);
  if (cdata) {
    text = cdata[1];
  } else if (text.startsWith("<")) {
    // 裸 XML（<QrcInfos>…）：正文通常已经是纯文本，去掉标签即可
    text = text.replace(/<[^>]*>/g, "");
  }

  text = text.trim();
  if (!text.includes("[")) {
    const decoded = tryBase64(text);
    if (decoded) text = decoded.trim();
  }
  return text;
}

/** 这段文本是否长得像 QRC（而不是普通 LRC） */
export function looksLikeQrc(raw: string): boolean {
  const text = unwrapQrcPayload(raw);
  return text.includes("[") && /^\[\d+\s*,\s*\d+\]/m.test(text);
}

/**
 * 解析 QRC 文本 → LyricLine[]（带 words）。
 *
 * 解析不出任何「行 + 时间」时返回空数组，调用方据此回退到 LRC。
 */
export function parseQrc(payload: string): LyricLine[] {
  const text = unwrapQrcPayload(payload);
  if (!text) return [];

  let offset = 0;
  const lines: LyricLine[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const offsetMatch = QRC_OFFSET_RE.exec(line);
    if (offsetMatch) {
      const value = Number(offsetMatch[1]);
      if (Number.isFinite(value)) offset = value;
      continue;
    }

    const head = QRC_LINE_RE.exec(line);
    if (!head) continue;

    const lineStart = Number(head[1]) + offset;
    const lineDuration = Number(head[2]);
    const body = head[3] ?? "";

    const words: LyricWord[] = [];
    QRC_WORD_RE.lastIndex = 0;
    let matched: RegExpExecArray | null;
    while ((matched = QRC_WORD_RE.exec(body)) !== null) {
      const segment = cleanSegment(matched[1]);
      if (!segment) continue;
      const start = lineStart + Number(matched[2]);
      const duration = Number(matched[3]);
      words.push({ text: segment, start_ms: start, end_ms: start + (Number.isFinite(duration) ? duration : 0) });
    }

    // 行文本取「剥掉标记与时间戳后的全文」，逐字片段只用于时间：
    // 用片段拼文本会丢掉最后一段之后没带时间戳的尾巴（句末少字）。
    const plain = cleanSegment(body.replace(QRC_WORD_RE, "$1"));
    const lineText = plain.trim();
    if (!lineText) continue;

    const endMs =
      words.length > 0
        ? Math.max(...words.map((w) => w.end_ms), lineStart)
        : lineStart + (Number.isFinite(lineDuration) ? Math.max(lineDuration, 0) : 0);

    const entry: LyricLine = { time_ms: lineStart, text: lineText, end_ms: endMs };
    if (words.length > 0) entry.words = words;
    lines.push(entry);
  }

  // QQ 偶发同一时间戳的重复行，按「时间 + 文本」去重
  const seen = new Set<string>();
  const unique = lines.filter((l) => {
    const key = `${l.time_ms}|${l.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return unique.sort((a, b) => a.time_ms - b.time_ms);
}

/**
 * 判定一份歌词是否真的是「原生逐字」：
 * 至少 `minRatio` 比例的行带 2 段以上 words（单段 words 等于整行，没有逐字意义）。
 */
export function hasNativeWordTimings(lines: LyricLine[], minRatio = 0.5): boolean {
  if (lines.length === 0) return false;
  const withWords = lines.filter((l) => (l.words?.length ?? 0) > 1).length;
  if (withWords < 2) return false;
  return withWords / lines.length >= minRatio;
}

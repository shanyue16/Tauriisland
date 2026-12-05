/**
 * YRC（网易云音乐逐字歌词）解析。
 *
 * 正文每行形如：
 *
 *     [行起点ms,行时长ms]切片(时间,时长[,0])切片(时间,时长[,0])…
 *
 * 时间可能是绝对毫秒，也可能是相对行起点的偏移（两种数据都见过），
 * 交给 `buildLineWords` 判。解析失败的行走行级回退（渲染层再合成）。
 *
 * 网易云 `yrc.lyric` 另一个常见形态是 enhanced-LRC（`[00:12.34]<00:12.34>词`），
 * 那种由 `parseSyncedLrc` 处理；这里只认「每行带 [start,dur] 头」的逐字格式。
 */

import type { LyricLine } from "../types/lyrics";
import { buildLineWords, type RawWordSegment } from "./wordTiming";

const YRC_LINE_RE = /^\[(\d+)\s*,\s*(\d+)\]\s*(.*)$/;
/** `词(时间,时长)` 或 `词(时间,时长,0)` */
const YRC_SEG_RE = /([^()]*?)\(\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*-?\d+\s*)?\)/g;

export function parseYrc(text: string): LyricLine[] {
  const source = text.replace(/^\uFEFF/, "");
  if (!source.includes("]")) return [];

  const lines: LyricLine[] = [];

  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const head = YRC_LINE_RE.exec(line);
    if (!head) continue;

    const lineStart = Number(head[1]);
    const lineDuration = Number(head[2]);
    const body = head[3] ?? "";

    const segments: RawWordSegment[] = [];
    YRC_SEG_RE.lastIndex = 0;
    let matched: RegExpExecArray | null;
    while ((matched = YRC_SEG_RE.exec(body)) !== null) {
      const chunk = matched[1].replace(/\u0000/g, "");
      if (!chunk) continue;
      segments.push({ text: chunk, start: Number(matched[2]), duration: Number(matched[3]) });
    }

    // 行文本取「剥掉时间戳后的全文」，切片只用于时间：用切片拼文本会丢掉
    // 最后一段后面没带时间戳的尾巴（句末少字）。缺的部分由渲染层按全文补齐。
    const plain = body.replace(YRC_SEG_RE, "$1").replace(/\u0000/g, "").trim();
    const lineText = plain;
    if (!lineText) continue;

    const words = buildLineWords(segments, lineStart, lineDuration);
    const endMs =
      words && words.length > 0
        ? words[words.length - 1].end_ms
        : lineStart + (Number.isFinite(lineDuration) ? Math.max(lineDuration, 0) : 0);

    const entry: LyricLine = { time_ms: lineStart, text: lineText, end_ms: endMs };
    if (words && words.length > 0) entry.words = words;
    lines.push(entry);
  }

  const seen = new Set<string>();
  const unique = lines.filter((l) => {
    const key = `${l.time_ms}|${l.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return unique.sort((a, b) => a.time_ms - b.time_ms);
}

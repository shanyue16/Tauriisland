/**
 * 逐字歌词通用的「把切片时间贴到行上」工具。
 *
 * YRC（网易云）和 KRC（酷狗）的切片时间都有两种历史写法：
 * 一种是**绝对时间**（切片起点 = 歌曲内毫秒），一种是**相对行起点**。
 * 同一个平台不同曲目/不同年份的数据两种都出现过，所以这里不做假设：
 * 先按绝对解释校验（单调、落在本行内），不合格再按相对解释校验，
 * 两种都不像就返回 null —— 行级回退比显示错乱更好。
 */

import type { LyricWord } from "../types/lyrics";

/** 解析出来的一段原文（还没贴到行上） */
export interface RawWordSegment {
  text: string;
  /** 原始时间值：可能是绝对毫秒，也可能是相对行起点的偏移 */
  start: number;
  duration: number;
}

/** 允许的头尾误差（毫秒）：行起点可能比首个切片早/晚一点点 */
const HEAD_SLACK_MS = 300;
/** 行时长偶尔比最后一个切片的结束时间短，留些余量 */
const TAIL_SLACK_MS = 1500;

function materialize(segments: RawWordSegment[], lineStart: number, absolute: boolean): LyricWord[] {
  return segments.map((seg) => {
    const start = absolute ? seg.start : lineStart + seg.start;
    return { text: seg.text, start_ms: start, end_ms: start + Math.max(seg.duration, 0) };
  });
}

/** 这套时间是否合理：单调、落在本行范围内、至少跨过一段时间 */
function isPlausible(words: LyricWord[], lineStart: number, lineDuration: number): boolean {
  if (words.length === 0) return false;
  let previous = -Infinity;
  for (const word of words) {
    if (word.end_ms < word.start_ms) return false;
    if (word.start_ms < previous) return false;
    previous = word.start_ms;
  }
  const first = words[0].start_ms;
  const last = words[words.length - 1].end_ms;
  if (first < lineStart - HEAD_SLACK_MS) return false;
  if (first > lineStart + Math.max(lineDuration, 0) + TAIL_SLACK_MS) return false;
  if (lineDuration > 0 && last > lineStart + lineDuration + TAIL_SLACK_MS) return false;
  return last > first;
}

/**
 * 把一行的切片挂到该行上，返回带绝对时间的 words。
 * 无法判断时间基准（或两种解释都不合理）时返回 null，调用方退化为整行歌词。
 */
export function buildLineWords(
  segments: RawWordSegment[],
  lineStart: number,
  lineDuration: number
): LyricWord[] | null {
  if (segments.length === 0) return null;

  const absolute = materialize(segments, lineStart, true);
  if (isPlausible(absolute, lineStart, lineDuration)) return absolute;

  const relative = materialize(segments, lineStart, false);
  if (isPlausible(relative, lineStart, lineDuration)) return relative;

  return null;
}

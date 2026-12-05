import type { LyricLine, LyricWord } from "../types/lyrics";

/**
 * 「假逐字」时间轴 —— 给只有行级时间轴的歌词源（网易云 / QQ / 酷狗 / lrclib）
 * 造一份逐字片段，让它们也有和本地逐字源一样的扫字动画。
 *
 * 依据来自实测反馈：本地歌词接口（Folia，自带 words）扫字像进度条一样推进；
 * 其他源只有整行时间，只能按「字符数占比」把一段时长摊到每个字上。
 * 拆分规则（为了让扫字看起来像在念，而不是按字节乱跳）：
 * - CJK 汉字 / 假名 / 谚文：一字一段；
 * - 拉丁字母、数字：一个词一段（不会把一个 word 从中间劈开），权重 = 字母数；
 * - CJK 标点：并进前一段（不然逗号句号处会莫名停顿一拍）。
 */

interface Token {
  text: string;
  weight: number;
}

const CJK_LETTER =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\u31f0-\u31ff]/;
// 中文/日文标点、全角符号：并到前一段里
const CJK_PUNCT =
  /[，。！？、；：…—～·「」『』（）《》〈〉【】〔〕“”‘’〈〉·]+$/;

/** 把一段拉丁文字按「词 + 尾随空格」切段，拼接后与原文完全一致。 */
function pushLatin(buffer: string, out: Token[]) {
  if (!buffer) return;
  const parts = buffer.match(/[^\s]+[\s]*|\s+/g) ?? [buffer];
  for (const part of parts) {
    const letters = part.replace(/\s+/g, "").length;
    if (letters === 0) {
      // 纯空白：并进前一段，保持拼接顺序与原文一致
      if (out.length > 0) out[out.length - 1].text += part;
      else out.push({ text: part, weight: 1 });
      continue;
    }
    out.push({ text: part, weight: letters });
  }
}

export function tokenizeLine(text: string): Token[] {
  const out: Token[] = [];
  let latin = "";
  for (const ch of text) {
    if (CJK_LETTER.test(ch)) {
      pushLatin(latin, out);
      latin = "";
      out.push({ text: ch, weight: 1 });
      continue;
    }
    if (CJK_PUNCT.test(ch)) {
      // 标点：先收掉拉丁词，再挂到前一段（没有前一段就自成一段）
      pushLatin(latin, out);
      latin = "";
      if (out.length > 0) out[out.length - 1].text += ch;
      else out.push({ text: ch, weight: 1 });
      continue;
    }
    latin += ch;
  }
  pushLatin(latin, out);
  return out;
}

/** 没有行尾时间时，按「字多念得久」估一个长度（900ms – 4.5s）。 */
export function estimateLineMs(text: string): number {
  const letters = text.replace(/\s+/g, "").length;
  return Math.min(4500, Math.max(900, 700 + letters * 230));
}

/**
 * 把一行按字符权重摊到 [startMs, endMs]，产出逐字片段。
 * 保证：时间轴单调不减、首段从 startMs 起、末段止于 endMs、每段至少 1ms。
 */
export function synthesizeWords(
  text: string,
  startMs: number,
  endMs: number
): LyricWord[] {
  const tokens = tokenizeLine(text);
  if (tokens.length === 0) return [];

  const span = Math.max(0, endMs - startMs);
  const total = tokens.reduce((sum, token) => sum + token.weight, 0) || tokens.length;

  const words: LyricWord[] = [];
  let consumed = 0;
  let cursor = startMs;
  tokens.forEach((token, index) => {
    consumed += token.weight;
    const isLast = index === tokens.length - 1;
    const rawEnd = startMs + Math.round((span * consumed) / total);
    const end = isLast ? Math.max(cursor + 1, endMs) : Math.min(rawEnd, endMs);
    const start = cursor;
    words.push({
      text: token.text,
      start_ms: start,
      end_ms: Math.max(start + 1, end),
    });
    cursor = words[words.length - 1].end_ms;
  });
  return words;
}

/** 下一行的起点（找不到就返回 null）—— 行级歌词的天然"行尾"。 */
function nextLineStart(lines: LyricLine[], index: number): number | null {
  const current = lines[index];
  for (let i = index + 1; i < lines.length; i += 1) {
    if (lines[i].time_ms > current.time_ms) return lines[i].time_ms;
  }
  return null;
}

/**
 * 让 words 拼出来的文字与行文本完全一致。
 *
 * 逐字源给的片段不一定覆盖整行：YRC / QRC / KRC 的最后一段后面常挂着
 * 没带时间戳的尾巴（标点、英文词、语气词），Folia 的 words 偶尔也少末尾标点。
 * 直接按 words 渲染就是「句末少一个字/词」。这里把缺口补到最后一个字上
 * （时间沿用最后一个字的结束），比丢字安全；拼不回原文（中间就错位）时
 * 返回空数组，让调用方退回合成的整行逐字。
 */
function alignWordsToText(words: LyricWord[], text: string): LyricWord[] {
  const joined = words.map((w) => w.text).join("");
  if (joined === text) return words;
  if (!text.startsWith(joined)) return [];
  const rest = text.slice(joined.length);
  if (!rest) return words;
  const last = words[words.length - 1];
  return words.slice(0, -1).concat({ ...last, text: last.text + rest });
}

/**
 * 取一行的逐字时间轴：
 * 1. 自带 words（Folia / Now Playing / AMLL TTML）→ 原样使用；
 * 2. 只有行级时间（网易云 / QQ / 酷狗 / lrclib）→ 合成一份；
 * 3. 空行 → null（调用方退回整行渲染）。
 *
 * 行尾取值：优先下一行起点；但长间奏里下一行可能在十几秒后，所以再用
 * estimateLineMs 封顶 —— 否则最后一个字会在间奏里慢慢爬十几秒，看着像卡住。
 */
export function lineWords(
  line: LyricLine | null | undefined,
  lines: LyricLine[],
  index: number
): LyricWord[] | null {
  if (!line || !line.text.trim()) return null;
  if (line.words && line.words.length > 0) {
    const aligned = alignWordsToText(line.words, line.text);
    if (aligned.length > 0) return aligned;
    // 拼不回原文 → 当行级源处理，走下面的合成（宁可整行重排，也不能少字）
  }

  const next = nextLineStart(lines, index);
  const estimate = estimateLineMs(line.text);
  const hardEnd =
    line.end_ms && line.end_ms > line.time_ms ? line.end_ms : null;
  const naturalEnd = hardEnd ?? (next != null ? next : line.time_ms + estimate);
  let end = Math.min(naturalEnd, line.time_ms + estimate);
  if (end - line.time_ms < 300) end = line.time_ms + Math.max(300, naturalEnd - line.time_ms);
  return synthesizeWords(line.text, line.time_ms, end);
}

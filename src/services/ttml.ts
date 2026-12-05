// TTML 歌词解析（AMLL TTML DB / Apple Music 风格）
//
// 只要一份「行 + 逐字 + 译文/音译」的 LyricLine[]，不依赖任何第三方库。
// 结构（AMLL 的写法）：
//
//   <tt><body dur="00:03:30.123"><div>
//     <p begin="00:00:09.110" end="00:00:14.170" ttm:agent="v1">
//       <span begin="00:00:09.110" end="00:00:09.320">词</span>
//       <span begin="…" end="…" ttm:role="x-bg"><span begin="…" end="…">伴唱</span></span>
//       <span begin="…" end="…" ttm:role="x-translation">译文</span>
//     </p>
//   </div></body></tt>
//
// 时间可以写成秒（"12.5"）也可以写成时钟（"00:00:12.500"）。

import type { LyricLine, LyricWord } from "../types/lyrics";

const TTM_NS = "http://www.w3.org/ns/ttml#metadata";

/** TTML 时间表达式 → 毫秒；认不出来返回 null。 */
export function parseTtmlTime(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const text = raw.trim();
  if (!text) return null;

  if (text.includes(":")) {
    const parts = text.split(":");
    if (parts.length > 3) return null;
    let ms = 0;
    for (const part of parts) {
      const n = Number(part);
      if (!Number.isFinite(n)) return null;
      ms = ms * 60 + n;
    }
    return ms * 1000;
  }

  const n = Number(text.replace(/(ms|s)$/i, ""));
  if (!Number.isFinite(n)) return null;
  return /ms$/i.test(text) ? n : n * 1000;
}

function roleOf(el: Element): string {
  return (el.getAttribute("ttm:role") ?? el.getAttributeNS(TTM_NS, "role") ?? "").trim();
}

/** 去掉换行/制表符，但保留字与字之间的空格（逐字片段靠它分词）。 */
function normalize(raw: string | null | undefined): string {
  return (raw ?? "").replace(/[\r\n\t]+/g, " ").replace(/\u00a0/g, " ");
}

function timeAttrs(el: Element): { start: number | null; end: number | null } {
  return {
    start: parseTtmlTime(el.getAttribute("begin")),
    end: parseTtmlTime(el.getAttribute("end")),
  };
}

/** 把一个 <span> 拆成逐字片段（x-bg 伴唱里还会再套一层 span）。 */
function collectWords(el: Element, out: LyricWord[]): string {
  const nested = Array.from(el.children).filter(
    (child) => child.tagName.toLowerCase() === "span"
  );

  // 叶子 span：自己就是一段逐字（最常见的情况）
  if (nested.length === 0) {
    const piece = normalize(el.textContent);
    const { start, end } = timeAttrs(el);
    if (start != null && end != null) {
      out.push({ text: piece, start_ms: start, end_ms: Math.max(start, end) });
    }
    return piece;
  }

  let text = "";
  for (const child of Array.from(el.children)) {
    if (child.tagName.toLowerCase() !== "span") {
      text += normalize(child.textContent);
      continue;
    }
    const { start, end } = timeAttrs(child);
    if (start == null || end == null) {
      // 没有自己的时间轴（x-bg 容器常见）—— 往下拆一层
      text += collectWords(child, out);
      continue;
    }
    const piece = normalize(child.textContent);
    out.push({ text: piece, start_ms: start, end_ms: Math.max(start, end) });
    text += piece;
  }
  return text;
}

export interface ParsedTtml {
  lines: LyricLine[];
  /** 整首时长（毫秒）：优先 <body dur>，否则取最后一个结束时间 */
  durationMs: number | null;
}

/**
 * 解析 TTML 歌词。解析失败（非 XML、没有 <p>）时返回空 lines，由调用方当作「没命中」。
 */
export function parseTtml(xml: string): ParsedTtml {
  const empty: ParsedTtml = { lines: [], durationMs: null };
  if (!xml || typeof DOMParser === "undefined") return empty;

  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return empty;

  const paragraphs = Array.from(doc.getElementsByTagNameNS("*", "p"));
  if (paragraphs.length === 0) return empty;

  const lines: LyricLine[] = [];
  const translations = new Map<number, string>();
  const romanizations = new Map<number, string>();

  for (const p of paragraphs) {
    const { start, end } = timeAttrs(p);
    const role = roleOf(p);
    const plain = normalize(p.textContent).trim();

    // 整段只是译文 / 音译：留到后面按同一开始时间挂回歌词行
    if (role === "x-translation" || role === "x-roman") {
      if (start == null || !plain) continue;
      const bucket = role === "x-translation" ? translations : romanizations;
      const prev = bucket.get(start);
      bucket.set(start, prev ? `${prev} / ${plain}` : plain);
      continue;
    }

    const words: LyricWord[] = [];
    let lineText = "";
    let translated = "";
    let romanized = "";

    for (const child of Array.from(p.children)) {
      if (child.tagName.toLowerCase() !== "span") continue;
      const childRole = roleOf(child);
      if (childRole === "x-translation") {
        translated = normalize(child.textContent).trim();
      } else if (childRole === "x-roman") {
        romanized = normalize(child.textContent).trim();
      } else {
        // 正文 / 伴唱：逐字拆开（按文档顺序拼回整行文本）
        lineText += collectWords(child, words);
      }
    }

    const text = lineText.trim() || plain;
    if (!text && words.length === 0) continue;
    if (start == null) continue;

    const line: LyricLine = {
      time_ms: start,
      text,
      end_ms: end != null ? Math.max(start, end) : undefined,
      words: words.length > 0 ? words : undefined,
    };
    if (translated) line.translation = translated;
    if (romanized) line.romanization = romanized;
    lines.push(line);
  }

  if (lines.length === 0) return empty;

  lines.sort((a, b) => a.time_ms - b.time_ms);

  for (const line of lines) {
    if (!line.translation) {
      const tr = translations.get(line.time_ms);
      if (tr) line.translation = tr;
    }
    if (!line.romanization) {
      const ro = romanizations.get(line.time_ms);
      if (ro) line.romanization = ro;
    }
  }

  // 行结束时间缺失：用下一行开始兜底（最后一行保持 undefined）
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].end_ms == null) {
      const next = lines[i + 1];
      if (next) lines[i].end_ms = next.time_ms;
    }
  }

  const bodyDur = parseTtmlTime(
    doc.getElementsByTagNameNS("*", "body")[0]?.getAttribute("dur") ?? null
  );
  const lastEnd = lines.reduce(
    (max, line) => Math.max(max, line.end_ms ?? line.time_ms),
    0
  );

  return {
    lines,
    durationMs: bodyDur != null && bodyDur > 0 ? bodyDur : lastEnd > 0 ? lastEnd : null,
  };
}

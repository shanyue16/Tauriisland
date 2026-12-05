/**
 * KRC（酷狗逐字歌词）解析 + 解密。
 *
 * 酷狗下载接口 `fmt=krc` 返回的 `content` 是 Base64，解开后是一个**加密的 zlib 包**：
 *
 *     "krc1"(4B) + 4 字节 XOR 密钥 + zlib 压缩正文
 *
 * 正文是 UTF-8 文本，每行形如：
 *
 *     [行起点ms,行时长ms]切片<时间,时长[,0]>切片<时间,时长[,0]>…
 *
 * 解密只需要 4 字节循环异或 + zlib 解压，用浏览器自带的 `DecompressionStream`
 * 就够，不必引入 pako。运行环境不支持时返回 null，调用方回退到 LRC。
 */

import type { LyricLine } from "../types/lyrics";
import { buildLineWords, type RawWordSegment } from "./wordTiming";

const KRC_LINE_RE = /^\[(\d+)\s*,\s*(\d+)\]\s*(.*)$/;
/** `词<时间,时长>` 或 `词<时间,时长,0>` */
const KRC_SEG_RE = /([^<>]*?)<\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*-?\d+\s*)?>/g;

/** 把解密后的 zlib 字节流解压成 UTF-8 文本 */
async function inflate(
  bytes: Uint8Array<ArrayBuffer>,
  format: "deflate" | "deflate-raw"
): Promise<string | null> {
  if (typeof DecompressionStream === "undefined") return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
    const buffer = await new Response(stream).arrayBuffer();
    return new TextDecoder("utf-8").decode(buffer);
  } catch {
    return null;
  }
}

/**
 * 解密 KRC。成功返回正文文本，失败（格式不对/环境不支持）返回 null。
 */
export async function decryptKrc(base64Payload: string): Promise<string | null> {
  const payload = base64Payload.trim();
  if (!payload) return null;

  let binary: string;
  try {
    binary = atob(payload);
  } catch {
    return null;
  }
  if (binary.length < 12) return null;
  if (binary.slice(0, 4) !== "krc1") return null;

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);

  const key = bytes.slice(4, 8);
  const body = bytes.slice(8);
  for (let i = 0; i < body.length; i += 1) body[i] ^= key[i & 3];

  // 先按 zlib（带 0x78 头）解，失败再按裸 deflate 解
  return (await inflate(body, "deflate")) ?? (await inflate(body, "deflate-raw"));
}

/** 解析解密后的 KRC 文本；没有逐字切片的行走行级回退 */
export function parseKrc(text: string): LyricLine[] {
  const source = text.replace(/^\uFEFF/, "");
  if (!source.includes("]")) return [];

  const lines: LyricLine[] = [];

  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const head = KRC_LINE_RE.exec(line);
    if (!head) continue;

    const lineStart = Number(head[1]);
    const lineDuration = Number(head[2]);
    const body = head[3] ?? "";

    const segments: RawWordSegment[] = [];
    KRC_SEG_RE.lastIndex = 0;
    let matched: RegExpExecArray | null;
    while ((matched = KRC_SEG_RE.exec(body)) !== null) {
      const chunk = matched[1].replace(/\u0000/g, "");
      if (!chunk) continue;
      segments.push({ text: chunk, start: Number(matched[2]), duration: Number(matched[3]) });
    }

    // 行文本一律取「剥掉时间戳后的全文」：切片只用来算时间。
    // 用切片拼文本会在最后一段之后的尾巴（没带时间戳的字/词）上少字，
    // 那正是「句末少一个字」的来源（渲染层再按全文补齐）。
    const plain = body.replace(KRC_SEG_RE, "$1").replace(/\u0000/g, "").trim();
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

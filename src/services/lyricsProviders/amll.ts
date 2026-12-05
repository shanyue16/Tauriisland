// AMLL TTML DB 歌词源（可选、默认关闭）
//
// 数据来自社区维护的 AMLL TTML 数据库（amll-dev/amll-ttml-db）：
//   metadata/raw-lyrics-index.jsonl  一行一条，<musicName> + <artists> + rawLyricFile
//   raw-lyrics/<rawLyricFile>        TTML 原文（行级 + 逐字 + 译文/音译）
//
// 流程：索引（本地缓存 30 分钟）→ 按曲名/歌手挑候选 → 命中才去取那一份 TTML。
// 因此除首次拉索引（约 1.7 MB）外，每首歌最多只多一次小文件请求。
//
// 镜像兜底（国内直连 GitHub 不稳）：官方 README 的 stevexmh 镜像、jsDelivr 的几个
// CDN 域名、以及几个通用 GitHub 加速代理。策略是**记住一次成功的镜像**：
// 索引在哪条镜像上拉成功，后续取歌词文件先走它，失败再换别的并更新记忆。
//
// 说明：
// · 全部镜像都不通时本轮网络里就是不可达 —— 失败后静默熔断 10 分钟，
//   不会每换一首歌都卡一次；整个功能关掉时一次请求都不会发。
// · 索引没有时长字段，matcher 对缺时长的候选给中性分；曲名/歌手仍要过
//   isSameTrack（曲名同 + 总分 ≥70）这道门，宁可不显示也不显示别人的歌词。

import { fetch } from "@tauri-apps/plugin-http";
import { useSettings } from "../../stores/settings";
import type { LyricLine } from "../../types/lyrics";
import {
  amllAuthorUrl,
  amllFileUrl,
  publishAmllLyricInfo,
} from "../lyricSourceInfo";
import { parseTtml } from "../ttml";
import { isSameTrack, pickBest } from "./matcher";
import type { Candidate, ProviderLyrics } from "./types";

const RAW_ROOT = "https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main";

/**
 * 同一条仓库路径的多条取法。顺序 = 先国内快的、后官方直连、最后通用代理：
 * · stevexmh 是官方 README 列的镜像（整仓路径镜像，不只是网易云）；
 * · jsDelivr 四个域名经常只有一两个通，全试一遍才稳；
 * · ghproxy / ghfast / gh-proxy 是通用 GitHub 加速前缀（稳定性随时间变化）。
 */
const MIRRORS: Array<{ label: string; url: (path: string) => string }> = [
  { label: "stevexmh", url: (p) => `https://amll-ttml-db.stevexmh.net${p}` },
  { label: "jsdelivr", url: (p) => `https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main${p}` },
  { label: "fastly", url: (p) => `https://fastly.jsdelivr.net/gh/amll-dev/amll-ttml-db@main${p}` },
  { label: "gcore", url: (p) => `https://gcore.jsdelivr.net/gh/amll-dev/amll-ttml-db@main${p}` },
  { label: "testingcf", url: (p) => `https://testingcf.jsdelivr.net/gh/amll-dev/amll-ttml-db@main${p}` },
  { label: "raw", url: (p) => `${RAW_ROOT}${p}` },
  { label: "ghproxy", url: (p) => `https://ghproxy.net/${RAW_ROOT}${p}` },
  { label: "ghfast", url: (p) => `https://ghfast.top/${RAW_ROOT}${p}` },
  { label: "gh-proxy", url: (p) => `https://gh-proxy.com/${RAW_ROOT}${p}` },
];

const INDEX_PATH = "/metadata/raw-lyrics-index.jsonl";
const INDEX_TTL_MS = 30 * 60 * 1000;
/** 索引拉取失败后的熔断窗口：这期间直接判不可用，不再逐首歌发请求 */
const FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
/** 索引 1.7 MB：单条镜像给足 10s，整轮最多 25s 就放弃 */
const INDEX_TIMEOUT_MS = 10000;
const INDEX_TOTAL_BUDGET_MS = 25000;
/** 单个歌词文件很小：首选镜像 6s，换镜像时 4s，最多试 3 条镜像 */
const FILE_TIMEOUT_MS = 6000;
const FILE_RETRY_TIMEOUT_MS = 4000;
const FILE_ATTEMPTS = 3;
/** 已解析歌词的缓存上限（切歌来回听时不重复解析） */
const LYRICS_CACHE_LIMIT = 40;

interface IndexEntry {
  file: string;
  titles: string[];
  artists: string[];
  /** 歌词作者：GitHub 登录名 / 数字 id（索引里两个字段都可能缺） */
  author: string | null;
  authorId: string | null;
}

interface IndexSnapshot {
  at: number;
  entries: IndexEntry[];
}

let indexCache: IndexSnapshot | null = null;
let indexTask: Promise<IndexEntry[] | null> | null = null;
let indexFailedAt = 0;
/** 上一次成功的镜像 label（索引或歌词文件），下次优先走它 */
let stickyMirror: string | null = null;
/** 最近一次真正取到歌词文件的镜像 label（设置页展示用） */
let lastFileMirror: string | null = null;

const lyricsCache = new Map<string, ProviderLyrics | null>();
/** 每个歌词文件是从哪条镜像取到的（缓存命中时如实展示） */
const fileMirror = new Map<string, string>();

/** 带超时的取文本；失败/非 2xx 一律返回 null（这是可选源，不该抛给调用方）。 */
async function fetchText(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 镜像顺序：先用记忆里成功过的那条，再按默认顺序排其余 */
function orderedMirrors(): typeof MIRRORS {
  if (!stickyMirror) return MIRRORS;
  const first = MIRRORS.find((m) => m.label === stickyMirror);
  if (!first) return MIRRORS;
  return [first, ...MIRRORS.filter((m) => m !== first)];
}

/** 在镜像间兜底取一个仓库文件（首条给更长超时，只试前 attempts 条镜像） */
async function fetchRepoText(path: string, attempts: number): Promise<string | null> {
  const mirrors = orderedMirrors();
  for (let i = 0; i < mirrors.length && i < attempts; i++) {
    const text = await fetchText(
      mirrors[i].url(path),
      i === 0 ? FILE_TIMEOUT_MS : FILE_RETRY_TIMEOUT_MS
    );
    if (text) {
      stickyMirror = mirrors[i].label;
      lastFileMirror = mirrors[i].label;
      return text;
    }
  }
  return null;
}

/** metadata 是 [key, [values]] 的数组对，不是对象（见交接文档里的索引样例）。 */
function parseIndex(raw: string): IndexEntry[] {
  const entries: IndexEntry[] = [];
  for (const line of raw.split("\n")) {
    const text = line.trim();
    if (!text) continue;
    try {
      const row = JSON.parse(text) as { metadata?: unknown; rawLyricFile?: unknown };
      const file = typeof row.rawLyricFile === "string" ? row.rawLyricFile.trim() : "";
      if (!file) continue;

      const titles: string[] = [];
      const artists: string[] = [];
      let author: string | null = null;
      let authorId: string | null = null;
      const meta = Array.isArray(row.metadata) ? row.metadata : [];
      for (const pair of meta) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const key = String(pair[0] ?? "");
        const values = Array.isArray(pair[1]) ? pair[1] : [pair[1]];
        const strings = values.filter(
          (v): v is string => typeof v === "string" && v.trim() !== ""
        );
        if (key === "musicName" || key === "title") titles.push(...strings);
        else if (key === "artists" || key === "artist") artists.push(...strings);
        else if (key === "ttmlAuthorGithubLogin") author = author ?? strings[0] ?? null;
        else if (key === "ttmlAuthorGithub") authorId = authorId ?? strings[0] ?? null;
      }
      if (titles.length === 0) continue;
      entries.push({ file, titles, artists, author, authorId });
    } catch {
      // 单行坏掉不影响整份索引
    }
  }
  return entries;
}

async function loadIndex(): Promise<IndexEntry[] | null> {
  const now = Date.now();
  if (indexCache && now - indexCache.at < INDEX_TTL_MS) return indexCache.entries;
  if (indexFailedAt !== 0 && now - indexFailedAt < FAILURE_COOLDOWN_MS) return null;
  if (indexTask) return indexTask;

  indexTask = (async () => {
    const startedAt = Date.now();
    for (const mirror of orderedMirrors()) {
      const raw = await fetchText(mirror.url(INDEX_PATH), INDEX_TIMEOUT_MS);
      if (raw) {
        const entries = parseIndex(raw);
        if (entries.length > 0) {
          stickyMirror = mirror.label;
          indexCache = { at: Date.now(), entries };
          return entries;
        }
      }
      if (Date.now() - startedAt > INDEX_TOTAL_BUDGET_MS) break;
    }
    indexFailedAt = Date.now();
    return null;
  })();

  try {
    return await indexTask;
  } finally {
    indexTask = null;
  }
}

/** 先按曲名粗筛（省掉对上万条全量打分），筛空再退回全量。 */
function matchEntry(
  entries: IndexEntry[],
  title: string,
  artist: string,
  durationMs?: number
): IndexEntry | null {
  const needle = title.trim().toLowerCase();
  const loose = needle
    ? entries.filter((entry) =>
        entry.titles.some((t) => {
          const v = t.toLowerCase();
          return v === needle || v.includes(needle) || needle.includes(v);
        })
      )
    : entries;

  const build = (entry: IndexEntry): Candidate[] =>
    entry.titles.map((t) => ({
      id: entry.file,
      title: t,
      artists: entry.artists,
    }));

  const candidateEntries = loose.length > 0 ? loose : entries;
  const candidates = candidateEntries.flatMap(build);
  if (candidates.length === 0) return null;

  const best = pickBest(candidates, { title, artist, durationMs });
  if (!best) return null;
  if (!isSameTrack(best, { title, artist, durationMs })) return null;
  return candidateEntries.find((e) => e.file === best.id) ?? null;
}

function stripWords(lines: LyricLine[]): LyricLine[] {
  return lines.map(({ words: _words, ...rest }) => rest);
}

/**
 * 把命中信息广播给所有窗口（设置页用它显示「当前歌词的链接和作者」）。
 * 失败的广播只打警告：这是展示信息，不能影响取歌词本身。
 */
function publishHit(entry: IndexEntry, mirror: string | null) {
  void publishAmllLyricInfo({
    title: entry.titles[0] ?? "",
    artist: entry.artists.join(" / "),
    file: entry.file,
    mirror,
    author: entry.author,
    authorId: entry.authorId,
    fileUrl: amllFileUrl(entry.file),
    authorUrl: amllAuthorUrl(entry.author),
    at: Date.now(),
  }).catch(() => {});
}

function publishMiss() {
  void publishAmllLyricInfo(null).catch(() => {});
}

export interface AmllQuery {
  title: string;
  artist: string;
  durationMs?: number;
}

/**
 * 从 AMLL TTML DB 取歌词。关闭开关、不可达、未命中一律返回 null。
 */
export async function fetchLyricsFromAmllTtml({
  title,
  artist,
  durationMs,
}: AmllQuery): Promise<ProviderLyrics | null> {
  const settings = useSettings.getState().settings;
  if (!settings.amllTtmlEnabled) {
    // 关掉时也清一次展示信息，避免重新开启后还挂着上一首歌的出处
    publishMiss();
    return null;
  }
  if (!title.trim()) {
    publishMiss();
    return null;
  }

  const entries = await loadIndex();
  if (!entries || entries.length === 0) {
    publishMiss();
    return null;
  }

  const entry = matchEntry(entries, title, artist, durationMs);
  if (!entry) {
    publishMiss();
    return null;
  }

  const cached = lyricsCache.get(entry.file);
  if (cached !== undefined) {
    if (cached) publishHit(entry, fileMirror.get(entry.file) ?? null);
    else publishMiss();
    return cached;
  }

  const raw = await fetchRepoText(
    `/raw-lyrics/${encodeURIComponent(entry.file)}`,
    FILE_ATTEMPTS
  );
  if (!raw) {
    publishMiss();
    return null;
  }
  if (lastFileMirror) fileMirror.set(entry.file, lastFileMirror);

  const parsed = parseTtml(raw);
  if (parsed.lines.length === 0) {
    lyricsCache.set(entry.file, null);
    publishMiss();
    return null;
  }

  const result: ProviderLyrics = {
    lines: settings.wordByWordEnabled ? parsed.lines : stripWords(parsed.lines),
    duration: parsed.durationMs != null ? parsed.durationMs / 1000 : null,
  };

  if (lyricsCache.size >= LYRICS_CACHE_LIMIT) {
    const oldest = lyricsCache.keys().next();
    if (!oldest.done) lyricsCache.delete(oldest.value);
  }
  lyricsCache.set(entry.file, result);
  publishHit(entry, fileMirror.get(entry.file) ?? null);
  return result;
}

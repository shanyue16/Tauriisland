/**
 * 歌词获取 —— 多源级联，方式与 eIsland（src/renderer/api/lyrics/lrcs）一致：
 *
 *   ⓪ 本地源（Folia 本机歌词接口 127.0.0.1:32109）—— 就在回环上，命中即返回
 *   ⓪' 本机 Now Playing（9863，唯一同时给原生逐字与翻译的本地源）
 *   ⓪'' AMLL TTML DB（可选、默认关闭；社区 TTML 库，原生逐字 + 译文，数据在 GitHub 上）
 *   ① 选「主源」：设置里的优先级优先，否则按 SMTC 来源进程（detectProviderFromApp）
 *   ② 主源 → 其余源依次回退（ALL_PROVIDERS 顺序同 eIsland：netease → qqmusic → kugou）
 *   ②' 行级源命中但没有逐字时，补一次 QQ QRC：有原生逐字就替换，没有就沿用行级
 *   ③ 全部失败才落到 LRCLIB 兜底
 *
 * 「歌曲」页的四个开关会改上面这张图（见 fetchLyricsMulti 与 settings 的注释）：
 *   autoBestLyric=false      → 只问主源（不跨源、不 AMLL、不 LRCLIB、不补 QRC）
 *   lyricProviderPriority≠auto → 手动固定主源（其余源仍可回退）
 *   localLyricPriority=online → 网络级联在前、本地接口退到最后一档
 *   keepPlatformWordLyrics=false → 已有逐字也允许被 QQ QRC 覆盖
 *
 * 逐字来源（从准到糙）：QQ QRC（原生）> Folia / Now Playing / AMLL（原生或上游合成）
 * > 其余行级源 + lyricSweep 按字均摊。QQ 自己的 provider 内部已经是「先 QRC 再 LRC」。
 *
 * 为什么换掉「酷狗 + LRCLIB」两源：中文歌在 LRCLIB 命中率低，一旦播放器自带的源（网易云/QQ）
 * 或酷狗那边关键字不匹配，就直接空手而归 —— 这是「有时获取不到歌词」的主因。
 *
 * 为什么本地源排在最前：它给的是「曲目级 + 逐字」的歌词（岛上唯一能做卡拉OK的来源），
 * 且就在回环上；命中时整条网络级联一次都不用发。不可用/曲目对不上时由
 * `playbackSources/folia.ts` 自行静默返回 null，代价只有一次毫秒级失败。
 *
 * 另外每个源都有 cleanTitle/cleanArtist 二次重试（eIsland 同款），并且单请求 6s 超时，
 * 避免某个源卡住把整条级联拖死。
 */

import type { LyricLine } from "../types/lyrics";
import type { KugouTrack } from "./kugou";
import { fetchLyricsFromAmllTtml } from "./lyricsProviders/amll";
import { publishAmllLyricInfo } from "./lyricSourceInfo";
import { fetchLyricsFromKugou } from "./lyricsProviders/kugou";
import { fetchLyricsFromLrclib as lrclibProvider } from "./lyricsProviders/lrclib";
import { fetchLyricsFromNetease } from "./lyricsProviders/netease";
import { fetchLyricsFromQQMusic, fetchWordLevelLyrics } from "./lyricsProviders/qqmusic";
import type { ProviderLyrics } from "./lyricsProviders/types";
import { useSettings } from "../stores/settings";
import { fetchLyricsFromFolia } from "./playbackSources/folia";
import { fetchLyricsFromNowPlaying } from "./playbackSources/nowplaying";

export type LyricsProvider =
  | "netease"
  | "qqmusic"
  | "kugou"
  | "lrclib"
  | "folia"
  | "nowplaying"
  | "amll";

export interface LyricsResult {
  lines: LyricLine[];
  /** 该源给出的精确时长（秒）；无则 null */
  duration: number | null;
  /** 命中来源（诊断用） */
  provider?: LyricsProvider;
}

export interface LyricsQuery {
  title: string;
  artist: string;
  /** SMTC 来源应用（AUMID 或显示名），用于选主源 */
  appName?: string | null;
  /** 已经查到过的酷狗曲目：复用 hash/时长，省一次搜索 */
  kugouTrack?: KugouTrack | null;
  /**
   * 已知时长（毫秒）—— 只用于给本地源做**曲目核对**打分（时长是打分项之一）。
   * 拿不到就别传：matcher 对缺时长的候选给中性分，不会因此误判。
   */
  durationMs?: number;
}

const LOG = "[Lyrics]";

/**
 * 与 eIsland 的 PROCESS_TO_PROVIDER 对齐（只保留本项目实现的源）。
 * app_name 来自 SMTC 的 SourceAppUserModelId，正常是 "CloudMusic.exe" / "QQMusic.exe" /
 * "KuGou.exe" 这类 AUMID；后面那几个中文/别名分支是兜底（个别播放器会报显示名）。
 */
const PROCESS_TO_PROVIDER: Array<{ pattern: RegExp; provider: LyricsProvider }> = [
  { pattern: /cloudmusic|netease|网易云/i, provider: "netease" },
  { pattern: /qqmusic|qq音乐/i, provider: "qqmusic" },
  { pattern: /kugou|酷狗/i, provider: "kugou" },
];

/** eIsland 的 ALL_PROVIDERS 顺序（去掉本项目未实现的汽水/Apple/Spotify/MoeKoe） */
const ALL_PROVIDERS: LyricsProvider[] = ["netease", "qqmusic", "kugou"];

/** 单请求超时：卡住的源不能拖住整条级联 */
const PER_REQUEST_TIMEOUT = 6000;

function withTimeout<T>(p: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), PER_REQUEST_TIMEOUT)),
  ]);
}

/** 时长合理性闸门：5s~3600s 之外的一律判无效（防某个源单位不对把进度条搞坏） */
function saneDuration(seconds: number | null | undefined): number | null {
  if (!seconds || !isFinite(seconds)) return null;
  return seconds >= 5 && seconds <= 3600 ? seconds : null;
}

export function detectProviderFromApp(appName: string | null | undefined): LyricsProvider | null {
  if (!appName) return null;
  const matched = PROCESS_TO_PROVIDER.find(({ pattern }) => pattern.test(appName));
  return matched?.provider ?? null;
}

function runProvider(
  provider: LyricsProvider,
  title: string,
  artist: string,
  kugouTrack?: KugouTrack | null
): Promise<ProviderLyrics | null> {
  switch (provider) {
    case "netease":
      return fetchLyricsFromNetease(title, artist);
    case "qqmusic":
      return fetchLyricsFromQQMusic(title, artist);
    case "kugou":
      return fetchLyricsFromKugou(title, artist, kugouTrack);
    default:
      return Promise.resolve(null);
  }
}

/** 这份歌词是否带真正的逐字时间（单段 words 等于整行，没意义） */
function hasWordTimings(lines: LyricLine[]): boolean {
  return lines.some((line) => (line.words?.length ?? 0) > 1);
}

interface UpgradedHit {
  lines: LyricLine[];
  duration: number | null;
  provider: LyricsProvider;
}

/**
 * 行级 → 原生逐字升级：拿曲名+歌手去 QQ 碰一次 QRC。
 *
 * 触发条件：逐字开关打开 + 当前不是 QQ 本身 +（这份歌词没有逐字，或者用户关掉了
 * 「保留平台自带的逐字歌词」——那时已经有逐字也允许 QRC 覆盖，因为字级粒度更细）。
 * QQ 自己取歌词时已经先要过 QRC，不重复请求；网易云/酷狗/lrclib 只有行级时间时，
 * 若 QQ 有原生逐字就用它替换，没有则原样返回（渲染层继续用 lyricSweep 按字均摊）。
 */
async function upgradeToWordLevel(
  hit: ProviderLyrics,
  provider: LyricsProvider,
  title: string,
  artist: string,
  wantWords: boolean,
  keepOwnWords: boolean,
  trackLabel: string
): Promise<UpgradedHit> {
  const base: UpgradedHit = { lines: hit.lines, duration: hit.duration, provider };
  if (!wantWords || provider === "qqmusic") return base;
  const native = hasWordTimings(hit.lines);
  // 已经有逐字、且要求保留平台自带的那份 → 不动
  if (native && keepOwnWords) return base;
  const qrc = await withTimeout(fetchWordLevelLyrics(title, artist), null);
  if (!qrc || qrc.lines.length === 0) return base;
  const reason = native ? "逐字覆盖（关掉了「保留平台自带逐字」）" : "行级→原生逐字";
  console.info(`${LOG} ${reason}: 用 QQ QRC 替换 ${provider} 的结果 "${trackLabel}"（${qrc.lines.length} 行）`);
  return { lines: qrc.lines, duration: qrc.duration ?? hit.duration, provider: "qqmusic" };
}

/**
 * 多源级联取歌词。命中即返回；全部失败返回 null（调用方自行决定空态）。
 *
 * 级联形状由设置决定（「歌曲」页 → 歌词来源）：
 *   · autoBestLyric       → 是否跨源兜底（关掉＝只问选定的那个源）
 *   · lyricProviderPriority → 主源（auto＝跟随播放器）
 *   · localLyricPriority  → 本地接口排在最前还是最后
 *   · keepPlatformWordLyrics → 已有逐字时要不要被 QQ QRC 覆盖
 */
export async function fetchLyricsMulti(query: LyricsQuery): Promise<LyricsResult | null> {
  const { title, artist, appName, kugouTrack, durationMs } = query;
  if (!title && !artist) return null;
  // 日志里的曲目标签统一拼一次，多处命中/未命中日志共用
  const trackLabel = `${title} / ${artist}`;

  const s = useSettings.getState().settings;
  // 主源：手动指定优先，否则跟随播放器来源（与 eIsland 的 PROCESS_TO_PROVIDER 一致）
  const primary: LyricsProvider | null =
    s.lyricProviderPriority !== "auto" ? s.lyricProviderPriority : detectProviderFromApp(appName);
  const autoBest = s.autoBestLyric;
  const wantWords = s.wordByWordEnabled;
  const keepOwnWords = s.keepPlatformWordLyrics;

  // 这一轮最终用的歌词不是 AMLL 的 → 让设置页的「当前歌词链接/作者」回到未命中，
  // 否则切到本地/网络源命中时，那里还挂着上一首歌的链接。
  const notAmll = () => {
    void publishAmllLyricInfo(null).catch(() => {});
  };

  /** ① 本地源：Folia（32109）→ Now Playing（9863）。两者自己核对曲目、失败静默返回 null。 */
  const localSources = async (): Promise<LyricsResult | null> => {
    // 放在整条级联之前：它给的是「曲目级 + 逐字」的歌词，且就在回环上；
    // 命中时整条网络级联一次都不用发。不可用/曲目对不上时由 provider 自行返回 null。
    const local = await fetchLyricsFromFolia({ title, artist, durationMs });
    if (local && local.lines.length > 0) {
      console.info(`${LOG} 命中 folia(本地): "${trackLabel}"（${local.lines.length} 行）`);
      notAmll();
      return { lines: local.lines, duration: saneDuration(local.duration), provider: "folia" };
    }

    // 第二个本地源：Now Playing。它自己已并行查过网易云 + QQ 并挑了匹配度最高的那份，
    // 而且**唯一同时给原生逐字与翻译**；排在 Folia 之后，因为 Folia 那份是用户手动调过 offset 的。
    const np = await fetchLyricsFromNowPlaying({ title, artist, durationMs });
    if (np && np.lines.length > 0) {
      console.info(`${LOG} 命中 nowplaying(本地): "${trackLabel}"（${np.lines.length} 行）`);
      notAmll();
      return { lines: np.lines, duration: saneDuration(np.duration), provider: "nowplaying" };
    }
    return null;
  };

  /** ② 网络源：AMLL（可选）→ 主源 → 其余源 → LRCLIB。 */
  const networkSources = async (): Promise<LyricsResult | null> => {
    // AMLL 是「最佳匹配」的一环：自动兜底关掉时不动用它（用户要的是固定平台）。
    if (autoBest) {
      const amll = await fetchLyricsFromAmllTtml({ title, artist, durationMs });
      if (amll && amll.lines.length > 0) {
        console.info(`${LOG} 命中 amll(AMLL TTML): "${trackLabel}"（${amll.lines.length} 行）`);
        // AMLL 命中时不清空设置页的「链接/作者」，由 provider 自己发布
        return { lines: amll.lines, duration: saneDuration(amll.duration), provider: "amll" };
      }
    }

    const order: LyricsProvider[] = autoBest
      ? primary
        ? [primary, ...ALL_PROVIDERS.filter((p) => p !== primary)]
        : ALL_PROVIDERS
      : primary
        ? [primary]
        : // 优先级是「自动」又识别不出播放器时没有可固定的源，按默认顺序试一遍
          ALL_PROVIDERS;

    for (const provider of order) {
      const hit = await withTimeout(runProvider(provider, title, artist, kugouTrack), null);
      if (hit && hit.lines.length > 0) {
        // 行级源（网易云/酷狗/lrclib）只有行时间：这首歌如果 QQ 有 QRC 原生逐字就用原生替换；
        // 拿不到则保持原样 —— 渲染层会用 lyricSweep 按字均摊。
        const upgraded = autoBest
          ? await upgradeToWordLevel(
              hit,
              provider,
              title,
              artist,
              wantWords,
              keepOwnWords,
              trackLabel,
            )
          : { lines: hit.lines, duration: hit.duration, provider };
        console.info(`${LOG} 命中 ${upgraded.provider}: "${trackLabel}"（${upgraded.lines.length} 行）`);
        notAmll();
        return {
          lines: upgraded.lines,
          duration: saneDuration(upgraded.duration),
          provider: upgraded.provider,
        };
      }
      console.warn(`${LOG} ${provider} 未命中: "${trackLabel}"`);
    }

    // 最后一档：LRCLIB（eIsland 同样放在所有源之后）
    if (autoBest) {
      const lr = await withTimeout(lrclibProvider(title, artist), null);
      if (lr && lr.lines.length > 0) {
        const upgraded = await upgradeToWordLevel(
          lr,
          "lrclib",
          title,
          artist,
          wantWords,
          keepOwnWords,
          trackLabel,
        );
        console.info(`${LOG} 命中 ${upgraded.provider}（兜底）: "${trackLabel}"（${upgraded.lines.length} 行）`);
        notAmll();
        return {
          lines: upgraded.lines,
          duration: saneDuration(upgraded.duration),
          provider: upgraded.provider,
        };
      }
    }
    return null;
  };

  // 「本地歌词优先级」决定两组源谁先谁后。在线优先时本地接口只作最后一档 ——
  // 有些人的本地接口是给 Folia 配的旧版本，网络源往往更全。
  if (s.localLyricPriority === "online") {
    const onlineHit = await networkSources();
    if (onlineHit) return onlineHit;
    const localHit = await localSources();
    if (localHit) return localHit;
  } else {
    const localHit = await localSources();
    if (localHit) return localHit;
    const onlineHit = await networkSources();
    if (onlineHit) return onlineHit;
  }

  console.warn(`${LOG} 全部源都未命中: "${trackLabel}"`);
  notAmll();
  return null;
}

/** 兼容旧调用：只走 LRCLIB */
export async function fetchLyricsFromLrclib(
  title: string,
  artist: string
): Promise<LyricsResult | null> {
  if (!title) return null;
  try {
    const r = await lrclibProvider(title, artist);
    return r && r.lines.length > 0
      ? { lines: r.lines, duration: saneDuration(r.duration), provider: "lrclib" }
      : null;
  } catch (e) {
    console.warn("[Lyrics] LRCLIB error:", e);
    return null;
  }
}

/**
 * 二分查找当前歌词行（O(log n)）。
 */
export function getCurrentLyric(
  lyrics: LyricLine[],
  positionMs: number
): LyricLine | null {
  const n = lyrics.length;
  if (n === 0) return null;
  if (positionMs < lyrics[0].time_ms) return null;
  if (positionMs >= lyrics[n - 1].time_ms) return lyrics[n - 1];

  let lo = 0, hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const t = lyrics[mid].time_ms;
    if (t <= positionMs && (mid === n - 1 || lyrics[mid + 1].time_ms > positionMs)) {
      return lyrics[mid];
    }
    if (t > positionMs) hi = mid - 1;
    else lo = mid + 1;
  }
  return lyrics[Math.max(0, lo - 1)];
}

/**
 * AMLL TTML DB 命中信息 —— 给设置页「当前歌词的链接和作者」用。
 *
 * 歌词是在主岛窗口取的，设置页是另一个 webview（独立 store 实例），所以这份
 * 状态不能放模块内存：走 `islands://sync` 广播（`broadcast_islands_sync`）发给
 * 所有窗口，设置页订阅后渲染。只在切歌/命中变化时发一次，属于低频小载荷。
 */

import type { UnlistenFn } from "@tauri-apps/api/event";
import { broadcastIslandsSync, onIslandsSync } from "./islands";

export interface AmllLyricInfo {
  /** 索引里的曲名（与本地标签不一定同写法） */
  title: string;
  /** 索引里的歌手，多个用 " / " 连接 */
  artist: string;
  /** raw-lyrics 下的文件名 */
  file: string;
  /** 实际取到内容的那条镜像 label（从缓存命中时为 null） */
  mirror: string | null;
  /** 歌词作者：GitHub 登录名；索引里只有数字 id 时为 null */
  author: string | null;
  /** 歌词作者的数字 id（登录名缺失时兜底展示） */
  authorId: string | null;
  /** 歌词文件在 GitHub 上的规范链接 */
  fileUrl: string;
  /** 作者主页；没有登录名时为 null */
  authorUrl: string | null;
  /** 命中时间（毫秒） */
  at: number;
}

const TOPIC = "lyric-source";
/** 设置页刚打开时用的「把当前命中再发一遍」请求 */
const REQUEST_TOPIC = "lyric-source-request";
const FILE_ROOT = "https://github.com/amll-dev/amll-ttml-db/blob/main/raw-lyrics/";

/** 本窗口最近一次发布的命中信息（设置页订阅晚于广播时靠它补发） */
let cachedInfo: AmllLyricInfo | null = null;
/** 本窗口是否已经发布过（区分「没取过歌词」和「取过但没命中」） */
let hasPublished = false;

/** GitHub 上的规范文件链接（镜像上的同名文件会失效，这里固定指向官方仓库）。 */
export function amllFileUrl(file: string): string {
  return `${FILE_ROOT}${encodeURIComponent(file)}`;
}

/** 作者主页链接；登录名要符合 GitHub 用户名规则才给链接。 */
export function amllAuthorUrl(author: string | null): string | null {
  if (!author) return null;
  if (!/^[A-Za-z0-9-]{1,39}$/.test(author)) return null;
  return `https://github.com/${author}`;
}

/** 广播一次命中信息；没命中就发空串（对方渲染成「未命中」）。 */
export async function publishAmllLyricInfo(info: AmllLyricInfo | null): Promise<void> {
  cachedInfo = info;
  hasPublished = true;
  await broadcastIslandsSync(TOPIC, info ? JSON.stringify(info) : "");
}

/**
 * 请各窗口把「最近一次命中」再发一遍。
 *
 * 设置页可能是在命中之后才打开的（那时广播已经发过了），挂载时调一次这个，
 * 有歌词的那个窗口会用它本窗口缓存的命中信息回应。
 */
export async function requestAmllLyricInfo(): Promise<void> {
  await broadcastIslandsSync(REQUEST_TOPIC, "");
}

/** 在取歌词的窗口里注册一次：收到请求就把自己缓存的命中信息重发。 */
export async function initAmllInfoResponder(): Promise<UnlistenFn> {
  return onIslandsSync((event) => {
    if (event.topic !== REQUEST_TOPIC) return;
    // 没取过歌词的窗口不要答（空信息比乱答好）；取过但没命中的窗口照实答 null
    if (!hasPublished) return;
    void publishAmllLyricInfo(cachedInfo);
  });
}

/** 订阅命中信息（可能收到 null = 当前曲目未命中/已回落其它源）。 */
export async function onAmllLyricInfo(
  handler: (info: AmllLyricInfo | null) => void
): Promise<UnlistenFn> {
  return onIslandsSync((event) => {
    if (event.topic !== TOPIC) return;
    if (!event.payload) {
      handler(null);
      return;
    }
    try {
      const parsed = JSON.parse(event.payload) as AmllLyricInfo;
      if (parsed && typeof parsed.file === "string") handler(parsed);
    } catch {
      // 坏载荷直接忽略：这行只是展示用
    }
  });
}

import { useSyncExternalStore } from "react";
import type { LyricsProvider } from "./lyrics";

/**
 * 「当前这批歌词来自哪个源」的跨组件小状态。
 *
 * 为什么不做成 props 或 settings：渲染层只有 `LyricsBlock` / 胶囊两处需要它，
 * 但它们与 `useMusic` 之间隔着 3~4 层 props（MinimalContent → MediumContent →
 * ExpandedContent → MusicPage → MusicDetailView），一路传只为了挑一个偏移量不值得。
 *
 * 为什么不做成 zustand store：它不是一个可以独立设置的东西 —— 唯一写入方是
 * useMusic 取到歌词的那一刻，读方只关心「最近一次取到的源」，模块级单值足够，
 * 也天然跟着窗口（每个岛各有自己的 JS 上下文）隔离。
 */
let currentProvider: LyricsProvider | null = null;
const listeners = new Set<() => void>();

export function setLyricsProvider(provider: LyricsProvider | null): void {
  if (currentProvider === provider) return;
  currentProvider = provider;
  listeners.forEach((notify) => notify());
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

function snapshot(): LyricsProvider | null {
  return currentProvider;
}

/** 当前歌词来源（可能为 null：还没取到 / 已清空）。 */
export function useLyricsProvider(): LyricsProvider | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

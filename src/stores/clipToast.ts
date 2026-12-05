import { useSyncExternalStore } from "react";

/**
 * 岛内剪贴板提示的「直接投递」通道。
 *
 * 早先的提示绕一圈：前端 invoke 一个命令 → Rust `emit` → 岛再 `listen` 回来。
 * 链路里任何一环静默失败（事件名、窗口不在监听、命令报错被 catch 吞掉），
 * 用户看到的就是「没有任何提示」，而且很难定位。
 *
 * 岛内剪贴板页本来就在主岛窗口里，直接一进一出：调用方写这条通道，
 * 岛用 `useSyncExternalStore` 订阅即可 —— 不经 IPC、不会再丢。
 * 只有「鼠标旁 2.5 秒小窗」那种跨窗口形态仍然走 Rust 命令。
 */
export interface ClipToast {
  title: string;
  text: string;
  image: string | null;
  /** 同一条提示重复 push 时也要触发订阅（时间戳可能相同）。 */
  seq: number;
}

let current: ClipToast | null = null;
let seq = 0;
const listeners = new Set<() => void>();

export function pushClipToast(title: string, text: string, image: string | null = null): void {
  seq += 1;
  current = { title, text, image, seq };
  for (const listener of listeners) listener();
}

export function clipToastSnapshot(): ClipToast | null {
  return current;
}

export function subscribeClipToast(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 组件里用这个（服务端没有快照时返回 null，这里永远有 = 简单实现）。 */
export function useClipToast(): ClipToast | null {
  return useSyncExternalStore(subscribeClipToast, clipToastSnapshot, clipToastSnapshot);
}

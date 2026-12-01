import { invoke } from "@tauri-apps/api/core";
import type { MusicData } from "../types/music";
import { useSettings } from "../stores/settings";

/**
 * 当前音乐白名单。取不到（store 还没 hydrate）时退回空数组，
 * 后端空白名单 = 旧行为（不过滤），不会因为这里报错就没歌可放。
 */
function currentWhitelist(): string[] {
  try {
    return useSettings.getState().settings.musicWhitelist ?? [];
  } catch {
    return [];
  }
}

/**
 * 从 Rust SMTC 后端获取当前音乐播放信息。
 * 直接调用 Tauri command，不再需要 Python sidecar。
 *
 * `whitelist` 传给后端做会话挑选：非空时优先返回白名单播放器的会话。
 * 浏览器（不在白名单）放视频抢走系统 current session 时，音乐页仍显示音乐，
 * 不用等用户切歌才恢复。
 */
export async function fetchMusic(whitelist: string[] = currentWhitelist()): Promise<MusicData> {
  try {
    const data = await invoke<MusicData>("get_music", { whitelist });
    return data;
  } catch (err) {
    console.error("[music] invoke get_music failed:", err);
    return {
      active: false,
      app_name: null,
      title: null,
      artist: null,
      album: null,
      cover_url: null,
      playing: false,
      position: 0,
      duration: 0,
      timeline_lut: null,
      timestamp: Date.now(),
    };
  }
}

/**
 * SMTC 播放控制 — 通过 Tauri command 转发到 Rust 后端。
 *
 * 同样带白名单：控制必须发给「页面上显示的那个播放器」，
 * 否则会出现「显示酷狗、暂停键却暂停了浏览器」。
 */
export async function controlMusic(
  action: "play" | "pause" | "toggle" | "stop" | "next" | "prev",
  whitelist: string[] = currentWhitelist()
): Promise<{ ok: boolean; error?: string }> {
  try {
    await invoke("control_music", { action, whitelist });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

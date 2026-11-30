// 音乐播放器状态类型定义
// 数据源: Rust SMTC (windows crate 直调 GlobalSystemMediaTransportControlsSessionManager)

export interface MusicData {
  active: boolean;
  app_name: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  /** 封面 (base64 data URL 或 iTunes URL, 可能为 null) */
  cover_url: string | null;
  /** 封面状态: ok=正常, no-thumbnail=源没发布, open-failed=读取失败, too-large=超8MB */
  cover_status?: "ok" | "no-thumbnail" | "open-failed" | "read-failed" | "too-large" | null;
  playing: boolean;
  /**
   * SMTC 原始播放状态（Rust `MusicInfo::status`）：playing / paused / stopped / closed / opened / changing / unknown。
   *
   * 为什么需要它：`playing` 把「暂停 / 停止 / 未知」全压成 false，而酷狗这类
   * 不上报时间线的播放器没有进度可参照，过去只能「有会话就当作在播」兜底，
   * 于是暂停后进度条还在走。有了原始状态才能分辨真假。
   */
  status?: string | null;
  /** 进度 (秒) */
  position: number;
  /** 总时长 (秒, 优先级链: LRCLIB > SMTC合理值 > 歌词推算 > sameTrack) */
  duration: number;
  /** timeline 最后更新时间戳 (Unix ms) — 位置外推和 seek 检测的基准 */
  timeline_lut?: number | null;
  /** SMTC MinSeekTime (秒, 可能 0) */
  min_seek?: number | null;
  /** SMTC MaxSeekTime (秒, 可能 0) — duration 兜底: MaxSeek-MinSeek */
  max_seek?: number | null;
  /** 诊断信息：系统媒体服务不可用时给出原因 */
  diag?: string | null;
  /** 诊断信息：这一拍选会话的全过程（哪个会话、标题/歌手、挑中路径） */
  sessions_diag?: string | null;
  timestamp: number;
}

export type PlaybackStatus = "playing" | "paused" | "stopped" | "unknown";

/**
 * 歌词「时钟」：把播放进度换算成歌词渲染用的位置。
 *
 * 为什么需要单独一层：播放器上报的 position 与**耳朵听到的声音**并不总是同一基准 ——
 *   · QQ/网易云/酷狗各自的上报延迟不同（用户实测三者偏移量都不一样）；
 *   · 蓝牙/无线耳机整条链路还会再加一截（设备解码 + 传输），几十到几百毫秒；
 *   · SMTC 的 position 是「时间戳 + 推算」出来的，本身也不是逐帧精确。
 * 表现就是：歌词整体早于或晚于歌声音。设置里的「全局时间偏移」就是给这件事
 * 一个整体平移量，而不去动歌词数据本身（改数据要重新取一次，且会掩盖真问题）。
 *
 * 符号约定（**与设置页文案一致，别改**）：
 *   offsetMs > 0 → 歌词**延后**（屏幕比声音早，等一会儿再显示）
 *   offsetMs < 0 → 歌词**提前**（屏幕比声音晚，提前显示）
 * 实现上就是 `position - offset`：行 `L` 出现的真实时间变成 `L + offset`。
 */
export function lyricPositionMs(
  positionSeconds: number | null | undefined,
  offsetMs: number | null | undefined
): number {
  const base = (positionSeconds || 0) * 1000;
  return base - (offsetMs || 0);
}

/**
 * 歌词最终来自哪个平台的「平台偏移」。
 *
 * 只认三家播放器自带的歌词源：这三家的 position 上报基准实测差到几百毫秒，
 * 需要一个单独的量；Folia / Now Playing / AMLL / lrclib 给的是本机播放器或
 * 独立数据库的时间轴，没有平台基线问题，返回 0（只吃全局偏移）。
 */
export function platformOffsetFor(
  provider: string | null | undefined,
  offsets: { kugou: number; netease: number; qqmusic: number } | null | undefined
): number {
  if (!offsets) return 0;
  switch (provider) {
    case "kugou":
      return offsets.kugou || 0;
    case "netease":
      return offsets.netease || 0;
    case "qqmusic":
      return offsets.qqmusic || 0;
    default:
      return 0;
  }
}

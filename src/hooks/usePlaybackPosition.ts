import { useEffect, useRef, useState } from "react";

/**
 * 播放位置平滑器：把播放器上报的 position 变成「只前进、可对齐」的时钟。
 *
 * 实测依据（QQ 音乐，SMTC 采样 20s）：位置是**阶梯**的 —— 每 ~0.33s 才更新一次，
 * 一次跳 0.2–0.6s（最大台阶 0.61s），期间保持不动。直接拿它选歌词行/画逐字，
 * 每个台阶前都有 0.3–0.6s 的「样本落后于真实时间」，台阶一到又猛跳；
 * 旧实现按「偏差 > 300ms 就对齐」处理，于是每轮都往回匀一下 ——
 * 这正是「已唱的字闪回」和「刚切下一句又跳回上一句」的来历。
 *
 * 现在的策略：时钟按真实时间连续前进，采样只做**变速校正**，不做回退。
 * - 正向偏差 > FORWARD_SNAP（拖动/跳转）：立即对齐；
 * - 反向偏差 > SEEK_SNAP（换歌/大幅回拖）：立即对齐；
 * - 其余负偏差：让时钟**慢下来**（最低 0.35 倍速）等采样追上，绝不倒退；
 * - 小的正偏差：每帧靠近 12%，几帧内收敛。
 * - 非播放：直接跟随采样（暂停中拖进度条要立刻响应）。
 */
const FORWARD_SNAP = 900;
const SEEK_SNAP = 1500;

export function usePlaybackPosition(positionMs: number, playing: boolean): number {
  const sampleRef = useRef(positionMs);
  sampleRef.current = positionMs;

  const clockRef = useRef({ ms: positionMs, at: 0 });
  const [displayMs, setDisplayMs] = useState(positionMs);

  useEffect(() => {
    if (!playing) {
      clockRef.current = { ms: sampleRef.current, at: 0 };
      setDisplayMs(sampleRef.current);
      return;
    }

    const clock = clockRef.current;
    // 重新起跑时不要把停下时的时长算成进度
    clock.ms = Math.max(clock.ms, sampleRef.current);
    clock.at = performance.now();

    let raf = 0;
    const step = (now: number) => {
      const dt = Math.max(0, now - clock.at);
      clock.at = now;

      const drift = sampleRef.current - clock.ms;
      if (drift > FORWARD_SNAP || drift < -SEEK_SNAP) {
        clock.ms = sampleRef.current;
      } else if (drift < 0) {
        // 采样落后（阶梯的中段）：放慢时钟去等，不往回跳
        clock.ms += dt * Math.max(0.35, 1 + drift / 1200);
      } else {
        clock.ms += dt;
        clock.ms += drift * 0.12;
      }

      setDisplayMs(clock.ms);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  return displayMs;
}

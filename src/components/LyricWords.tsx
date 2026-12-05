import { useEffect, useRef, useState } from "react";
import type { LyricWord } from "../types/lyrics";
import { prefersReducedMotion } from "../utils/motion";

interface LyricWordsProps {
  /** 逐字时间轴（Folia / Now Playing / AMLL TTML 等源给出） */
  words: LyricWord[];
  /** 当前播放位置（毫秒） */
  positionMs: number;
  /** 未唱部分的颜色 —— 即"整行高亮"的封面主色 */
  lineColor: string;
  /** 已唱 / 正在唱的颜色 —— 封面主色的互补色 */
  wordColor: string;
  /** 未唱部分的透明度，默认 0.5 */
  dimUnsung?: number;
  /** 是否正在播放：暂停时不做补间，直接用采样位置（否则暂停后扫字还会往前爬） */
  playing?: boolean;
}

/**
 * 逐字（卡拉OK）进度渲染 —— 展开态歌词首行与胶囊态共用同一份实现。
 *
 * 三种状态：
 * - 已唱（positionMs >= end_ms）：wordColor；
 * - 正在唱（start_ms <= positionMs < end_ms）：双层 span，底色 lineColor、
 *   上层 wordColor 用 `clipPath: inset(0 X% 0 0)` 裁出已唱比例，看似"扫字"；
 * - 未唱：lineColor 压暗。
 *
 * ## 为什么不是"每 66ms 跳一次"
 *
 * 调用方的位置是 66ms 采样（useMusic 的 TICK_INTERVAL），直接拿 sample 算
 * clipPath，一个短字只有 2~3 帧，视觉上是"一格一格跳"。这里做一层**补间**：
 *
 * - 采样值一变就重锚（seek / 切行 / 暂停恢复都会走到），锚点记 `(位置, 真实时刻)`；
 * - 播放期间用 rAF 按真实时间在锚点之后插值，于是每帧都能算出当前进度，
 *   66ms 的采样间隔被填满；
 * - 插值**封顶到正在唱的那个字的结束时间**，绝不越过它提前点亮后面的字；
 *   下一次采样到了，自然从封顶点继续；
 * - 暂停 / `prefers-reduced-motion` 时完全走静态采样值（不补间），
 *   暂停后画面就定在那里。
 *
 * 不再叠 CSS transition：本组件每帧重算，过渡只会产生拖影。
 */
export default function LyricWords({
  words,
  positionMs,
  lineColor,
  wordColor,
  dimUnsung = 0.5,
  playing = true,
}: LyricWordsProps) {
  // 采样位置（每 66ms 变一次）通过 ref 交给 rAF 循环读，避免 effect 每帧重启
  const sampleRef = useRef(positionMs);
  sampleRef.current = positionMs;
  // 平滑时钟：单调递增的播放时间，只由 rAF 推进；采样只做「软校正」
  const clockRef = useRef({ ms: positionMs, at: performance.now() });
  const [smoothMs, setSmoothMs] = useState(positionMs);
  const reducedRef = useRef(prefersReducedMotion());

  useEffect(() => {
    // 暂停：直接跟采样（暂停后扫字不能再往前爬；拖动进度条要立刻反映）
    if (!playing) {
      clockRef.current = { ms: sampleRef.current, at: performance.now() };
      setSmoothMs(sampleRef.current);
      return;
    }

    // 减少动效：不补间，但也不允许回退（回退就是闪）
    if (reducedRef.current) {
      const next = Math.max(sampleRef.current, clockRef.current.ms);
      clockRef.current = { ms: next, at: performance.now() };
      setSmoothMs(next);
      return;
    }

    const clock = clockRef.current;
    // 从暂停切回播放时，clock.at 可能停在几分钟前；先重置起点，
    // 否则第一帧会把「暂停时长」当成播放进度一口气推过去。
    clock.ms = Math.max(clock.ms, sampleRef.current);
    clock.at = performance.now();

    let raf = 0;
    const step = () => {
      const now = performance.now();
      clock.ms += now - clock.at;
      clock.at = now;

      const drift = sampleRef.current - clock.ms;
      if (drift > 300 || drift < -400) {
        // 拖动 / 跳转：立即对齐（上游 usePlaybackPosition 已把偶发回退吸收掉，
        // 能传到这里的大幅回退都是确认过的事件）
        clock.ms = sampleRef.current;
      } else if (drift > 0) {
        // 正常播放：只慢慢拉回采样，绝不后退 —— 采样抖动（SMTC 位置量化）
        // 若直接覆盖时钟，就会表现为「扫字忽快忽慢 + 已唱的字闪回未唱」。
        clock.ms += drift * 0.12;
      }

      setSmoothMs(clock.ms);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // 不用采样值直接算进度：用单调平滑时钟，逐字颜色只会「往前」，不会闪回
  const displayMs = smoothMs;

  return (
    // 逐字行整体加粗（600）：字级高亮要在一行里读出"唱到哪"，但**粗细不能在
    // 已唱/未唱之间变化** —— 粗体字宽不同，逐字切换会让后面的字左右跳动。
    // 所以粗细统一挂在容器上，两种状态的排版宽度完全一致。
    <span className="lyric-words" style={{ whiteSpace: "pre", fontWeight: 600 }}>
      {words.map((word, index) => {
        const sung = displayMs >= word.end_ms;
        const active = !sung && displayMs >= word.start_ms;

        if (sung) {
          return (
            <span key={index} style={{ color: wordColor, opacity: 0.95 }}>
              {word.text}
            </span>
          );
        }

        if (!active) {
          return (
            <span key={index} style={{ color: lineColor, opacity: dimUnsung }}>
              {word.text}
            </span>
          );
        }

        const span = Math.max(0, word.end_ms - word.start_ms);
        const progress =
          span > 0 ? Math.min(1, Math.max(0, (displayMs - word.start_ms) / span)) : 1;

        return (
          <span
            key={index}
            style={{ position: "relative", display: "inline-block", whiteSpace: "pre" }}
          >
            <span style={{ color: lineColor, opacity: dimUnsung }}>{word.text}</span>
            <span
              aria-hidden="true"
              style={{
                position: "absolute",
                inset: 0,
                whiteSpace: "pre",
                color: wordColor,
                clipPath: `inset(0 ${(1 - progress) * 100}% 0 0)`,
              }}
            >
              {word.text}
            </span>
          </span>
        );
      })}
    </span>
  );
}

import { useEffect, useRef, useState, useCallback } from "react";
import { getCurrentWindow, LogicalSize, LogicalPosition } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSettings } from "../stores/settings";
import { useI18n } from "../languages";
import { type HorizontalPosition, type IslandState, THEME_PRESETS } from "../types";
import QuickSettings from "./QuickSettings";
import TimePage from "../pages/TimePage";
import WeatherPage from "../pages/WeatherPage";
import MusicPage from "../pages/MusicPage";
import CalendarPage from "../pages/CalendarPage";
import SchedulePage, { focusScheduleDate } from "../pages/SchedulePage";
import NotificationPage from "../pages/NotificationPage";
import ClipboardPage from "../pages/ClipboardPage";
import NotificationAlert from "./NotificationAlert";
import IslandTooltip from "./IslandTooltip";
import { fetchNotifications } from "../services/notifications";
import { listMonitors, monitorRect, type MonitorInfo } from "../services/monitors";
import { listenBridge } from "../services/bridge";
import { showClipboardToast } from "../services/clipboard";
import { playClipboardSound } from "../services/audio";
import { record } from "../services/appLog";
import { useClipToast } from "../stores/clipToast";
import { isBlacklisted, type NotificationItem } from "../types/notification";
import type { Occurrence } from "../types/schedule";
import { startScheduleReminders } from "../services/reminderScheduler";
import { sendNotification } from "../services/notify";
import { playPromptSound, startAlarm, stopAlarm } from "../services/audio";
import PageIndicator from "./PageIndicator";
import AudioWaveLine from "./AudioWaveLine";
import LyricCrossfade from "./LyricCrossfade";
import LyricWords from "./LyricWords";
import { lineWords } from "../utils/lyricSweep";
import { lyricPositionMs, platformOffsetFor } from "../utils/lyricClock";
import { useCoverAccent } from "../hooks/useCoverAccent";
import { usePlaybackPosition } from "../hooks/usePlaybackPosition";
import { MOTION, PAGE_SHIFT, STATE_ORDER, easeOut, motionFactor, motionMs, prefersReducedMotion } from "../utils/motion";
import { normalizeHotkey } from "../utils/hotkeys";
import { useMotionDirection } from "../hooks/useMotionDirection";
import { useWeather } from "../hooks/useWeather";
import { useMusic } from "../hooks/useMusic";
import { useScrub, isPointerHeld } from "../hooks/useScrub";
import { controlPlayback } from "../services/playbackControl";
import { isStageControlActive } from "../services/playbackSources/stage";
import { getCurrentLyric } from "../services/lyrics";
import { useLyricsProvider } from "../services/lyricsRuntime";
import { getWeatherIcon } from "./Icons";
import type { WeatherData } from "../types/weather";
import type { MusicData } from "../types/music";
import type { LyricLine } from "../types/lyrics";
import {
  MEDIUM_PAGES,
  EXPANDED_PAGES,
  MEDIUM_MUSIC_INDEX,
  SETTINGS_PAGE_INDEX,
  isLastMediumPage,
  isLastExpandedPage,
  expandedPageOnReturn,
  mediumPageOnReturn,
  indexOfPage,
} from "../utils/pages";
import { canScrollElement, findScrollableAncestor } from "../utils/scroll";
import { islandThemeVars } from "../utils/themeVars";
import { formatClock, formatHm } from "../utils/format";

// 页面路由全部集中在 utils/pages.ts（顺序、总数、跨态回落规则）
// —— 这里不再写死 `currentPage === 2` 这类魔法数字，加页/调序才不会静默失效。

// 固定尺寸
const MINIMAL_H = 56;
/**
 * 条状隐藏时的窗口高度。
 *
 * 可见的条 ≈ 6px（内层上下各内缩 2px、再加 1px 描边），其余是给阴影留的余量 ——
 * 比"一条线"粗一点，贴近屏幕顶边时才看得出那里有个东西。
 */
const STRIP_H = 10;
const MEDIUM_H = 74;

/**
 * 丝线（`AudioWaveLine`）的统一加粗倍率。
 *
 * 所有线性动效的 `strokeWidth` 都乘它 —— 那 5 处字面量（0.7 / 0.75 / 0.85 / 0.9 / 1）
 * 表达的是**层次关系**（哪条该比哪条细），不是绝对值，所以整体加减应该调这一个数，
 * 而不是去改 5 个字面量（那样很容易把层次改乱）。
 *
 * 用户 2026-10-11 要求"稍微加粗一点"：0.3px 级别的改动在低透明度发丝线上根本看不出来，
 * 所以取 1.35（约 +0.25~0.35px）。`vectorEffect="non-scaling-stroke"` 保证这是**真实像素**，
 * 不随 viewBox 缩放。
 */
const WAVE_THICKNESS_SCALE = 1.35;
const EXPANDED_W = 530; // 原 420：日历页左右分栏 + 更大的「休/班」徽标需要更宽的画布
const EXPANDED_H = 280; // 原 220：日历页上下不再拥挤
/**
 * 新通知提醒的高度 —— 比展开态矮得多，因为它只显示一条通知
 * （应用名 + 标题 2 行 + 正文 2 行）。宽度沿用 EXPANDED_W，视觉上与展开态一致。
 */
/**
 * 新通知提醒的高度范围。
 *
 * 实际高度**不写死**：由 Island 测量提醒内容的真实高度后再钳制到这个区间，
 * 所以短通知（只有标题）得到一个矮窗口，长通知（标题+正文多行）得到高窗口。
 */
const ALERT_MIN_H = 68;
const ALERT_MAX_H = 140;
/** minimal 态有音乐时自动拉长宽度（让封面 + 歌名 + 时间能装下） */
const MINIMAL_W_WITH_MUSIC = 320;
/**
 * 展开态给窗口阴影预留的四周留白。
 * 岛本体原来 inset:0 填满整个窗口，18px 的阴影只能画出 3px 就被窗口边界裁断，
 * 在四周形成一圈"硬"的深色边（用户看到的长方形黑边的一部分）。
 * 现在窗口 = 岛本体 + 两侧留白，阴影有空间自然扩散。
 */
const SHADOW_PAD = 12;

/**
 * 「内容滚到边缘 → 升级成翻页手势」的两个门槛（见 handleWheel）。
 *
 * EDGE_QUIET_MS：距上一次"内容真的滚动"至少隔这么久，才承认这是新的手势。
 *   触控板惯性可达数百毫秒，期间 delta 会继续往同一个方向泼，
 *   旧实现一句话就把整页切走了 —— 这就是"滚通知列表容易误翻页"的根因。
 * FLICK_WINDOW_MS / FLICK_PX：什么算"快速连续滚多级滚轮"（用户口径）。
 *   在同一方向上一串滚轮间隔不超过 FLICK_WINDOW_MS、且累计滚过 FLICK_PX 才算；
 *   一次一格的慢滚永远到不了 180px，于是只会滚内容、不会翻页。
 *   180px ≈ 两次标准滚轮格（每格 ~100px），也就是"连着滚两下以上"。
 */
const EDGE_QUIET_MS = 220;
const FLICK_WINDOW_MS = 200;
const FLICK_PX = 180;

/**
 * 最大态（设置页）尺寸 = 展开态尺寸（**含四周 SHADOW_PAD 留白**）。
 *
 * 用户要求：「最大态(设置页)的尺寸改为与展开态相同」。所以这里直接从展开态常量推导，
 * 窗口 554×304、岛体 530×280 —— 与展开态逐像素一致；从展开态滚进设置页时窗口尺寸
 * 完全不变（不再有 520→554 的跳变）。
 *
 * ⚠️ 光把窗口改大不够：必须让 maximal 也走 `isExpandedLayout` 那套几何
 *    （outerStyle.inset=SHADOW_PAD、innerPad=3），否则窗口变大而岛体尺寸不变，
 *    圆角岛四周会露出一圈透明留白。
 * ⚠️ 窗口高度 304 仍在 tauri.conf.json 的 maxHeight=320 之内，不会被系统钳掉。
 */
const MAXIMAL_W = EXPANDED_W + SHADOW_PAD * 2;
const MAXIMAL_H = EXPANDED_H + SHADOW_PAD * 2;

const appWindow = getCurrentWindow();

/**
 * 失焦态是否按"有音乐"呈现。
 *
 * **窗口宽度与内容分支必须用这一个判据**（暂停也算：内容仍在显示封面/歌名/歌手/歌词，
 * 窗口就必须保持 MINIMAL_W_WITH_MUSIC 的两行宽度）。
 * 历史 bug：窗口用 `active && playing`（暂停 → 220px）、内容用 `active && title`
 * （暂停仍渲染音乐两行），于是暂停时把音乐布局塞进了 220 宽的胶囊里。
 */
function showsMusic(music: MusicData | null | undefined): music is MusicData {
  return Boolean(music?.active && music.title);
}

export default function Island() {
  const { settings, state, setState, currentPage, setCurrentPage } =
    useSettings();
  const { t } = useI18n();

  /**
   * 多显示器多选：镜像岛窗口（`island-1`…）和主窗口（`main`）加载同一份前端，
   * 靠窗口 label 区分「我是哪一块」。全局副作用（注册快捷键、发系统通知、闹钟声）
   * 只由主窗口做，否则每多一台显示器就多发一份通知/多响一次。
   */
  const windowLabel = appWindow.label;
  const isPrimaryIsland = windowLabel === "main";
  /**
   * 岛内提醒（HTTP 回环桥推送、通知历史、日程到点）是否允许在**这块**岛上弹。
   *
   * 「通知 → 新通知提醒 → 副岛通知」关着时只有主岛弹；开着时每块岛都弹。
   * 声音不经过这里：提示音/闹钟永远只在主岛响，避免重音。
   * 放在组件顶部是因为桥监听、日程回调、通知轮询三处都要用，且桥监听是常驻 effect，
   * 必须通过 ref 读最新值（见下面的 canAlertRef）。
   */
  const canAlertNotifications = isPrimaryIsland || settings.notifySecondaryIslands;
  const canAlertRef = useRef(canAlertNotifications);
  canAlertRef.current = canAlertNotifications;
  // 共享天气数据源 —— 一处 fetch, minimal/medium 两态共用
  const { data: weatherData } = useWeather();
  // 共享音乐数据源
  const { data: musicData, lyrics } = useMusic();
  const hoverTimerRef = useRef<number | null>(null);
  const collapseTimerRef = useRef<number | null>(null);
  // expanded 态当前页（仅 UI 局部状态，不进 store；默认音乐页）
  const [expandedPage, setExpandedPage] = useState(0);
  /**
   * 跨态回落记忆：从某个态"往上滚"时回到原来那一页，而不是固定回首页。
   * - lastExpandedPageRef：进入设置面板(maximal)前所在的展开页 → 从设置页上滚回到它
   * - lastMediumPageRef：进入展开态前所在的悬浮页 → 从展开态上滚回到它
   * 用 ref 而不是 state：只做"记住上次位置"，不需要触发重渲染。
   */
  const lastExpandedPageRef = useRef(0);
  const lastMediumPageRef = useRef(MEDIUM_MUSIC_INDEX);
  /** 设置面板是从哪个态进来的 —— 决定上滚时该回展开态还是悬浮态 */
  const maximalFromRef = useRef<"expanded" | "medium">("expanded");

  /**
   * 新通知提醒：短暂把岛当成展开态来显示一条通知。
   *
   * 关键点：**不改 `state`**。用户的导航状态（minimal/medium/expanded/maximal 与当前页）
   * 保持不变，提醒只是临时借用展开态的尺寸与一层覆盖内容，收起后就回到原样。
   * 尺寸由 getSize() 里的 `alert ? 展开尺寸 : 正常尺寸` 决定，所以窗口会跟着变大再缩回。
   */
  const [alertItem, setAlertItem] = useState<NotificationItem | null>(null);
  /** 岛内直投的剪贴板提示（见 src/stores/clipToast.ts）。 */
  const clipToast = useClipToast();
  /** 已经弹过的提示序号（防止同一句提示因重渲染被反复弹出）。 */
  const clipToastHandledRef = useRef<number>(-1);
  /**
   * 提醒是否正在"退场"。
   *
   * 出场必须与入场对称（淡出 + 轻微上移），所以收起时先标记 leaving 让它淡出
   * MOTION.alertOut 毫秒，再真正卸载。leaving 期间 `alertActive` 已为 false，
   * 于是窗口开始收缩、底层内容同时淡回来 —— 三个动作叠成一次"收起"。
   */
  const [alertLeaving, setAlertLeaving] = useState(false);
  const alertTimerRef = useRef<number | null>(null);
  const alertLeaveTimerRef = useRef<number | null>(null);
  /** 提醒是否正在"占用"岛（退场中不算：那段时间窗口该收缩、底层内容该淡回来） */
  const alertActive = alertItem !== null && !alertLeaving;
  /** 剪贴板提示（source = `toast`）固定停 2.5 秒；通知提醒仍按设置。 */
  const alertDelayMs =
    alertItem?.source === "toast" ? 2500 : Math.max(2000, settings.notificationAlertMs);

  /** 指针是否停在提醒上（停住时不自动收起，等移开再重新计时） */
  const alertHoverRef = useRef(false);

  /**
   * 提醒内容的实测高度（ResizeObserver 量出来）。
   *
   * 提醒窗口**不写死高度**：内容长就高、内容短就矮。测的是提醒内容那一层的高度
   * （含它自己的 padding），该层宽度恒等于岛体宽度，所以量出来的高度可直接当窗口高度。
   * 复用同一个 observer：换通知时 React 会复用该 DOM 节点、observer 继续有效。
   */
  const [alertHeight, setAlertHeight] = useState<number | null>(null);
  const alertObserverRef = useRef<ResizeObserver | null>(null);

  /** 回调 ref：挂载/换节点时重新观察，量到的内容高度直接写进 state */
  const alertMeasureRef = useCallback((el: HTMLDivElement | null) => {
    if (alertObserverRef.current) {
      alertObserverRef.current.disconnect();
      alertObserverRef.current = null;
    }
    if (!el) return;
    const measure = () => {
      const measured = Math.round(el.getBoundingClientRect().height);
      if (measured > 0) setAlertHeight((prev) => (prev === measured ? prev : measured));
    };
    measure();
    // 观察尺寸变化：字体/换行/内容变化都能自动跟上
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    alertObserverRef.current = ro;
  }, []);

  // minimal 态有音乐时自动拉长宽度（让封面+歌名+时间能装下）。
  // 说明放在 showAlert 之前：提醒校准动画基准时要按当前态算宽度。
  const hasMusic = showsMusic(musicData);

  /**
   * 显示一条提醒。
   *
   * 两种情况不打扰用户：① 已经处在展开态/设置面板 —— 他正在看岛，弹提醒是噪音，
   * 列表会在下一轮轮询里自己更新；② 用户关了提醒开关（effect 里已拦，这里再兜一层）。
   *
   * ⚠️ 用 `stateRef` 而不是把 `state` 放进依赖：本回调被全局探测 effect 依赖，
   * 一旦随 `state` 变化，探测定时器就会每次状态切换都重建、`seen` 基线反复清零
   * （表现为"提醒时快时慢、偶尔漏弹"）。依赖必须保持稳定。
   */
  const stateRef = useRef(state);
  stateRef.current = state;

  /**
   * 是否正因全屏而隐藏（Rust 侧判定 + 执行 hide，前端只订阅结论）。
   *
   * 用 ref 而不是 state：`showAlert` 被 1200ms 全局探测定时器依赖，一旦跟着
   * 全屏状态重建，探测定时器就会重建、`seen` 基线反复清零（与 stateRef 同理）。
   */
  const fullscreenHiddenRef = useRef(false);

  /**
   * 全屏隐藏的**出场/入场阶段**（`"idle"` = 正常显示）。
   *
   * 为什么需要它：`window.hide()` 是一步到位的，窗口一消失就再也没有东西可以做动效。
   * 所以协议改成两拍 —— Rust 判定到全屏时**先只发事件、不 hide**，
   * 前端把「淡出 + 向上滑出」跑完再回 `commit_fullscreen_hide` 让它真正收起；
   * 恢复方向相反：Rust 先 `show()`（此时前端仍停在收拢态，所以不会闪一下），
   * 发事件 → 前端把窗口滑回来并淡入。
   * Rust 侧另有一条截止兜底，前端没确认也会把岛藏掉（见 fullscreen.rs）。
   */
  const [fsPhase, setFsPhase] = useState<"idle" | "leaving" | "hidden" | "entering">("idle");

  /**
   * 最小态隐藏：指针是否贴近屏幕顶边（由 Rust 轮询光标判定，见 island_reveal.rs）。
   *
   * 隐藏后的窗口对鼠标透明、前端收不到任何鼠标事件，所以「唤起」只能由 Rust 发事件。
   * 收起延迟（1s）放在前端：移开指针后给用户一点反悔时间，也和淡出动效对齐。
   */
  const [topEdgeRevealed, setTopEdgeRevealed] = useState(false);
  const revealTimerRef = useRef<number | null>(null);
  /** 唤起动画期间是否屏蔽 hover 展开（见 handleMouseMove 的注释） */
  const revealHoldRef = useRef(false);
  /** 本轮唤起动画的起点时间，用来判断形变是否已经跑完 */
  const revealAtRef = useRef(0);

  /**
   * 显示器列表（多显示器多选）。
   *
   * 空数组 + `monitorKeys` 为空 = 沿用旧行为：按 `window.screen` 摆，跟随岛所在显示器。
   * 只有用户勾了显示器才会改变摆放基准（见 getTargetPos）。
   */
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  /**
   * 本窗口负责的显示器 key（多显示器多选）。
   *
   * `main` 拿第 1 台、`island-N` 拿第 N+1 台；`null` = 没开多选 / 跟随当前显示器。
   * Rust 在窗口创建时把映射写进静态变量，这里启动时问一次，之后靠
   * `islands://assigned`（勾选顺序变化）重新问。
   */
  const [assignedMonitor, setAssignedMonitor] = useState<string | null>(null);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const refresh = () => {
      void invoke<string | null>("island_monitor_for_window")
        .then((key) => {
          if (!disposed) setAssignedMonitor(key);
        })
        .catch(() => {
          /* 旧构建没有该命令：退化为跟随当前显示器 */
        });
    };

    refresh();
    void listen("islands://assigned", refresh)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        /* 非 Tauri 环境忽略 */
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
    // 勾选顺序/台数变化时重新问一次（Rust 已经按新列表重建过窗口）
  }, [(settings.monitorKeys ?? []).join("|"), settings.multiMonitor]);

  useEffect(() => {
    let disposed = false;
    void listMonitors().then((list) => {
      if (disposed) return;
      setMonitors(list);
      // 显示器拔掉后自动回落：剔除当前已不存在的 key（枚举失败时 list 为空，保持原样）。
      if (list.length === 0) return;
      const { monitorKeys } = useSettings.getState().settings;
      const known = new Set(list.map((m) => m.key));
      const kept = monitorKeys.filter((k) => known.has(k));
      if (kept.length !== monitorKeys.length) {
        useSettings.getState().updateSettings({ monitorKeys: kept });
      }
    });
    return () => {
      disposed = true;
    };
    // monitorKeys / multiMonitor 变化时重取一次：设置页可能刚把失效的 key 剔除、
    // 或用户新勾了一台。用 join 当依赖避免数组换引用就重跑。
  }, [(settings.monitorKeys ?? []).join("|"), settings.multiMonitor]);

  // 把隐藏模式同步给 Rust 检测线程。off 时不轮询；启动也跑一次覆盖静态默认值。
  // 同样只由主岛推（镜像岛未 hydrate 的默认 off 会把用户设的 strip/full 拨回去）。
  useEffect(() => {
    if (!isPrimaryIsland) return;
    void invoke("set_minimal_hidden_mode", { mode: settings.minimalHidden }).catch(() => {
      /* 命令不可用（旧构建）时保持 Rust 侧默认 off，等于不启用该功能 */
    });
  }, [settings.minimalHidden]);

  // 订阅「指针贴近顶边」的结论：进入立即显示，离开延时 1s 收起。
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<{ label?: string; inside: boolean }>("island://top-edge", (e) => {
      if (disposed) return;
      // 多显示器多选时 Rust 对每块岛分别判定，只处理发给自己这块的。
      if (e.payload?.label && e.payload.label !== windowLabel) return;
      if (e.payload?.inside) {
        if (revealTimerRef.current !== null) {
          window.clearTimeout(revealTimerRef.current);
          revealTimerRef.current = null;
        }
        // 指针本来就压在岛上方：先按住 hover，等窗口形变跑完再说（否则展开到一半
        // 会被 hover 顶成 medium，也就是用户看到的"快完成时抽搐一下"）。
        revealHoldRef.current = true;
        revealAtRef.current = performance.now();
        setTopEdgeRevealed(true);
      } else if (revealTimerRef.current === null) {
        revealHoldRef.current = false;
        revealTimerRef.current = window.setTimeout(() => {
          revealTimerRef.current = null;
          setTopEdgeRevealed(false);
        }, 1000);
      }
    }).then((f) => {
      if (disposed) f();
      else unlisten = f;
    });
    return () => {
      disposed = true;
      unlisten?.();
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
    };
  }, []);

  // 把开关同步给 Rust 检测线程。启动时也跑一次 —— 用户持久化过 `false` 的话，
  // Rust 的静态默认值（true）必须被覆盖，否则关了的功能下次启动又生效。
  // 只由主岛推：镜像岛刚挂载时 store 还没 hydrate，会拿默认值把开关又拨成 true。
  useEffect(() => {
    if (!isPrimaryIsland) return;
    void invoke("set_fullscreen_hide", { enabled: settings.hideOnFullscreen }).catch(() => {
      /* 命令不可用（旧构建）时保持 Rust 侧默认值即可，不必打扰用户 */
    });
  }, [settings.hideOnFullscreen]);

  // 全局快捷键：启动时把持久化键位推给 Rust 注册，改键时重注册
  // （注册是"先注销旧键再注册"，重复调用幂等）。键被占用不走 invoke 异常 ——
  // Rust 发 hotkey://error 事件；快捷键设置页挂载时会重推一遍注册，
  // 把错误拉到它的监听期间显示出来。
  useEffect(() => {
    // 镜像岛不注册快捷键：全局快捷键是进程级的，多窗口重复注册会互相顶掉。
    if (!isPrimaryIsland) return;
    void invoke("set_hotkeys", {
      quit: normalizeHotkey(settings.hotkeyQuit, settings.distinguishSideKeys),
      toggle: normalizeHotkey(settings.hotkeyToggle, settings.distinguishSideKeys),
    }).catch(() => {
      /* 命令不可用（旧构建）时没有全局快捷键，不影响其它功能 */
    });
  }, [settings.hotkeyQuit, settings.hotkeyToggle, settings.distinguishSideKeys]);

  // 订阅 Rust 的全屏结论。窗口隐藏期间 WebView 照常跑 JS，所以这里能实时收到。
  //
  // 多显示器下 Rust 是**按窗口**判定的（前台窗口全屏只影响它所在那块屏的岛），
  // 所以事件带 label：不是本窗口的就忽略，避免第二屏的岛把第一屏的岛也收起来。
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen<{ label?: string; hidden: boolean }>("fullscreen://changed", (e) => {
      const payload = e.payload ?? { hidden: false };
      // 没带 label = "全体"（开关关闭等兜底广播），带 label 就只认自己的。
      if (payload.label && payload.label !== windowLabel) return;
      const gone = payload.hidden === true;
      // 提醒抑制与动画无关、必须**立即**生效，所以先落到 ref 上
      fullscreenHiddenRef.current = gone;
      setFsPhase(gone ? "leaving" : "entering");
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        /* 事件系统不可用时退化为"全屏期间照常弹提醒"，不影响其它功能 */
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [windowLabel]);

  /**
   * Win+V 双向开关（可选，默认关闭 —— 设置 → 剪切板 里打开）。
   *
   * Rust 侧的低级键盘钩子会吞掉 Win+V 并发 `clipboard:toggle`：第一下从当前状态
   * 跳到剪贴板页，第二下**退回原状态**（原来是什么态、哪一页，就回哪里）。
   * 这里把「进去之前在哪」记在 `clipboardReturnRef`，而不是改动导航惯例。
   *
   * 副岛（island-1…）不响应：全局钩子只有一个，主窗口处理即可，否则每块岛都跳一次。
   */
  const clipboardReturnRef = useRef<{
    state: IslandState;
    mediumPage: number;
    expandedPage: number;
  } | null>(null);
  useEffect(() => {
    if (!isPrimaryIsland) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen("clipboard:toggle", () => {
      const clipIndex = indexOfPage(EXPANDED_PAGES, "clipboard");
      const inside = stateRef.current === "expanded" && expandedPage === clipIndex;
      if (inside) {
        const back = clipboardReturnRef.current;
        clipboardReturnRef.current = null;
        if (!back) {
          setExpandedPage(0);
          setState("expanded");
          return;
        }
        if (back.state === "expanded") {
          setExpandedPage(back.expandedPage);
          setState("expanded");
        } else {
          setExpandedPage(back.expandedPage);
          setCurrentPage(back.mediumPage);
          setState(back.state);
        }
        return;
      }
      clipboardReturnRef.current = {
        state: stateRef.current,
        mediumPage: currentPage,
        expandedPage,
      };
      setExpandedPage(clipIndex);
      setState("expanded");
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        /* 事件系统不可用：Win+V 只是不生效，不影响其它功能 */
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
    // expandedPage/currentPage 进依赖：闭包里要读当时的值，而重新订阅很便宜
  }, [isPrimaryIsland, expandedPage, currentPage, setState, setCurrentPage]);

  /**
   * 复制/粘贴提示（`clipboard://toast`）：复用岛自己的「新通知提醒」层。
   *
   * 用户指出「鼠标旁未出现带内容的提示，其实调用当前已有的通知窗口最简单」——
   * 之前用 `clip-preview` 自建了一个固定时长提示窗，在别人的应用里粘贴时
   * 既容易抢不到焦点、也容易被自己收起。这里直接走 `alertItem`：
   * 与通知提醒同一套展开/收起动画、停留时长、悬停不收起、跟随主题。
   *
   * 与通知提醒的唯一差别：**展开态也要显示**（用户正在用岛内剪贴板页时，
   * 点了复制也得有反馈），所以直接 `setAlertItem`，不经过 `showAlert` 的拦截。
   */
  useEffect(() => {
    if (!isPrimaryIsland) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen<{ title: string; text: string; image?: string | null }>(
      "clipboard://toast",
      (event) => {
        const { title, text, image } = event.payload;
        const item: NotificationItem = {
          id: -Date.now(),
          appId: "tauriisland.clipboard",
          appName: t("clipboard.page.title"),
          title,
          body: text,
          createdAt: Math.floor(Date.now() / 1000),
          kind: "toast",
          source: "toast",
          icon: image ?? undefined,
        };
        if (alertLeaveTimerRef.current !== null) {
          window.clearTimeout(alertLeaveTimerRef.current);
          alertLeaveTimerRef.current = null;
        }
        setAlertLeaving(false);
        alertHoverRef.current = false;
        setAlertHeight(null);
        setAlertItem(item);
      }
    )
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        /* 事件不可用：只是少了提示，不影响复制粘贴本身 */
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [isPrimaryIsland, t]);

  /**
   * 岛内提示直投通道（`src/stores/clipToast.ts`）。
   *
   * 复制/粘贴发生在岛内剪贴板页时，提示由页面直接 push 到这里，
   * 不再绕 `invoke → Rust emit → listen` 那一圈 IPC —— 那一圈任意一环
   * 静默失败，用户看到的就是「没有任何提示」。
   */
  useEffect(() => {
    if (!isPrimaryIsland || !clipToast) return;
    // 只按 seq 去重：`clipToast` / `t` 每次渲染都是新引用，若把它们放进依赖，
    // effect 会反复重跑、每次都换一个 id 重新 setAlertItem —— 提醒的收起计时器
    // 被无限重置，表现就是「通知窗一直显示、不会销毁」（用户反馈）。
    if (clipToastHandledRef.current === clipToast.seq) return;
    clipToastHandledRef.current = clipToast.seq;
    const item: NotificationItem = {
      id: -Date.now(),
      appId: "tauriisland.clipboard",
      appName: t("clipboard.page.title"),
      title: clipToast.title,
      body: clipToast.text,
      createdAt: Math.floor(Date.now() / 1000),
      kind: "toast",
      source: "toast",
      icon: clipToast.image ?? undefined,
    };
    if (alertLeaveTimerRef.current !== null) {
      window.clearTimeout(alertLeaveTimerRef.current);
      alertLeaveTimerRef.current = null;
    }
    setAlertLeaving(false);
    alertHoverRef.current = false;
    setAlertHeight(null);
    setAlertItem(item);
  }, [clipToast, isPrimaryIsland, t]);

  /**
   * 外部复制（Ctrl+C）被采集时的提示 —— 设置里的可选项，默认关。
   *
   * Rust 只在 `notifyCopy` 打开时才发 `clipboard://captured`，所以这里不重复判断。
   * 展示样式交给 `showClipboardToast`：岛内提醒会绕回 `clipboard://toast`，
   * 悬浮小窗直接开 `clip-preview`。
   */
  useEffect(() => {
    if (!isPrimaryIsland) return;
    let unlisten: (() => void) | undefined;
    let unlistenPaste: (() => void) | undefined;
    let cancelled = false;
    void listen<{ kind: string; preview: string }>("clipboard://captured", (event) => {
      const preview = event.payload?.preview ?? "";
      if (!preview) return;
      // 声音和提示一起给：在别的应用里操作时，眼睛常常不在这块屏幕上。
      playPromptSound();
      playClipboardSound();
      void showClipboardToast(t("clipboard.page.copied"), preview);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        /* 事件不可用：只是少了提示 */
      });
    // 用户在别的应用里 Ctrl+V：同样是「刚发生了什么」，给一条同款提示。
    // 设置里没有单独的开关 —— 「外部复制时提示」这一项同时管复制与粘贴。
    void listen<{ preview: string }>("clipboard://paste", (event) => {
      const preview = event.payload?.preview ?? "";
      // 开发者页日志留痕：外部 Ctrl+V 这条路一旦静默失败，从日志能看出断在哪一端。
      record("info", "clipboard-ui", `外部粘贴提示 len=${preview.length}`);
      if (!preview) return;
      playPromptSound();
      playClipboardSound();
      void showClipboardToast(t("clipboard.page.pasted"), preview);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlistenPaste = fn;
      })
      .catch(() => {
        /* 事件不可用：只是少了提示 */
      });
    return () => {
      cancelled = true;
      unlisten?.();
      unlistenPaste?.();
    };
  }, [isPrimaryIsland, t]);

  /**
   * 全屏隐藏动效的时长（窗口滑动与内容淡出**共用同一个值**）。
   *
   * 必须与 animateWindow 的窗口形变同长同曲线 —— 这是本项目的老规矩：
   * 窗口由 JS 逐帧插值、内容由 CSS 过渡，两侧不同步就会脱节
   * （历史上「悬浮→展开时顶边漂移 13px」正是这么来的）。
   * 减少动态效果时为 0：不插值、不过渡，一步落位。
   */
  const fsAnimMs = prefersReducedMotion() ? 0 : motionMs("expand", settings.animationSpeed);

  // 是否处于"收拢"视觉（正在离开 / 已隐藏）：窗口整体移到屏幕上方 + 岛体淡出缩放。
  // entering/idle 都不算 —— 恢复时窗口已经在屏幕上方，要靠 animateWindow 把它滑回来。
  const fsCollapsed = fsPhase === "leaving" || fsPhase === "hidden";

  // 淡入淡出与滑入滑出是**两条独立动画**（设置里可选），所以分开算：
  //   fade  = 整棵岛体 opacity → 0（窗口不动）
  //   slide = 窗口整体上滑出屏幕（完全不改透明度）
  // 之所以不共用一个布尔：选纯 "slide" 时 opacity 必须停在 1，
  // 选纯 "fade" 时窗口必须留在原位 —— 一个布尔表达不了"只滑不淡"这两档。
  const fsFade = fsCollapsed && settings.fullscreenHideAnim !== "slide";
  const fsSlide = fsCollapsed && settings.fullscreenHideAnim !== "fade";

  // 出场：滑出 + 淡出跑完，才让 Rust 真正 hide（+60ms 是留给最后一帧的余量，
  // 必须小于 fullscreen.rs 的 HIDE_DEADLINE_MS，否则兜底会抢在动画结束前 hide）。
  useEffect(() => {
    if (fsPhase !== "leaving") return;
    const timer = window.setTimeout(() => {
      void invoke("commit_fullscreen_hide", { label: windowLabel }).catch(() => {
        /* 命令不可用（旧构建）时由 Rust 的截止兜底补上 */
      });
      setFsPhase("hidden");
    }, fsAnimMs + 60);
    return () => window.clearTimeout(timer);
  }, [fsPhase, fsAnimMs, windowLabel]);

  // 入场：滑回 + 淡入跑完回到 idle（之后这个 effect 不再介入）
  useEffect(() => {
    if (fsPhase !== "entering") return;
    const timer = window.setTimeout(() => setFsPhase("idle"), fsAnimMs + 60);
    return () => window.clearTimeout(timer);
  }, [fsPhase, fsAnimMs]);

  const showAlert = useCallback(
    (item: NotificationItem) => {
      const s = stateRef.current;
      if (s === "expanded" || s === "maximal") return;
      // 全屏中不打扰：岛此时已被 Rust 藏起来，弹提醒只会让窗口重新现形打断用户。
      // 通知本身照常进列表（探测循环在更上层，这里只拦"弹"这一步）。
      // 将来的闹钟是唯一例外，届时按 item 来源放行。
      if (fullscreenHiddenRef.current) return;
      // 先把动画基准校准成"当前基础态尺寸"，避免从陈旧尺寸插值造成跳变。
      // 提醒可以在任意态弹出，所以基准要按当前态算。
      // 有音乐时悬浮态宽度**跟失焦态音乐窗口同宽**（用户要求）：两态尺寸一致，
      // 悬浮↔失焦不会横向抖一下。没音乐时仍用用户设的 mediumWidth。
      const base =
        s === "minimal"
          ? { w: hasMusic ? MINIMAL_W_WITH_MUSIC : settings.minimalWidth, h: MINIMAL_H }
          : s === "medium"
            ? { w: hasMusic ? MINIMAL_W_WITH_MUSIC : settings.mediumWidth, h: MEDIUM_H }
            : { w: MAXIMAL_W, h: MAXIMAL_H };
      currentSizeRef.current = base;
      // 上一条提醒若还在退场（140ms 窗口内又来了一条），立刻取消退场并复用该层，
      // 否则新提醒刚显示就会被上一次的退场定时器卸载掉。
      if (alertLeaveTimerRef.current !== null) {
        window.clearTimeout(alertLeaveTimerRef.current);
        alertLeaveTimerRef.current = null;
      }
      setAlertLeaving(false);
      // 新提醒一律从"指针不在提醒上"开始：否则上一条提醒留下的悬停标记会让
      // 新提醒的计时器一启动就自我顺延，永远不收起。
      alertHoverRef.current = false;
      // 新提醒从"未测量"开始，先按最小高度弹出，量到真实高度后再撑开
      setAlertHeight(null);
      setAlertItem(item);
    },
    [hasMusic, settings.minimalWidth, settings.mediumWidth]
  );

  // HTTP 回环桥事件监听：常驻，不受页面可见性影响
  // showAlert 通过 ref 传入，避免 effect 依赖 showAlert 导致反复重建
  const showAlertRef = useRef(showAlert);
  showAlertRef.current = showAlert;
  
  useEffect(() => {
    const unlisten = listenBridge((item) => {
      // 桥推送也是"新通知提醒"的一种：副岛通知关着时只有主岛弹层，
      // 但条目本身照常进 store（两块屏的通知历史保持一致）。
      if (!canAlertRef.current) return;
      showAlertRef.current(item);
    });
    return unlisten;
  }, []);

  /**
   * 日程提醒到点。
   *
   * 与通知提醒的两点差异（用户第三轮口径）：
   * 1. **展开态也要弹** —— 通知提醒会 return（用户正在看岛时不再打扰），
   *    但日程是用户自己设的，被"正好在展开态"吞掉就是 bug；
   * 2. `alarmEnabled` 为真时循环播放闹钟音（`public/sounds/` 下的真实音频，最长 30s，失焦/点岛即停）；
   *    否则只播一声通知音。
   *
   * 全屏隐藏期间只发系统通知、不弹岛内层（与通知同口径；闹钟是唯一的将来例外）。
   */
  const showScheduleAlert = useCallback(
    (occurrence: Occurrence) => {
      const { event, start } = occurrence;
      const time = event.allDay ? t("schedule.allDay") : formatHm(start);
      const body = [time, event.location, event.notes].filter(Boolean).join(" · ");

      // 系统通知与提示音只由主窗口发：镜像岛也各自跑日程检查，
      // 不拦的话两块屏会各弹一条、闹钟声还会叠在一起。
      if (isPrimaryIsland) {
        void sendNotification({
          title: event.title,
          body,
          tag: `schedule:${event.id}:${occurrence.occurrenceDate}`,
          route: "calendar",
        });
        // 闹钟开启 → 循环闹铃；否则只播一声通知音（用户给了素材：prompt sound / clock sound）
        if (event.alarmEnabled) startAlarm();
        else playPromptSound();
      }

      if (fullscreenHiddenRef.current) return;
      // 副岛通知关着时，日程也只由主岛弹层（系统通知/闹钟上面已经只在主岛发过）。
      if (!canAlertNotifications) return;

      const item: NotificationItem = {
        id: -Date.now(),
        appId: "tauriisland.schedule",
        appName: t("schedule.appTitle"),
        title: event.title,
        body,
        createdAt: Math.floor(Date.now() / 1000),
        kind: "toast",
        source: "toast",
      };

      if (stateRef.current === "expanded" || stateRef.current === "maximal") {
        // 已在展开态：几何已经够大，只换提醒层内容，不重新校准尺寸
        if (alertLeaveTimerRef.current !== null) {
          window.clearTimeout(alertLeaveTimerRef.current);
          alertLeaveTimerRef.current = null;
        }
        setAlertLeaving(false);
        alertHoverRef.current = false;
        setAlertHeight(null);
        setAlertItem(item);
        return;
      }
      showAlert(item);
    },
    [showAlert, t, canAlertNotifications, isPrimaryIsland]
  );

  // 提醒调度：30s 一轮，页面不可见也照跑（岛在后台时提醒才有意义）。
  // ⚠️ 依赖必须是空数组：`t` 每次渲染都是新函数，showScheduleAlert 的身份也就每次都变，
  // 旧写法 `[showScheduleAlert]` 会让 effect 每秒重启一次；配合调度器的单例去重表才安全。
  const scheduleAlertRef = useRef(showScheduleAlert);
  scheduleAlertRef.current = showScheduleAlert;
  useEffect(
    () => startScheduleReminders({ onFire: (occurrence) => scheduleAlertRef.current(occurrence) }),
    []
  );

  // 窗口失焦（含 Alt+C 隐藏、点到别处）立即停铃：用户口径里的"点岛或 Alt+C 立即停"
  useEffect(() => {
    const onBlur = () => stopAlarm();
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []);

  // 当前窗口实际尺寸（上一次动画结束后的值）
  const currentSizeRef = useRef({ w: 220, h: 48 });
  const currentPosRef = useRef({ x: 0, y: 8 });
  // 正在运行的动画帧 ID，用于取消前一次动画
  const animFrameRef = useRef<number | null>(null);
  // 上一次**真正下发**给 OS 的尺寸/位置 —— 用来去重：尺寸没变的转场（如展开↔设置）
  // 不再每帧重复调 setSize/setPosition，省掉一半以上的 IPC。
  const appliedRef = useRef<{ w: number; h: number; x: number; y: number } | null>(null);
  // 上一个状态 —— 用来判断这次转场是"悬浮级"（天天发生，要快）还是"展开级"（偶发，可从容）
  const prevStateRef = useRef<IslandState>(state);


  // 计算尺寸

  /**
   * 最小态隐藏：正常态下不显示最小态。
   *
   * 提醒 / 全屏动画进行时不藏 —— 那两种情况下岛正在「做事」，藏起来会像丢了一次提醒。
   * `topEdgeRevealed` 由 Rust 的顶边轮询翻转（见 island_reveal.rs）。
   */
  const minimalConcealed =
    state === "minimal" &&
    settings.minimalHidden !== "off" &&
    !topEdgeRevealed &&
    !alertActive &&
    fsPhase === "idle";
  /** 条状隐藏：留一条细条，其余表现与完全隐藏一致 */
  const stripConcealed = minimalConcealed && settings.minimalHidden === "strip";
  /**
   * 完全隐藏 + 贴边挂角：靠「从顶边长出来」的窗口高度动画收起/展开，
   * 而不是整块淡出 —— 悬浮胶囊在屏幕顶边下 8px，那里没有"边"可贴，所以用淡入淡出。
   */
  const fullDockedConcealed =
    minimalConcealed && settings.minimalHidden === "full" && settings.style === "docked";

  const getSize = () => {
    // 提醒借用展开态宽度，高度按实测内容钳制（内容长→高，内容短→矮）。
    // 测量未完成时先用 ALERT_MIN_H 兜底，测完立刻换真实值。
    if (alertActive) {
      const measured = alertHeight ?? ALERT_MIN_H;
      const h = Math.min(Math.max(measured, ALERT_MIN_H), ALERT_MAX_H);
      return { w: EXPANDED_W + SHADOW_PAD * 2, h: h + SHADOW_PAD * 2 };
    }
    // 条状隐藏：窗口缩成一条，宽度由「隐藏条长度」决定；内容靠透明度藏（见下方内容包裹）
    if (stripConcealed) return { w: settings.minimalHiddenBarWidth, h: STRIP_H };
    // 贴边完全隐藏：窗口高度先缩到一条（不可见），展开时再长回最小态高度
    if (fullDockedConcealed)
      return { w: hasMusic ? MINIMAL_W_WITH_MUSIC : settings.minimalWidth, h: STRIP_H };
    if (state === "minimal") return { w: hasMusic ? MINIMAL_W_WITH_MUSIC : settings.minimalWidth, h: MINIMAL_H };
    // 有音乐时悬浮态与失焦态**同宽**（用户要求：两态别横向抖）；无音乐才用用户的 mediumWidth
    if (state === "medium") return { w: hasMusic ? MINIMAL_W_WITH_MUSIC : settings.mediumWidth, h: MEDIUM_H };
    // 展开态与最大态（设置页）尺寸完全相同 —— 同一个岛体 + 同一圈留白
    if (state === "expanded" || state === "maximal") {
      return { w: EXPANDED_W + SHADOW_PAD * 2, h: EXPANDED_H + SHADOW_PAD * 2 };
    }
    return { w: MAXIMAL_W, h: MAXIMAL_H };
  };

  const size = getSize();

  // 隐藏期间让主窗口对鼠标透明（点击穿透），显示后立刻恢复可点。
  // 完全隐藏依赖它才不挡桌面；条状隐藏的 10px 窗口也顺手穿透，避免误点。
  useEffect(() => {
    void invoke("set_island_click_through", { ignore: minimalConcealed }).catch(() => {
      /* 命令不可用（旧构建）时退化为一个透明/矮窗口，不影响主流程 */
    });
  }, [minimalConcealed]);

  // 卸载（热更新 / 退出）时恢复可点，别把穿透状态留给下一个窗口实例。
  useEffect(
    () => () => {
      void invoke("set_island_click_through", { ignore: false }).catch(() => {});
    },
    [],
  );

  // 计算目标位置
  const getTargetPos = useCallback(
    (w: number, h: number, fsHidden: boolean) => {
      // 多显示器多选：本窗口有指定显示器就用它（main = 第 1 台，island-N = 第 N+1 台）；
      // 没有指定（没开多选 / 刚落地的旧构建）则跟随窗口当前所在的显示器。
      // 后者不能再用 `window.screen.width` 当矩形——它只给宽度、没有原点，
      // 岛一旦在副屏上，取消勾选后会被算到主屏的中间偏左（用户反馈的位置错位）。
      // `screen.availLeft/availTop` 给的是当前屏幕在虚拟桌面中的左上角（CSS 逻辑像素）。
      const screenRef = window.screen as Screen & {
        availLeft?: number;
        availTop?: number;
      };
      const assigned = assignedMonitor
        ? monitors.find((m) => m.key === assignedMonitor)
        : undefined;
      const fallbackSelected = settings.multiMonitor
        ? settings.monitorKeys.find((key) => monitors.some((m) => m.key === key))
        : undefined;
      // 开了多选却一台都没勾：回到**主显示器**居中（用户反馈：取消全选后岛停在
      // 原来的副屏位置、或者落在主屏中间偏左）。没开多选时仍跟随窗口所在显示器。
      const primaryMonitor = settings.multiMonitor
        ? monitors.find((m) => m.primary)
        : undefined;
      const selected = assigned
        ? assigned
        : fallbackSelected
          ? monitors.find((m) => m.key === fallbackSelected)
          : primaryMonitor;
      const mon = selected
        ? monitorRect(selected)
        : {
            x: screenRef.availLeft ?? 0,
            y: screenRef.availTop ?? 0,
            width: screenRef.availWidth || window.screen.width,
            height: screenRef.availHeight || window.screen.height,
          };
      const screenW = mon.width;
      // 悬浮：顶部留 8px。
      // 贴边挂角：**岛体**顶边必须与屏幕顶边齐平（用户反馈"最上的边与桌面有一定距离"）。
      //   注意展开态/最大态/通知提醒的窗口四周带 SHADOW_PAD 留白，此时窗口要整体上移
      //   -SHADOW_PAD，岛体顶边才会落在 y=0；配合 innerStyle 的上边零内缩才真正贴边。
      const expandedGeometry = state === "expanded" || state === "maximal" || alertActive;
      // 垂直微调（settings.offsetY）**只作用于悬浮胶囊**：贴边挂角的定义就是贴住屏幕顶边，
      // 它必须忽略这个值（否则"贴边"就不再是贴边了）—— 见设置→位置面板的提示。
      // 展开几何在窗口"顶部"比紧凑几何多出的、**看不见的**厚度：
      //   外层留白 SHADOW_PAD(12) + 内层内缩 2 → 3（+1，见 innerStyle 的 innerPad）
      // 悬浮胶囊下窗口 y 必须减掉它，可见岛体顶边才会四态钉在同一处。
      // 不减掉就是用户反馈的「悬浮 → 展开时岛体最上边与屏幕上沿出现空隙」：
      //   岛体顶边 = 窗口 y + 外层留白 + 内层上边内缩，展开时后两项从 (0+2) 变成 (12+3)，
      //   窗口 y 不变 → 岛体顶边整体下沉 13px（而且是**动画过程中**逐渐沉下去的，
      //   因为窗口在 280ms 里插值、而 padding 立即跳变）。
      // 配合 outerStyle / innerStyle 的 inset 过渡（同时长、同曲线）之后：
      //   islandTop(t) = y(t) + outerInset(t) + innerTop(t) 在整个动画里恒为常数。
      const expandTopInset = SHADOW_PAD + 1;
      // 条状隐藏 / 贴边完全隐藏都贴着屏幕顶边：悬浮样式原本的 8px 偏移会在条与
      // 屏幕上沿之间留一条缝，隐藏时强制 y=0（展开时随尺寸动画一起补回正常位置）。
      const flushToTop = stripConcealed || fullDockedConcealed;
      // 所有纵向位置都叠加显示器顶边 mon.y —— 副屏在主屏上方时 mon.y 为负。
      const y = flushToTop
        ? mon.y
        : settings.style === "docked"
          ? expandedGeometry
            ? mon.y - SHADOW_PAD
            : mon.y
          : mon.y + 8 + settings.offsetY - (expandedGeometry ? expandTopInset : 0);
      let x: number;
      switch (settings.horizontalPosition as HorizontalPosition) {
        case "left":
          x = mon.x + 16;
          break;
        case "right":
          x = mon.x + screenW - w - 16;
          break;
        case "center":
        default:
          x = mon.x + (screenW - w) / 2;
      }
      // 全屏收拢：把窗口整体挪到屏幕上方（h + 16 保证连水平微调一起也整块出去）。
      // 窗口在动画跑完前一直留着，到位后由 Rust 的 commit_fullscreen_hide 真正 hide。
      //
      // 行程刻意只取"刚好出屏"，**不是**整屏高度：位移用的是 easeOut，前 40% 时间就走完
      // 大半距离，行程越远"滑出去"越快、淡出越看不见（1080px 的行程下 100ms 就出屏了，
      // 淡出等于不存在）。行程压到一屏窗口高之后，滑动与淡出才都看得见。
      // 真正保证"看不见"的是 opacity → 0，位置只是配合它，所以行程取小是安全的。
      if (fsHidden) {
        return { x: x + settings.offsetX, y: mon.y - (h + 16) };
      }
      // 水平微调：两种形态都生效（"贴边"只管顶边，不限制水平）
      return { x: x + settings.offsetX, y };
    },
    [settings.multiMonitor, settings.style, settings.horizontalPosition, settings.offsetX, settings.offsetY, settings.monitorKeys, monitors, assignedMonitor, state, alertActive, fsSlide, stripConcealed, fullDockedConcealed]
  );

  // ====== 关键：带平滑动画的 OS 窗口尺寸/位置过渡 ======
  // Windows 上 Tauri setSize / setPosition 不支持原生动画
  // 用 requestAnimationFrame 手动插值，每帧调用一次，约 60fps
  /**
   * 带缓动的 OS 窗口形变。
   *
   * 为什么必须是 JS：Windows 上 setSize/setPosition 没有原生动画，CSS 也管不到窗口本身。
   * 插值是"重定向式"的（每帧从 currentSize/currentPos 继续），所以中途改向不会跳回起点
   * —— 等价于 CSS transition 的 retarget 语义，而不是 keyframes 的"从头重放"。
   *
   * 三处降成本：
   *  ① 已经在目标上 → 直接返回（历史：展开↔设置尺寸相同，也会空转 280ms×17 帧）；
   *  ② 逐轴去重 → 尺寸没变不调 setSize、位置没变不调 setPosition，且两个调用并行下发；
   *  ③ prefers-reduced-motion → 不插值，一步落位（内容层仍有透明度过渡）。
   */
  const animateWindow = useCallback(
    async (targetW: number, targetH: number, kind: "hover" | "expand") => {
      // 取消前一次还在跑的动画（快速切换状态时避免互相干扰）
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }

      const targetPos = getTargetPos(targetW, targetH, fsSlide);
      const startW = currentSizeRef.current.w;
      const startH = currentSizeRef.current.h;
      const startPos = currentPosRef.current;

      // 只把真正变化的那一轴下发给 OS（0.5px 以内视为没变）
      const apply = async (w: number, h: number, x: number, y: number, force = false) => {
        const last = appliedRef.current;
        const sizeChanged =
          force || !last || Math.abs(last.w - w) >= 0.5 || Math.abs(last.h - h) >= 0.5;
        const posChanged =
          force || !last || Math.abs(last.x - x) >= 0.5 || Math.abs(last.y - y) >= 0.5;
        if (!sizeChanged && !posChanged) return;
        try {
          // 并行下发：一次往返而不是两次，每帧省下约一半延迟
          await Promise.all([
            sizeChanged ? appWindow.setSize(new LogicalSize(w, h)) : Promise.resolve(),
            posChanged ? appWindow.setPosition(new LogicalPosition(x, y)) : Promise.resolve(),
          ]);
          appliedRef.current = { w, h, x, y };
        } catch {
          // ignore — 窗口可能在动画过程中被关闭
        }
      };

      // ① 已在目标上：不跑动画，但仍强制落位一次。
      //    只依赖我们自己维护的位置模型是有风险的（窗口可能被外部移动过，比如分辨率变化），
      //    一次强制下发既自愈这种情况，又省掉了历史上那次 17 帧的空转。
      const settled =
        Math.abs(startW - targetW) < 0.5 &&
        Math.abs(startH - targetH) < 0.5 &&
        Math.abs(startPos.x - targetPos.x) < 0.5 &&
        Math.abs(startPos.y - targetPos.y) < 0.5;
      if (settled) {
        currentSizeRef.current = { w: targetW, h: targetH };
        currentPosRef.current = targetPos;
        await apply(targetW, targetH, targetPos.x, targetPos.y, true);
        return;
      }

      // 时长 = 转场基准（悬浮级 180 / 展开级 280）× 用户"动画速度"倍率；
      // ③ 减少动态效果时直接落位。
      const duration = prefersReducedMotion()
        ? 0
        : motionMs(kind, settings.animationSpeed);

      if (duration <= 0) {
        currentSizeRef.current = { w: targetW, h: targetH };
        currentPosRef.current = targetPos;
        await apply(targetW, targetH, targetPos.x, targetPos.y, true);
        return;
      }

      const startTime = performance.now();

      const tick = async () => {
        const t = Math.min((performance.now() - startTime) / duration, 1);
        const eased = easeOut(t);

        const w = startW + (targetW - startW) * eased;
        const h = startH + (targetH - startH) * eased;
        const x = startPos.x + (targetPos.x - startPos.x) * eased;
        const y = startPos.y + (targetPos.y - startPos.y) * eased;

        // 关键：每帧都更新 ref，这样即使动画被中途取消，
        // 下一次动画也能从当前实际尺寸继续，而不是跳回起点
        currentSizeRef.current = { w, h };
        currentPosRef.current = { x, y };

        if (t < 1) {
          await apply(w, h, x, y);
          animFrameRef.current = requestAnimationFrame(tick);
        } else {
          // 收尾：精确对齐目标值（避免浮点误差累积），并强制下发一次
          currentSizeRef.current = { w: targetW, h: targetH };
          currentPosRef.current = targetPos;
          await apply(targetW, targetH, targetPos.x, targetPos.y, true);
          animFrameRef.current = null;
        }
      };

      animFrameRef.current = requestAnimationFrame(tick);
    },
    // fsCollapsed 必须在依赖里：它一变 targetPos.y 就整体改变，
    // 而"让窗口重新形变"的唯一入口就是这里 identity 变化 → 下面的 effect 重跑。
    [getTargetPos, settings.animationSpeed, fsSlide]
  );

  // 每次 state / size 变化，触发带缓动的 OS 窗口过渡
  useEffect(() => {
    // 转场分级：失焦↔悬浮每天都发生很多次 → 走快档；其余（展开/设置/提醒）是偶发动作。
    const from = prevStateRef.current;
    const hoverTier =
      (from === "minimal" && state === "medium") || (from === "medium" && state === "minimal");
    prevStateRef.current = state;
    animateWindow(size.w, size.h, hoverTier ? "hover" : "expand");
  }, [size.w, size.h, state, animateWindow]);

  // 组件卸载时清理动画
  useEffect(() => {
    return () => {
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
      }
      if (alertLeaveTimerRef.current !== null) {
        window.clearTimeout(alertLeaveTimerRef.current);
      }
    };
  }, []);

  // 计算圆角样式
  // 仅小型态强制 borderRadius = 高度/2 (胶囊);
  // 中型 / 大型态直接用 settings.borderRadius, 保持长方形圆角感
  const getBorderRadius = (heightPx: number) => {
    const isMinimal = heightPx < 60;
    const effective = isMinimal
      ? Math.max(settings.borderRadius, heightPx / 2)
      : settings.borderRadius;
    const r = `${effective}px`;
    if (settings.style === "docked") {
      return `0 0 ${r} ${r}`;
    }
    return r;
  };

  // 清理所有定时器
  const clearTimers = useCallback(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (collapseTimerRef.current) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  }, []);

  // 鼠标进入
  const handleMouseEnter = useCallback(() => {
    // 贴边唤起时指针本来就在岛上方，此时不能立刻走 hover 展开：
    // 窗口正从 10px 长回最小态，再插一段宽高重定向就会在收尾处"抽搐"。
    if (revealHoldRef.current) return;
    clearTimers();
    // 提醒显示期间锁住状态：否则悬停会把 minimal 顶成 medium，提醒收起后
    // 用户会莫名其妙停在悬浮态（并且底下那层已经在动）
    if (alertActive) return;
    if (state === "minimal") {
      hoverTimerRef.current = window.setTimeout(() => {
        setState("medium");
      }, settings.hoverDelay);
    }
  }, [state, settings.hoverDelay, clearTimers, setState, alertActive]);

  /**
   * 唤起动画跑完、指针仍停在岛上时，把 hover 语义交还回去。
   *
   * 为什么需要这一步：`mouseenter` 在窗口还只有 10px 高时就触发了，被上面的
   * revealHold 拦掉；如果永远不恢复，用户唤起后正常悬停也不会展开。所以等形变
   * 结束后的第一次鼠标移动再补一次"进入"判定。
   */
  const handleMouseMove = useCallback(() => {
    if (!revealHoldRef.current) return;
    const settleMs = prefersReducedMotion()
      ? 60
      : motionMs("expand", settings.animationSpeed) + 80;
    if (performance.now() - revealAtRef.current < settleMs) return;
    revealHoldRef.current = false;
    if (alertActive || state !== "minimal") return;
    clearTimers();
    hoverTimerRef.current = window.setTimeout(() => {
      setState("medium");
    }, settings.hoverDelay);
  }, [state, settings.hoverDelay, settings.animationSpeed, clearTimers, setState, alertActive]);

  // 鼠标离开
  const handleMouseLeave = useCallback(() => {
    clearTimers();
    if (alertActive) return; // 提醒显示期间不自动收起
    // 正在拖进度条时不收起：拖动中指针很容易短暂移出岛体，
    // 一旦收起，悬浮态的拖动就会在半路断掉（见 hooks/useScrub.ts 的 isPointerHeld）。
    if (isPointerHeld()) return;
    if (state === "maximal") {
      collapseTimerRef.current = window.setTimeout(() => {
        setState("medium");
        setCurrentPage(0);
      }, 3000);
    } else if (state === "medium") {
      collapseTimerRef.current = window.setTimeout(() => {
        setState("minimal");
      }, settings.collapseDelay);
    }
  }, [state, settings.collapseDelay, clearTimers, setState, setCurrentPage, alertActive]);

  // 滚轮翻页 / 状态切换
  /**
   * 从设置面板(maximal)回到展开态 —— 落在"进来之前那一页"。
   *
   * 以前是写死的 `setExpandedPage(0)`，所以在设置页上滚永远回到音乐页，
   * 用户原本看的通知页被丢掉。现在统一走 pages.ts 的回落规则。
   */
  const returnFromMaximal = useCallback(() => {
    // 从哪里来回哪里去。当前只有"展开态下滚"能进设置面板，所以实际都会回展开态；
    // medium 分支是为将来"悬浮态直接进设置面板"预留的正确行为，别删。
    if (maximalFromRef.current === "medium") {
      setCurrentPage(mediumPageOnReturn(lastMediumPageRef.current));
      setState("medium");
      return;
    }
    setExpandedPage(expandedPageOnReturn(lastExpandedPageRef.current));
    setCurrentPage(MEDIUM_MUSIC_INDEX);
    setState("expanded");
  }, [setState, setCurrentPage]);

  // 「内容滚到头」之后把滚轮升级成翻页手势的判定状态（见 handleWheel）。
  // lastContentScrollRef：上一次内容真的滚动了的时间戳（用它在边缘处做静默期）；
  // wheelBurstRef：当前这串滚轮的爆发统计 —— 慢滚只滚内容，"快速连续滚多级"才翻页。
  //   dir: 这一串的方向（1 下 / -1 上），方向一变就重新开一串；
  //   at:  这一串最后一次事件的时间戳；
  //   acc: 这一串累计滚过的像素（绝对值）。
  const lastContentScrollRef = useRef(0);
  const wheelBurstRef = useRef({ dir: 0, at: 0, acc: 0 });
  // 页内滚动容器的缓存：一串手势里只解析一次（见 utils/scroll.ts 的性能说明）。
  // 每串结束、或翻页之后清掉，避免拿着已经隐藏/卸载的节点做判断。
  const scrollTargetRef = useRef<{ el: HTMLElement | null; at: number }>({ el: null, at: 0 });

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      if (!settings.wheelEnabled) return;
      // 提醒显示期间不接受翻页/转场（用户反馈"弹出消息时可以在各种状态之间切换"）
      if (alertActive) return;

      const root = e.currentTarget as HTMLElement;
      const target = e.target as Element | null;
      const now = Date.now();
      const dirSign = e.deltaY > 0 ? 1 : -1;

      // 先统计"这一串滚轮"：同一方向、相邻事件间隔不超过 FLICK_WINDOW_MS 就算一串，
      // 累计滚过的像素记在 acc 里。方向一变就重新开一串（来回抖不会误判成快速滚动）。
      const burst = wheelBurstRef.current;
      if (burst.dir === dirSign && now - burst.at <= FLICK_WINDOW_MS) {
        burst.acc += Math.abs(e.deltaY);
      } else {
        burst.dir = dirSign;
        burst.acc = Math.abs(e.deltaY);
      }
      burst.at = now;
      const flick = burst.acc >= FLICK_PX;

      // 滚轮落在页内可滚动区域（通知列表、设置面板）时，它的职责是**滚内容**：
      //   · 内容还能朝这个方向滚 → 整串让给内容（惯性尾巴也一样，绝不翻页）；
      //   · 已到顶端/底端 → 只有"快速连续滚多级"才升级成翻页，慢滚什么都不做。
      // 这是用户口径的直接实现：慢滚 = 上下滚页面，快速连续滚多级 = 翻页。
      //
      // 注意：这里**不能**因为"落在可滚动区域内"就无条件 return。
      // 之前多了一道 `if (isInsideScrollable(...)) return;`，导致设置面板滚到顶后
      // 仍然被拦下，用户永远无法从 maximal 滚回 expanded —— 就是该 bug 的根因。
      //
      // 性能：找容器要走祖先链 + getComputedStyle，那会强制样式重算；换页动画和
      // 主进程窗口逐帧 resize 期间逐事件做这件事会明显掉帧。所以每串手势只解析一次，
      // 后续事件只读 scrollTop/scrollHeight。
      const cache = scrollTargetRef.current;
      const stale = now - cache.at > FLICK_WINDOW_MS || (cache.el !== null && !cache.el.isConnected);
      const scrollEl = stale ? findScrollableAncestor(target, root) : cache.el;
      scrollTargetRef.current = { el: scrollEl, at: now };
      if (scrollEl !== null && canScrollElement(scrollEl, e.deltaY)) {
        lastContentScrollRef.current = now;
        return;
      }
      // 内容滚不动了（或者这一页本来就没有可滚内容）：**翻页只认「快速连续滚多级」**。
      // 用户口径：慢滚 = 上下滚页面，快速连滚多级 = 翻页。
      //
      // 上一版在这里把"滚不动"当成了"可以翻页"，于是通知列表只有几条、根本滚不动时，
      // 滚一格就翻页 —— 用户实测的原话是「不如原来，滚一格都是切换页面」。
      // 现在不可滚也一样要求 flick：什么都不做才是对的。
      //
      // 唯一例外是最小态 → 悬浮态：那是"叫醒岛"的手势，一格就够（用户没抱怨过它）。
      if (state !== "minimal") {
        // 刚有过真实内容滚动就别顺手翻页（惯性尾巴）。
        if (now - lastContentScrollRef.current < EDGE_QUIET_MS) return;
        if (!flick) return;
        // 翻页后把这一串清零，避免"翻一页之后剩下的惯性再翻一页"。
        burst.acc = 0;
        // 页面换了，原来那个滚动容器已经被隐藏/切走，缓存必须作废。
        scrollTargetRef.current = { el: null, at: 0 };
      }

      const dir = dirSign;
      let acted = true;

      if (state === "minimal") {
        // 只能下滚进 medium；上滚不做事（允许浏览器默认行为）
        if (dir < 0) acted = false;
        else setState("medium");
      } else if (state === "medium") {
        if (dir > 0) {
          if (isLastMediumPage(currentPage)) {
            // 悬浮态最后一页（音乐）继续下滚 → 进展开态。记住来源页以便回滚。
            lastMediumPageRef.current = currentPage;
            setState("expanded");
          } else {
            setCurrentPage(currentPage + 1);
          }
        } else {
          if (currentPage <= 0) {
            setCurrentPage(MEDIUM_PAGES.length - 1);
          } else {
            setCurrentPage(currentPage - 1);
          }
        }
      } else if (state === "expanded") {
        if (dir > 0) {
          if (isLastExpandedPage(expandedPage)) {
            lastExpandedPageRef.current = expandedPage;
            setCurrentPage(SETTINGS_PAGE_INDEX);
            setState("maximal");
          } else {
            setExpandedPage(expandedPage + 1);
          }
        } else {
          if (expandedPage > 0) {
            setExpandedPage(expandedPage - 1);
          } else {
            setCurrentPage(mediumPageOnReturn(lastMediumPageRef.current));
            setState("medium");
          }
        }
      } else if (state === "maximal") {
        // 上滑 → 展开态（回到进来之前那一页）
        if (dir < 0) returnFromMaximal();
        else acted = false;
      }

      // 只在真的发生了翻页/转场时吃掉滚动，否则把控制权还给页面（设置面板等要能滚）
      if (acted) e.preventDefault();
    },
    [state, currentPage, expandedPage, settings.wheelEnabled, setState, setCurrentPage, returnFromMaximal, alertItem]
  );

  // Esc 返回上一级（与滚轮回退同口径）
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      // 设置面板要能正常输入/回车；提醒期间不接受方向键翻页
      if (alertActive) return;
      if (e.key === "Escape") {
        if (state === "maximal") {
          returnFromMaximal();
        } else if (state === "expanded") {
          setCurrentPage(mediumPageOnReturn(lastMediumPageRef.current));
          setState("medium");
        }
        return;
      }

      // 方向键翻页（与滚轮同口径）；maximal(设置面板) 不响应，避免影响表单
      const next = e.key === "ArrowDown" || e.key === "ArrowRight";
      const prev = e.key === "ArrowUp" || e.key === "ArrowLeft";
      if (!next && !prev) return;

      if (state === "expanded") {
        e.preventDefault();
        if (next && expandedPage < EXPANDED_PAGES.length - 1) setExpandedPage(expandedPage + 1);
        else if (prev && expandedPage > 0) setExpandedPage(expandedPage - 1);
        else if (prev) {
          setCurrentPage(mediumPageOnReturn(lastMediumPageRef.current));
          setState("medium");
        }
      } else if (state === "medium") {
        e.preventDefault();
        if (next && currentPage < MEDIUM_PAGES.length - 1) setCurrentPage(currentPage + 1);
        else if (prev && currentPage > 0) setCurrentPage(currentPage - 1);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [state, currentPage, expandedPage, setState, setCurrentPage, returnFromMaximal, alertActive]);

  useEffect(() => {
    return () => clearTimers();
  }, [clearTimers]);

  /**
   * 新通知提醒。
   *
   * 多显示器后这里改成「主岛探测 + 全体监听广播」：
   * - `check_notifications` 的 changed 标志是全局单份的，多个窗口同时轮询只会有一个
   *   抢到 changed=true，其它窗口会漏掉这条通知 —— 所以只让主岛轮询；
   * - 主岛探测到变化时 Rust 会 `emit("notifications://changed")`（`src-tauri/src/lib.rs`），
   *   每块岛收到后各自拉一次列表、按 id 增量比对，再决定要不要弹提醒；
   * - 声音（通知音/闹钟音）**永远只在主岛播**，副岛即使开了「副岛通知」也不出声，
   *   否则两块屏会重音（用户明确口径）。
   */
  useEffect(() => {
    if (!settings.notificationsEnabled || !settings.notificationAlert) return;
    if (!canAlertNotifications) return;

    let cancelled = false;
    const seen = new Set<number>();
    let primed = false;

    const run = async (prime = false) => {
      if (cancelled) return;
      try {
        const batch = await fetchNotifications(settings.notificationMaxItems);
        if (cancelled) return;
        if (!primed || prime) {
          // 基线：把当前已有的全部记为"已见"，不提醒
          batch.forEach((it) => seen.add(it.id));
          primed = true;
          return;
        }
        const fresh = batch.filter(
          (it) => !seen.has(it.id) && !isBlacklisted(it, settings.notificationBlacklist)
        );
        batch.forEach((it) => seen.add(it.id));
        // 一次来多条时只提醒最新那条，避免连环弹窗
        if (fresh.length > 0) {
          if (isPrimaryIsland) playPromptSound();
          showAlert(fresh[0]);
        }
      } catch {
        /* 探测失败静默忽略，等下一轮 */
      }
    };

    void run(true);
    const unlisten = listen("notifications://changed", () => void run());

    // 只有主岛负责探测；副岛等广播即可，不抢 changed 标志。
    let timer: number | undefined;
    if (isPrimaryIsland) {
      timer = window.setInterval(() => {
        void invoke("check_notifications").catch(() => {});
      }, 1200);
    }

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearInterval(timer);
      void unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [
    settings.notificationsEnabled,
    settings.notificationAlert,
    settings.notificationMaxItems,
    settings.notificationBlacklist,
    canAlertNotifications,
    isPrimaryIsland,
    showAlert,
  ]);

  /**
   * 收起提醒。
   *
   * 收起时要补两件事，否则会留下"鬼状态"：
   *  ① 提醒期间我们锁住了 hover 逻辑，若指针仍停在岛上（提醒因为悬停被顺延过，
   *     这是常见情况），要把"悬停进 medium"重新接上，不然岛会停在 minimal 不动；
   *  ② 同步窗口尺寸基准，避免用陈旧的尺寸做插值。
   */
  const dismissAlert = useCallback(() => {
    const stillHovering = alertHoverRef.current;
    alertHoverRef.current = false;
    setAlertHeight(null);
    // 出场与入场对称：先标记退场让提醒层淡出（140ms），再真正卸载。
    // 期间 alertActive 已经为 false → 窗口开始收缩、底层内容同时淡入，
    // 三个动作叠成一次"收起"，而不是"内容瞬间消失 + 窗口缩一下"。
    setAlertLeaving(true);
    if (alertLeaveTimerRef.current !== null) window.clearTimeout(alertLeaveTimerRef.current);
    alertLeaveTimerRef.current = window.setTimeout(() => {
      alertLeaveTimerRef.current = null;
      setAlertLeaving(false);
      // 清掉上一条的实测高度：否则下一条提醒会先按旧高度弹、再跳一下
      setAlertItem(null);
      // 日程闹钟跟着提醒一起停（响铃独立于提醒层，正常路径由 30s 上限兜底）
      stopAlarm();
    }, motionMs("alertOut", settings.animationSpeed));
    if (stillHovering) {
      clearTimers();
      if (state === "minimal") {
        hoverTimerRef.current = window.setTimeout(() => {
          setState("medium");
        }, settings.hoverDelay);
      }
    }
  }, [state, settings.hoverDelay, settings.animationSpeed, clearTimers, setState]);

  /**
   * 提醒停留计时（以 5s 为底，用户可调）。
   *
   * 指针停在提醒上时不自动收起 —— 用户可能正在读；移开后重新计时。
   * 用 `alertHoverRef` 而不是 state，避免每次鼠标移动都重渲染。
   */
  useEffect(() => {
    if (!alertActive) return;
    const delay = alertDelayMs;
    const schedule = () => {
      if (alertTimerRef.current !== null) window.clearTimeout(alertTimerRef.current);
      alertTimerRef.current = window.setTimeout(() => {
        // 悬停中 → 顺延，等移开后由 onMouseLeave 重新安排
        if (alertHoverRef.current) {
          schedule();
          return;
        }
        alertTimerRef.current = null;
        dismissAlert();
      }, delay);
    };
    schedule();
    return () => {
      if (alertTimerRef.current !== null) {
        window.clearTimeout(alertTimerRef.current);
        alertTimerRef.current = null;
      }
    };
  }, [alertActive, alertDelayMs, dismissAlert]);

  /** 鼠标离开提醒层：若正在顺延中，重新计时 */
  const handleAlertMouseLeave = useCallback(() => {
    alertHoverRef.current = false;
    if (!alertActive) return;
    if (alertTimerRef.current !== null) window.clearTimeout(alertTimerRef.current);
    alertTimerRef.current = window.setTimeout(() => {
      alertTimerRef.current = null;
      dismissAlert();
    }, alertDelayMs);
  }, [alertActive, alertDelayMs, dismissAlert]);

  const floating = settings.style === "floating";
  const theme = THEME_PRESETS[settings.theme];

  // CSS 变量：让 index.css 与各页面自适应主题。
  // 表本身在 `utils/themeVars.ts`（设置窗口要用同一份，否则白底窗口里全是白字）。
  const cssVars: React.CSSProperties = islandThemeVars(settings.theme);

  // portal 到 document.body 的浮层（Dropdown 下拉、Hint 悬浮提示）不在岛体子树里，
  // 拿不到上面这批行内变量，会回落到 index.css 里 `:root` 的**深色默认值** ——
  // 浅色主题下就是"白底界面里冒出一块黑底浮层"。把同一批变量镜像到 <html> 即可。
  // 依赖只写 settings.theme：cssVars 每次渲染都是新对象，写进去会每次重刷一遍。
  useEffect(() => {
    const root = document.documentElement;
    for (const [key, value] of Object.entries(cssVars)) {
      if (typeof value === "string") root.style.setProperty(key, value);
    }
  }, [settings.theme]);

  // 关键思路：Windows WebView2 transparent 窗口边缘天然是黑的，
  // 与其硬遮不如让它成为设计的一部分 —— 做一圈很细的深色阴影环
  // 把内外层间隙缩到 2px (看起来像阴影，不像破框)

  // 把 preset 的 "rgb(r,g,b)" 和 用户 alpha 组合成 rgba()
  const applyAlpha = (rgb: string, alpha: number) => {
    // rgb 格式: "rgb(r, g, b)" → 提取三个数字
    const m = rgb.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    if (m) {
      return `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${alpha})`;
    }
    return rgb; // 已经是 rgba/hex 就原样返回
  };

  const bgWithAlpha = applyAlpha(theme.bg, settings.opacity / 100);

  // 状态标记（提前声明，outerStyle/innerStyle 都要用到）
  const isExpanded = state === "expanded";
  /**
   * 布局上是否按"展开态"处理 —— 展开态、最大态（设置页）**或**正在弹新通知提醒。
   *
   * 三者共用同一套几何：外层窗口四周留 SHADOW_PAD 留白、岛体内缩 3px。
   * 最大态跟着展开态走，是为了让设置页与展开页**逐像素同尺寸**（见 MAXIMAL_W/H 注释），
   * 进出设置页时窗口不再缩放。
   *
   * 提醒借用展开态的留白/阴影/圆角（SHADOW_PAD 那套规则必须一起用，否则阴影会被
   * 窗口边界裁成硬边，就是之前那个"长方形黑边"），但 `state` 与用户页签都不变。
   */
  const isExpandedLayout = isExpanded || state === "maximal" || alertActive;

  /**
   * 供 index.css 使用的动效倍率。
   *
   * 纯 CSS 的过渡（提醒出入场、页内换页）写成 `calc(220ms * var(--motion-factor, 1))`，
   * 于是「动画速度」三挡对这些过渡同样生效 —— 否则只有 JS 驱动的窗口形变会跟着变。
   * 需要 `as` 断言：行内对象字面量会触发 React.CSSProperties 的多余属性检查。
   */
  const motionVars = {
    "--motion-factor": motionFactor(settings.animationSpeed),
  } as React.CSSProperties;

  /**
   * 某个内容层当前是否应该可见。
   *
   * 弹出提醒时**所有常规层都要让位** —— 提醒层是 `inset:0` 的整块覆盖，而这些层是
   * 半透明玻璃，底下那层如果还亮着就会透出来（用户看到"弹出消息时背景显示日期天气"）。
   * 这里也顺手把 pointerEvents 关掉，避免隔着提醒层点到下面的按钮。
   */
  const layerVisible = (s: IslandState) => !alertActive && state === s;

  /** 这次形态变化是"长大"还是"收小"，供内容层做顺势的微位移 */
  const stateDir = useMotionDirection(STATE_ORDER[state] ?? 1);

  /**
   * 内容层过渡（四态共用）。
   *
   * 非对称是刻意的：让位的旧内容**立刻**淡出（无延迟、更快），就位的新内容等岛体
   * 长到差不多再淡入。单条规则即可实现 —— CSS 过渡读的是"变化之后"的样式，所以
   * 变隐藏时该层 delay=0、变可见时 delay=layerInDelay。
   *
   * 这样"岛变大"先发生、"内容出现"后跟上：既避免历史那种新旧内容同时半透明地叠在
   * 一起（双重曝光），也避免文字先跳出来再被窗口拉长。
   */
  const layerMotion = (visible: boolean): React.CSSProperties => {
    const ms = motionMs(visible ? "layerIn" : "layerOut", settings.animationSpeed);
    return {
      opacity: visible ? 1 : 0,
      pointerEvents: visible ? "auto" : "none",
      // 位移跟着"这次是长大还是收小"：长大时新内容从上方 4px 落位，收小时反向。
      // 幅度刻意压到 4px —— 窗口本身在形变，内容再大动就是双重运动（晕）。
      // 可见时必须是 `none` 而不是 translateY(0)：任何非 none 的 transform 都会让这一层
      // 变成 containing block，进而改变后代的 backdrop-filter（毛玻璃）取样根。
      transform: visible ? "none" : `translateY(${-stateDir * 4}px)`,
      transition: [
        `opacity ${ms}ms var(--ease-out)`,
        // 位移用屏幕内位移曲线，比透明度稍微慢一点点收尾，看起来更"稳"
        `transform ${Math.round(ms * 1.15)}ms var(--ease-in-out)`,
      ].join(", "),
      transitionDelay: visible ? `${motionMs("layerInDelay", settings.animationSpeed)}ms` : "0ms",
    };
  };
  const isDark = settings.theme === "dark";

  // 外层：填满 OS 窗口（展开态四周留出 SHADOW_PAD）
  // ⚠️ 这一层**必须完全透明**：任何背景色/渐变都会在圆角岛之外露出一圈矩形色块，
  //    即用户反复反馈的"长方形黑边"。深色底只能画在内层圆角岛上。
  // 几何类属性的过渡时长：与窗口形变走同一档（展开级 280ms 基准 × 用户倍率）。
  // **必须与 animateWindow 同步**：窗口是 JS 逐帧插值的，padding 若瞬间跳变，
  // 岛体会先缩一下再长大、顶边还会跳 13px。minimal↔medium 不改变这些属性，
  // 所以不存在"这里该用 hover 档"的情形（那一档只动宽高）。
  // 减少动态效果时必须**一起**变 0：animateWindow 那边是直接落位的，
  // 这边若还在过渡 280ms，窗口已经到位而岛体还在慢慢长，两者会脱节。
  const geoMs = prefersReducedMotion() ? 0 : motionMs("expand", settings.animationSpeed);
  // 圆角随窗口高度变化（胶囊→大圆角），外层与内层共用同一个值
  const radius = getBorderRadius(size.h);

  const outerStyle: React.CSSProperties = {
    position: "absolute",
    // 展开态（含提醒）四周留出 SHADOW_PAD，让阴影有空间衰减。
    // ⚠️ 这一层与 innerStyle 的 top 一起构成「窗口顶边 → 岛体顶边」的距离；
    //    改这里必须同步 getTargetPos 里的 expandTopInset 补偿，否则顶边会漂。
    inset: isExpandedLayout ? SHADOW_PAD : 0,
    borderRadius: radius,
    overflow: isExpandedLayout ? "visible" : "hidden",
    background: "transparent",
    // 岛内文字统一从这一层继承主题色。之前没有任何祖先声明 color，
    // 于是"没写 color 的文字"会继承到 CSS 初始值 #000 —— 深色主题下就是
    // 深底黑字（NotificationAlert 的标题曾因此变成黑字）。
    color: "var(--island-text)",
    // 全屏收拢：整棵岛体淡出。放在 outer 而不是 inner —— outer 是岛在窗口内的唯一
    // 视觉根，它一淡就是"整块东西消失"，圆角/描边/阴影/光晕不会单独残留在屏幕上。
    //
    // 刻意**不用** transform 做"缩小"：inner 上挂着 backdrop-filter（毛玻璃），
    // 而给祖先加 transform 会改变 backdrop 的取样根，有把玻璃效果弄坏的风险；
    // 而这段动效本身已经有"整窗上滑"提供位移，再加缩放收益很小、风险不小。
    // 贴边完全隐藏不在这里淡：它靠 inner 高度收起（见 fullDockedConcealed），
    // 否则整块先淡没、高度动画就白做了。
    opacity: fsFade || (minimalConcealed && !stripConcealed && !fullDockedConcealed) ? 0 : 1,
    // 收拢期间别留下"透明但能点"的假命中区；最小态隐藏同理（真正拦住点击的是窗口级穿透）
    cursor: fsCollapsed || minimalConcealed ? "default" : "pointer",
    pointerEvents: minimalConcealed ? "none" : undefined,
    // overflow 保持 0ms：裁剪态必须**立刻**切（延迟会让越界内容露出来）。
    // top/right/bottom/left 与窗口形变同时长同曲线，岛体才会连续长大而不是"跳一下"。
    // opacity 同理：与窗口上滑**同一个时长、同一条曲线**，
    // 否则会看到"先淡完再往上走"或"还没滑出去就已经看不见了"这种两段式。
    transition: [
      `border-radius ${geoMs}ms var(--ease-out)`,
      `top ${geoMs}ms var(--ease-out)`,
      `right ${geoMs}ms var(--ease-out)`,
      `bottom ${geoMs}ms var(--ease-out)`,
      `left ${geoMs}ms var(--ease-out)`,
      `opacity ${geoMs}ms var(--ease-out)`,
      "overflow 0ms",
    ].join(", "),
  };

  // 内层：岛主体
  // —— 四周内缩（内容不贴边）；展开态收紧到 3px
  // —— 贴边挂角（docked）时**上边零内缩**：岛体顶边必须与窗口顶边（= 屏幕顶边）齐平，
  //    否则顶部会残留一条 innerPad 的透明带（用户反馈的"最上的边与桌面有一定距离"）。
  //    左右/下边仍保留 2px，底部圆角那圈发丝描边才不贴屏幕外沿。
  // —— 四态统一：同一圈浅色发丝描边（var(--island-border)）
  const innerPad = isExpandedLayout ? 3 : 2;
  const innerStyle: React.CSSProperties = {
    position: "absolute",
    // 贴着屏幕顶边的形态（条状 / 贴边完全隐藏）不再留 innerPad，否则条与上沿之间
    // 会透出一条 2px 的缝。
    top: floating && !stripConcealed && !fullDockedConcealed ? innerPad : 0,
    left: innerPad,
    right: innerPad,
    bottom: innerPad,
    // 贴边完全隐藏：高度已经缩到 STRIP_H，再把岛体淡掉，展开时就是"长出来"。
    opacity: fullDockedConcealed ? 0 : 1,
    borderRadius: radius,
    backgroundColor: bgWithAlpha,
    backdropFilter: "blur(20px)",
    WebkitBackdropFilter: "blur(20px)",
    border: `1px solid ${theme.border}`,
    // 阴影必须"装得下"：展开态只有 SHADOW_PAD(=12px) 的留白，若阴影扩散超出这个
    // 范围，就会被窗口的矩形边界裁断，在圆角岛外留下一圈矩形暗边——这正是用户
    // 反复反馈的"长方形黑边"的真因（不是描边，是阴影被窗口裁断）。
    // 因此展开态用紧凑阴影（约 8px 内衰减完），四态统一为
    // 「圆角 + 浅色发丝描边 + 柔和阴影 + 淡高光内边」。
    boxShadow: isDark
      ? isExpandedLayout
        ? [
            "0 2px 6px rgba(0, 0, 0, 0.35)",
            "inset 0 0 0 1px rgba(255, 255, 255, 0.05)",
          ].join(", ")
        : [
            "0 4px 16px rgba(0, 0, 0, 0.5)",
            "0 1px 2px rgba(0, 0, 0, 0.4)",
            // 原为 inset 0 0 0 2px rgba(0, 0, 0, 0.6)：2px 60% 黑内描边会在深色玻璃上
            // 形成一圈"黑框"（与展开态被移除的黑边同源）。改为极淡白色高光内边，
            // 与展开态及 minimal/medium/maximal 保持一致（圆角 + 柔和阴影 + 淡高光）。
            "inset 0 0 0 1px rgba(255, 255, 255, 0.05)",
          ].join(", ")
      : isExpandedLayout
        ? [
            "0 2px 6px rgba(0, 0, 0, 0.10)",
            "inset 0 0 0 1px rgba(0, 0, 0, 0.05)",
          ].join(", ")
        : [
            "0 4px 16px rgba(0, 0, 0, 0.12)",
            "0 1px 2px rgba(0, 0, 0, 0.08)",
            // 同上：原 2px 黑内描边改为极淡内边（浅色主题）
            "inset 0 0 0 1px rgba(0, 0, 0, 0.05)",
          ].join(", "),
    // 岛主体必须把内容裁到自己的圆角里：此前是 overflow:"visible"，而展开态的
    // 外层也是 visible，于是任何越界元素（日历左侧单日卡、封面光晕等）都会画到
    // 圆角岛之外——用户看到的"日历卡片左侧有内容超出窗口/被裁掉一角"就是这个。
    // 注意：boxShadow 是画在元素**外部**的，不受自身 overflow 影响，
    // 因此这里改成 hidden 不会吃掉那圈柔和阴影（四态仍统一为圆角+发丝描边+阴影）。
    overflow: "hidden",
    // ⚠️ border-radius 与**内缩**（top/right/bottom/left）必须与窗口形变同时长同曲线：
    //    窗口是 JS 逐帧插值的，内缩若瞬间跳变，岛体会先缩一下再长大、顶边还会跳 13px。
    //    内缩与 outerStyle 的 inset 一起决定岛体大小和顶边位置，三者一致时
    //    islandTop = y(t) + outerInset(t) + innerTop(t) 在整段动画里恒为常数。
    //    background-color / border-color 是主题切换，走独立的 180ms ease（与本条无关）。
    transition: [
      `border-radius ${geoMs}ms var(--ease-out)`,
      `top ${geoMs}ms var(--ease-out)`,
      `right ${geoMs}ms var(--ease-out)`,
      `bottom ${geoMs}ms var(--ease-out)`,
      `left ${geoMs}ms var(--ease-out)`,
      "background-color 180ms ease",
      "border-color 180ms ease",
      `opacity ${geoMs}ms var(--ease-out)`,
    ].join(", "),
  };

  return (
    <div
      style={{
        ...outerStyle,
        ...cssVars,
        ...motionVars,
      }}
      onMouseEnter={handleMouseEnter}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      onWheelCapture={handleWheel as unknown as React.WheelEventHandler<HTMLDivElement>}
    >
      {/* 原先此处渲染 SVG 呼吸律动边框（ExpandedBorder）——它就是用户反复看到的
          "长方形淡黑边框"：该 <rect> 缺少 viewBox，width/height="99" 被当作 99px
          像素绘制（而非 99% 画布），低透明度的彩色描边叠在深色底上看起来发黑，
          并且只在展开态渲染（与用户"只有展开态有"的现象完全吻合）。
          按用户要求"看起来像窗口的阴影像其他状态一样"，移除该装饰边框。 */}

      <div style={innerStyle}>
        {/* 条状隐藏：内容整体淡掉，inner 自己（背景 + 描边 + 圆角）就是那条细提示。
            不卸载内容 —— 展开时直接淡入，避免"内容瞬间蹦出来"的感觉。 */}
        <div
          style={{
            position: "absolute",
            inset: 0,
            opacity: stripConcealed ? 0 : 1,
            transition: `opacity ${geoMs}ms var(--ease-out)`,
            pointerEvents: stripConcealed ? "none" : undefined,
          }}
        >
        {/* 统一的悬浮提示层：控件的 title 全部换成 data-tip，由它绘制（四态共用）。
            zIndex 50 高于内容层与提醒层，四条边越界都会自动钳回岛体内。 */}
        <IslandTooltip />

        {/* 四层内容同时 mounted，用 opacity + pointerEvents 切换可见性 */}
        <div
          style={{
            position: "absolute",
            inset: 0,
            ...layerMotion(layerVisible("minimal")),
            zIndex: 1,
          }}
        >
          <MinimalContent weatherData={weatherData} musicData={musicData} lyrics={lyrics} />
        </div>
        <div
          style={{
            position: "absolute",
            inset: 0,
            ...layerMotion(layerVisible("medium")),
            zIndex: 1,
          }}
        >
          <MediumContent page={currentPage} weatherData={weatherData} musicData={musicData} lyrics={lyrics} />
          {/* 悬浮态页码：侧面竖向排列，可点击跳页 */}
          <div
            style={{
              position: "absolute",
              right: 8,
              top: 0,
              bottom: 0,
              display: "flex",
              alignItems: "center",
              zIndex: 5,
            }}
          >
            <PageIndicator
              count={MEDIUM_PAGES.length}
              activeIndex={currentPage}
              orientation="vertical"
              onSelect={setCurrentPage}
            />
          </div>
        </div>
        <div
          style={{
            position: "absolute",
            inset: 0,
            ...layerMotion(layerVisible("expanded")),
            zIndex: 1,
          }}
        >
          <ExpandedContent
            page={expandedPage}
            visible={isExpanded}
            musicData={musicData}
            lyrics={lyrics}
            onSelectPage={setExpandedPage}
            onOpenScheduleDate={(date) => {
              // 记一下来路：从设置页上滚回去时仍回到日程页，而不是音乐页
              lastExpandedPageRef.current = indexOfPage(EXPANDED_PAGES, "schedule");
              focusScheduleDate(date);
              setExpandedPage(indexOfPage(EXPANDED_PAGES, "schedule"));
            }}
          />
        </div>
        <div
          style={{
            position: "absolute",
            inset: 0,
            ...layerMotion(layerVisible("maximal")),
            zIndex: 1,
          }}
        >
          {/* 最大态只留少量高频设置（主题/透明度/圆角）+「更多设置」按钮；
            完整分区在独立的设置窗口里（Rust `open_settings_window`）——
            岛体 530×280 塞十页，每页都得为高度让步，越全越难用。 */}
        <QuickSettings />
        </div>

        {/* 新通知提醒层：最高 z-index，盖住当前态的内容（state 不变，收起即回原样） */}
        {alertItem !== null && (
          <div
            onMouseEnter={() => {
              alertHoverRef.current = true;
            }}
            onMouseLeave={handleAlertMouseLeave}
            className={alertLeaving ? "alert-layer alert-layer-leaving" : "alert-layer"}
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 8,
            }}
          >
            <NotificationAlert ref={alertMeasureRef} item={alertItem} />
          </div>
        )}
        </div>
      </div>
    </div>
  );
}

// ===== 最小态内容 =====
// 无音乐: 时间+星期 | 天气简述
// 有音乐: EQ封面+歌名+时间 (拉长 320px)
function MinimalContent({
  weatherData,
  musicData,
  lyrics,
}: {
  weatherData: WeatherData | null;
  musicData: MusicData | null;
  lyrics: LyricLine[];
}) {
  const { t } = useI18n();
  const [time, setTime] = useState(new Date());

  useEffect(() => {
    const t = setInterval(() => setTime(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  const clockHm = formatHm(time);

  const color = "var(--island-text)";
  const muted = "var(--island-text-muted)";

  // 与窗口宽度用的是**同一个判据**（showsMusic）：只要这里渲染音乐两行，窗口就一定是
  // MINIMAL_W_WITH_MUSIC(320) 的两行版式，不会再出现"音乐布局被塞进 220 宽胶囊"。
  const hasMusic = showsMusic(musicData);
  // 封面光晕色：与展开态/悬浮态同一来源（= 进度条/丝线用的那份封面主色）。
  // hook 必须放在下面的条件 return 之前（Hooks 规则）。
  const { accent, accent2, accentComplement } = useCoverAccent(musicData?.cover_url ?? null);
  // 逐字开关（同上：hook 必须在条件 return 之前）
  const miniWordByWord = useSettings((s) => s.settings.wordByWordEnabled);
  // 全局歌词时间偏移（设置页「歌曲 → 时间与偏移」）：正数＝歌词延后
  const lyricOffsetMs = useSettings((s) => s.settings.lyricOffsetMs);
  // 平台偏移：三家播放器上报 position 的基线差到几百毫秒，各配一份（最终 = 全局 + 平台）
  const lyricPlatformOffsets = useSettings((s) => s.settings.lyricPlatformOffsets);
  const lyricsProvider = useLyricsProvider();
  const lyricTotalOffsetMs =
    lyricOffsetMs + platformOffsetFor(lyricsProvider, lyricPlatformOffsets);

  // 位置先过单调平滑（QQ 音乐偶发回退会让胶囊的当前句跳回上一句）
  const lyricPosMs = usePlaybackPosition(
    lyricPositionMs(musicData?.position, lyricTotalOffsetMs),
    !!musicData?.playing
  );

  // —— 有音乐时：封面 + 右侧两行（[歌名][歌手] / 当前歌词）+ 时间 ——
  if (hasMusic) {
    const miniLyric = getCurrentLyric(lyrics, lyricPosMs);
    // 胶囊同样支持逐字：自带 words 的源原样用，行级源（网易云/QQ/酷狗/lrclib）
    // 合成一份「假逐字」，扫字动画与展开态同一条渲染路径。
    const miniWords = miniWordByWord
      ? lineWords(miniLyric, lyrics, miniLyric ? lyrics.indexOf(miniLyric) : -1)
      : null;
    return (
      <div className="panel-swap w-full h-full relative flex items-center gap-2.5 px-4" style={{ color }}>
        {/* 背景丝线：与展开态同一套「音频可视化」语言（用户要求失焦态也加）。
            绝对铺满 + pointerEvents:none；下面三块内容各自 relative + zIndex:1 压在上面
            —— 带 z-index 的定位元素会盖住静态内容，所以那三个 zIndex 不能省。
            岛体本身 overflow:hidden，两端的圆角会自然裁掉越界部分。 */}
        <div className="absolute inset-0 pointer-events-none" style={{ zIndex: 0 }}>
          <div style={{ position: "absolute", left: 0, right: 0, top: "4%", height: "46%" }}>
            <AudioWaveLine
              color={accent} color2={accent2} playing={!!musicData.playing}
              amplitude={1.05} phase={0.6} thickness={0.85 * WAVE_THICKNESS_SCALE} opacityScale={0.5} mirror={false}
            />
          </div>
          <div style={{ position: "absolute", left: 0, right: 0, top: "50%", height: "46%" }}>
            <AudioWaveLine
              color={accent} color2={accent2} playing={!!musicData.playing}
              amplitude={0.75} phase={2.4} thickness={0.7 * WAVE_THICKNESS_SCALE} opacityScale={0.36} mirror={false}
            />
          </div>
        </div>

        {/* 真实封面 (无则 EQ 占位) */}
        <div
          className="relative shrink-0 rounded-md overflow-hidden flex items-center justify-center"
          style={{
            width: 28, height: 28,
            zIndex: 1,
            background: musicData.cover_url ? "transparent" : "linear-gradient(135deg, #f472b6, #60a5fa)",
            // 封面光晕（用户要求三态都加）：颜色 = 封面主色 = 悬浮/展开态进度条同源
            boxShadow: `0 0 0 1px ${accent}40, 0 0 12px 3px ${accent}59, 0 2px 6px rgba(0,0,0,0.3)`,
          }}
        >
          {musicData.cover_url ? (
            <img src={musicData.cover_url} alt="" className="w-full h-full object-cover" draggable={false} />
          ) : musicData.playing ? (
            <div className="flex items-end gap-[2px] h-3.5">
              {[0, 1, 2, 3].map((i) => (
                <span
                  key={i}
                  className="w-[2px] rounded-full bg-white animate-eq-bar"
                  style={{ animationDelay: `${i * 0.15}s`, height: "14px" }}
                />
              ))}
            </div>
          ) : (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style={{ color: "#fff", opacity: 0.6 }}>
              <path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/>
            </svg>
          )}
        </div>

        {/* 右侧两行（用户指定）：第一行 [歌名][歌手] 横排，第二行 当前歌词。
            没有歌词时第二行退化成播放状态，保证两行骨架不变。 */}
        <div className="relative flex flex-col flex-1 min-w-0 leading-tight gap-[1px]" style={{ zIndex: 1 }}>
          <div className="flex items-baseline gap-[6px] min-w-0">
            <span className="text-[11px] font-medium truncate">{musicData.title || t("music.unknownTitle")}</span>
            {musicData.artist && (
              <span
                className="text-[9px] truncate shrink-0 max-w-[45%]"
                style={{ color: muted }}
              >
                {musicData.artist}
              </span>
            )}
          </div>
          {/* 歌词行：按字推进（整行＝封面主色、扫过的字＝互补色）。
              有逐字时间轴的源直接用；只有行级时间的源由 lineWords() 合成一份，
              两条来路共用同一套扫字渲染。关掉「逐字歌词」时退回整行淡入淡出。
              固定 12px 行高，换行时上面那行不被顶动。 */}
          {miniWords ? (
            <div
              className="text-[9.5px] lyric-fade-x relative"
              style={{ height: 12, lineHeight: "12px", opacity: 0.95, whiteSpace: "nowrap" }}
            >
              <LyricWords
                words={miniWords}
                positionMs={lyricPosMs}
                lineColor={accent}
                wordColor={accentComplement}
                dimUnsung={0.7}
                playing={musicData.playing}
              />
            </div>
          ) : (
            <LyricCrossfade
              className="text-[9.5px] lyric-fade-x"
              style={{ color: muted, opacity: 0.95, height: 12, lineHeight: "12px" }}
              text={miniLyric?.text ?? (musicData.playing ? t("music.playing") : t("music.paused"))}
            />
          )}
        </div>

        {/* 时间 */}
        <span
          className="relative text-[11px] font-medium tabular-nums shrink-0"
          style={{ color: muted, zIndex: 1 }}
        >
          {clockHm}
        </span>
      </div>
    );
  }

  // —— 无音乐：时间+星期 | 天气简述 ——
  return (
    <div className="panel-swap w-full h-full flex items-center justify-center gap-2 px-4 text-[12px] leading-none" style={{ color }}>
      <div className="flex items-center gap-1.5 shrink-0">
        <span className="font-medium tabular-nums">
          {clockHm}
        </span>
        <span className="opacity-60">{t(`time.weekdayShort.${time.getDay()}`)}</span>
      </div>
      <div style={{ width: 12, flexShrink: 0 }} />
      {weatherData ? (
        <div className="flex items-center gap-1 shrink-0" style={{ color: muted }}>
          <WeatherMini data={weatherData} />
        </div>
      ) : (
        <div className="shrink-0" style={{ width: 40 }} />
      )}
    </div>
  );
}

// 最小态里的天气子组件: 图标 + 温度文本 "晴 17°"
function WeatherMini({ data }: { data: WeatherData }) {
  const Icon = getWeatherIcon(data.weather_icon);
  const temp = Math.round(data.temperature);
  const desc = data.weather || "";

  return (
    <div className="flex items-center gap-1">
      <Icon size={14} style={{ color: "var(--island-text)", opacity: 0.75 }} />
      <span style={{ color: "var(--island-text)", opacity: 0.85 }}>
        {desc} {temp}°
      </span>
    </div>
  );
}

// ===== 中等态内容 =====
function MediumContent({
  page,
  weatherData,
  musicData,
  lyrics,
}: {
  page: number;
  weatherData: WeatherData | null;
  musicData: MusicData | null;
  lyrics: import("../types/lyrics").LyricLine[];
}) {
  // 页的静止位移按**位置关系**给：索引靠前的页停在上方，靠后的停在下方（见 PAGE_SHIFT）。
  // 这样向前/向后翻都是"顺着页序滑"，不需要记住上次翻向（记翻向会在无关重渲染时清成 0，
  // 旧页会反向弹一下）。
  const nodes: React.ReactNode[] = [
    <TimePage key="time" />,
    <WeatherPage key="weather" data={weatherData} />,
    <MusicPage key="music" data={musicData} lyrics={lyrics} />,
  ];

  return (
    <div className="w-full h-full relative">
      {nodes.map((node, i) => {
        const active = page === i;
        return (
          <div
            key={i}
            aria-hidden={!active}
            style={{
              position: "absolute",
              inset: 0,
              opacity: active ? 1 : 0,
              pointerEvents: active ? "auto" : "none",
              // 可见页用 `none`（非 none 的 transform 会改变后代 backdrop-filter 的取样根）
              transform: active ? "none" : `translateY(${Math.sign(i - page) * PAGE_SHIFT}px)`,
              // 页内换页在 MediumContent 里、拿不到 settings，所以走继承下来的 CSS 倍率
              transition: [
                `opacity calc(${MOTION.page}ms * var(--motion-factor, 1)) var(--ease-out)`,
                `transform calc(${MOTION.page * 1.25}ms * var(--motion-factor, 1)) var(--ease-in-out)`,
              ].join(", "),
            }}
          >
            {node}
          </div>
        );
      })}
    </div>
  );
}

// ===== expanded 态 SVG 呼吸律动边框（已移除） =====
// 该组件是"长方形淡黑边框"的真凶：<svg> 没有 viewBox，导致 <rect width="99" height="99">
// 按 99px 像素绘制而非铺满画布；island-belt-static 动画又让它呼吸闪动。
// 用户明确要求展开态看起来像窗口阴影（与其它状态一致），故不再渲染，组件一并删除。

// ===== expanded 态内容（音乐 / 日历 / 日程 / 通知 四页 + 底部页码指示器） =====
function ExpandedContent({
  page,
  visible,
  musicData,
  lyrics,
  onSelectPage,
  onOpenScheduleDate,
}: {
  page: number;
  /** 展开态是否可见 —— 四页同时 mounted，通知页/日程页靠它 gate 住轮询（否则一直读盘） */
  visible: boolean;
  musicData: MusicData | null;
  lyrics: LyricLine[];
  onSelectPage: (index: number) => void;
  /** 日历页双击格子 → 跳到日程页并定位那一天 */
  onOpenScheduleDate: (date: Date) => void;
}) {
  // 四页同时 mounted，用 class 做透明度 + 轻微位移过渡（与 medium 态同机制）
  const pages: { key: string; node: React.ReactNode }[] = [
    { key: "music", node: <MusicDetailView data={musicData} lyrics={lyrics} /> },
    { key: "calendar", node: <CalendarPage visible={visible} onOpenSchedule={onOpenScheduleDate} /> },
    { key: "schedule", node: <SchedulePage visible={visible} /> },
    { key: "notification", node: <NotificationPage visible={visible} /> },
    { key: "clipboard", node: <ClipboardPage visible={visible} onClose={() => onSelectPage(0)} /> },
  ];
  const safePage = Math.min(Math.max(page, 0), pages.length - 1);

  return (
    <div className="w-full h-full relative">
      {pages.map((p, i) => (
        <div
          key={p.key}
          className={`island-page ${i === safePage ? "island-page-active" : "island-page-inactive"}`}
          aria-hidden={i !== safePage}
          // 静止位移按页序给方向（见 PAGE_SHIFT）：向前翻旧页往上走、新页从下方进来，
          // 向后翻完全对称。透明度和时长仍由 .island-page-* 管。
          style={{
            // 当前页用 `none`：非 none 的 transform 会让这一页成为 containing block，
            // 改变后代 backdrop-filter（日程编辑器/弹窗的毛玻璃）的取样根。
            transform:
              i === safePage ? "none" : `translateY(${Math.sign(i - safePage) * PAGE_SHIFT}px)`,
          }}
        >
          {p.node}
        </div>
      ))}

      {/* 底部页码：全圆点，当前页为高亮圆点 */}
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 3,
          display: "flex",
          justifyContent: "center",
          zIndex: 6,
        }}
      >
        <PageIndicator count={pages.length} activeIndex={safePage} onSelect={onSelectPage} />
      </div>
    </div>
  );
}

// ===== expanded 态音乐详情（两行布局 + 音频可视化 + 封面光晕） =====
function MusicDetailView({
  data,
  lyrics,
}: {
  data: MusicData | null;
  lyrics: import("../types/lyrics").LyricLine[];
}) {
  const { t } = useI18n();
  const color = "var(--island-text)";
  const muted = "var(--island-text-muted)";

  // 封面主色：三态共用同一个来源（hook）—— 光晕、丝线、播放键、进度条都是它，
  // 因此"封面周围的光晕颜色 = 进度条颜色"必定一致。
  const {
    accent: accentColor,
    accent2: accentColor2,
    accentComplement: accentColorComplement,
  } = useCoverAccent(data?.cover_url ?? null);

  // 「逐字歌词」总开关：关掉时连合成扫字也不做（用户明确表示不要逐字）。
  // 行级源（网易云/QQ/酷狗/lrclib）没有 words，由 LyricWords 之前先合成一份，
  // 所以这个开关必须在这里读、往下传，不能只依赖 provider 是否给了 words。
  const wordByWord = useSettings((s) => s.settings.wordByWordEnabled);
  // 全局歌词时间偏移（与胶囊态同一份设置、同一个换算）
  const lyricOffsetMs = useSettings((s) => s.settings.lyricOffsetMs);
  // 平台偏移：歌词最终来自 QQ/网易云/酷狗时各加一份（最终 = 全局 + 平台）
  const lyricPlatformOffsets = useSettings((s) => s.settings.lyricPlatformOffsets);
  const lyricsProvider = useLyricsProvider();
  const lyricTotalOffsetMs =
    lyricOffsetMs + platformOffsetFor(lyricsProvider, lyricPlatformOffsets);

  // 拖动跳转（seek）：逻辑全在 useScrub 里，与悬浮态共用同一份（见 hooks/useScrub.ts）。
  // ⚠️ hook 必须放在下面 `if (!data?.active) return` **之前**：那个提前 return 会跳过
  // 它后面的所有 hook，曲目一旦变成"无活跃音乐"，前后两次渲染的 hook 数量就不一致，
  // 直接抛 "Rendered fewer hooks than expected"。tsc 抓不到这类错误，只能靠摆位置。
  const scrub = useScrub({
    durationSec: data?.duration ?? 0,
    positionSec: data?.position ?? 0,
    tick: data?.timestamp ?? 0,
    enabled: isStageControlActive(),
  });

  if (!data?.active) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-2 px-[18px] py-[16px]" style={{ color }}>
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" style={{ opacity: 0.3 }}>
          <path d="M9 18V5l12-2v13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          <circle cx="6" cy="18" r="3" stroke="currentColor" strokeWidth="1.5"/>
          <circle cx="18" cy="16" r="3" stroke="currentColor" strokeWidth="1.5"/>
        </svg>
        <span className="text-[12px]" style={{ color: muted }}>
          {data?.diag ? `⚠ ${data.diag}` : t("music.noActive")}
        </span>
      </div>
    );
  }

  // timeline 为 0 时用模拟进度；duration 也为 0 时不显示百分比
  const hasRealDuration = data.duration > 0;

  // —— 拖动跳转（seek）——
  // 只有 Stage API 支持 seek（SMTC 侧没有这条命令），所以没开启时条完全不可交互，
  // 连光标都不变 —— 不给出一个按不动的 affordance。
  const seekable = hasRealDuration && isStageControlActive();

  const posSec = scrub.scrubSec ?? (data.position || 0);
  const progress = hasRealDuration ? Math.min((posSec / data.duration) * 100, 100) : 0;
  // 色条与游标圆点共用同一个百分比：没有真实时长时给 2% 的"起步宽度"，
  // 让 0:00 也能看出这是一条进度轨道（原实现只给色条、游标会停在 0 处）。
  const progressPct = Math.min(Math.max(progress, hasRealDuration ? 0 : 2), 100);
  const scrubbing = scrub.scrubbing;

  // 播放控制：默认走系统媒体接口（SMTC）；Stage API 核对通过时改走它。
  // 路由与回退规则见 services/playbackControl.ts —— 这里只报语义动作，不关心走哪条路。
  const handlePlayPause = async () => {
    await controlPlayback("toggle");
  };
  const handlePrev = async () => {
    await controlPlayback("prev");
  };
  const handleNext = async () => {
    await controlPlayback("next");
  };

  return (
    <div className="w-full h-full relative overflow-hidden" style={{ color }}>
      {/* 背景：3 条"丝状"音频可视化铺满岛体（用户要求 2~4 条）。
          都关掉镜像线、只留细线 + 低透明度；相位与波幅各不相同，
          避免一眼看出是同一张图复制三份。封面不透明，左栏那部分自然被盖住。 */}
      <div className="absolute inset-0 pointer-events-none" style={{ zIndex: 0 }}>
        <div style={{ position: "absolute", left: 0, right: 0, top: "4%", height: "30%" }}>
          <AudioWaveLine
            color={accentColor} color2={accentColor2} playing={!!data.playing}
            amplitude={0.95} phase={0} thickness={0.9 * WAVE_THICKNESS_SCALE} opacityScale={0.55} mirror={false}
          />
        </div>
        <div style={{ position: "absolute", left: 0, right: 0, top: "36%", height: "30%" }}>
          <AudioWaveLine
            color={accentColor} color2={accentColor2} playing={!!data.playing}
            amplitude={1.2} phase={1.9} thickness={0.75 * WAVE_THICKNESS_SCALE} opacityScale={0.42} mirror={false}
          />
        </div>
        <div style={{ position: "absolute", left: 0, right: 0, top: "68%", height: "30%" }}>
          <AudioWaveLine
            color={accentColor} color2={accentColor2} playing={!!data.playing}
            amplitude={0.7} phase={3.4} thickness={1 * WAVE_THICKNESS_SCALE} opacityScale={0.34} mirror={false}
          />
        </div>
      </div>

      {/* 内容层（用户要求的新布局）：
          左栏 = 封面（媒体来源压在封面左下角）+ 封面下方的控件
          右栏 = 顶部 [歌名][歌手] 横向排列 → 中间歌词 → 底部进度条 + 时间
          四周留 16~18px，任何元素都不贴岛体边缘。 */}
      <div
        className="w-full h-full relative flex flex-row gap-[20px] px-[18px] pt-[16px] pb-[16px]"
        style={{ zIndex: 1 }}
      >
        {/* 左栏：封面在上（媒体来源压在封面左下角）；控件贴栏底 —— 水平居中于封面、
            垂直与右栏进度条落在同一条水平线上（用户要求）。 */}
        <div className="shrink-0 flex flex-col" style={{ width: 170 }}>
          {/* 封面 = 这一页唯一的重心，与折线同源的光晕 */}
          <div
            className="relative shrink-0 overflow-hidden"
            style={{
              width: 170,
              height: 170,
              borderRadius: 16,
              background: data.cover_url ? "transparent" : "var(--surface-1)",
              border: "1px solid var(--island-border)",
              boxShadow: `
                0 0 0 1px ${accentColor}30,
                0 0 30px 6px ${accentColor}4d,
                0 10px 26px rgba(0,0,0,0.45)
              `,
            }}
          >
            {data.cover_url ? (
              <img
                src={data.cover_url}
                alt=""
                className="absolute inset-0 w-full h-full object-cover"
                draggable={false}
              />
            ) : (
              <div className="absolute inset-0 flex items-center justify-center opacity-30">
                <svg width="36" height="36" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/>
                </svg>
              </div>
            )}

            {/* 媒体来源：压在封面左下角（用户要求）。深色半透明底 + 发丝边，
                不管封面明暗都读得清；左侧圆点跟随播放状态。 */}
            {data.app_name && (
              <span
                className="absolute flex items-center gap-[5px] max-w-[calc(100%-20px)]"
                style={{
                  left: 10,
                  bottom: 10,
                  padding: "3px 8px",
                  borderRadius: 6,
                  fontSize: 9.5,
                  letterSpacing: 0.2,
                  background: "rgba(0,0,0,0.45)",
                  border: "1px solid rgba(255,255,255,0.14)",
                  color: "rgba(255,255,255,0.92)",
                }}
              >
                <i
                  style={{
                    width: 5, height: 5, borderRadius: "50%", flex: "0 0 auto",
                    background: data.playing ? "#4ade80" : "rgba(210,210,210,0.55)",
                  }}
                />
                <span className="truncate">{data.app_name}</span>
              </span>
            )}
          </div>

          {/* 控件：封面下方、贴栏底。justify-center = 与封面共用一条垂直中线（水平居中）；
              marginTop:auto + marginBottom:2px 把它的垂直中心压到右栏进度条的中心线上
              （进度条块高 23px、条本身中心距栏底 20.5px，控件高 38px → 底部留 2px）。 */}
          <div
            className="flex items-center justify-center gap-[6px]"
            style={{ marginTop: "auto", marginBottom: 2 }}
          >
            <button
              onClick={handlePrev}
              aria-label={t("music.prev")}
              className="flex items-center justify-center p-1.5 hover:opacity-100 hover:scale-110 active:scale-95 transition-all cursor-pointer"
              style={{ background: "none", border: "none", color: "var(--island-text)", opacity: 0.85 }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6l8.5 6V6z"/></svg>
            </button>
            <button
              onClick={handlePlayPause}
              aria-label={data.playing ? t("music.pause") : t("music.play")}
              className="flex items-center justify-center rounded-full shrink-0 hover:scale-105 active:scale-95 transition-all cursor-pointer"
              style={{
                width: 38, height: 38,
                background: "var(--surface-2)",
                border: `1px solid ${accentColor}70`,
                boxShadow: `0 0 16px 2px ${accentColor}59`,
                color: "var(--island-text)",
              }}
            >
              {data.playing ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              )}
            </button>
            <button
              onClick={handleNext}
              aria-label={t("music.next")}
              className="flex items-center justify-center p-1.5 hover:opacity-100 hover:scale-110 active:scale-95 transition-all cursor-pointer"
              style={{ background: "none", border: "none", color: "var(--island-text)", opacity: 0.85 }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
            </button>
          </div>
        </div>

        {/* 右栏：顶部 [歌名][歌手] 横排 → 中间歌词（flex-1 垂直居中）→ 底部进度条 + 时间 */}
        <div className="relative flex-1 min-w-0 flex flex-col">
          {/* 顶部横排：歌名是焦点（大、半粗），歌手·专辑紧随其后并限宽，长名自动省略 */}
          <div className="flex items-baseline gap-[10px] min-w-0" style={{ zIndex: 1 }}>
            <div className="text-[19px] font-semibold leading-tight truncate min-w-0">
              {data.title || t("music.unknownTitle")}
            </div>
            <div
              className="text-[11.5px] leading-tight truncate shrink-0"
              style={{ color: muted, maxWidth: "46%" }}
            >
              {data.artist || t("music.unknownArtist")}
              {data.album ? ` · ${data.album}` : ""}
            </div>
          </div>
          <LyricsBlock
          lyrics={lyrics}
          positionMs={lyricPositionMs(data.position, lyricTotalOffsetMs)}
          playing={data.playing}
          accent={accentColor}
          wordAccent={accentColorComplement}
          wordByWord={wordByWord}
        />

          {/* 进度条 + 时间：时间紧贴条下（5px），"现在到哪了"一眼可读 */}
          <div className="relative mt-[12px]" style={{ zIndex: 1 }}>
            {/* 命中区：条本体只有 5px 高，直接拿它当目标根本点不准 ——
                上下各给 6px 透明内边距把可点/可拖范围撑到 17px，
                再用等量负外边距抵消，视觉位置与原实现逐像素一致。 */}
            <div
              ref={scrub.barRef}
              className={seekable ? "cursor-pointer" : undefined}
              data-tip={seekable ? t("music.seekTip") : undefined}
              style={{ padding: "6px 0", margin: "-6px 0", touchAction: "none" }}
              {...scrub.handlers}
            >
              {/* 进度条：轨道与已播段都带封面同色光晕（与丝线、封面、播放键同源） */}
              <div
                className="w-full h-[5px] rounded-full relative"
                style={{ background: "var(--slider-track)", boxShadow: `0 0 10px 1px ${accentColor}40` }}
              >
                <div
                  className="absolute left-0 top-0 bottom-0 rounded-full"
                  style={{
                    width: `${progressPct}%`,
                    background: `linear-gradient(90deg, ${accentColor}, ${accentColor2})`,
                    boxShadow: `0 0 8px ${accentColor}80`,
                    // 拖动中要跟手，不能有过渡（否则游标追不上指针）
                    transition: scrubbing ? "none" : "width 0.3s linear",
                  }}
                />
                <div
                  className="absolute rounded-full"
                  style={{
                    left: `${progressPct}%`,
                    top: "50%",
                    width: 9,
                    height: 9,
                    marginLeft: -4.5,
                    marginTop: -4.5,
                    background: "#ffffff",
                    boxShadow: "0 0 6px rgba(255,255,255,0.5)",
                    transition: scrubbing ? "none" : "left 0.3s linear",
                  }}
                />
              </div>
            </div>
            <div
              className="flex justify-between mt-[5px]"
              style={{ fontSize: 10.5, color: muted, fontVariantNumeric: "tabular-nums" }}
            >
              <span>{formatClock(posSec)}</span>
              <span>{hasRealDuration ? formatClock(data.duration) : "—:—"}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ===== 歌词显示组件 =====
// 显示附近 3 行歌词（上一行 + 当前行 + 下一行），当前行高亮
function LyricsBlock({
  lyrics,
  positionMs,
  playing,
  accent,
  wordAccent,
  wordByWord,
}: {
  lyrics: LyricLine[];
  positionMs: number;
  playing: boolean;
  /** 封面主色：与光晕/丝线/进度条/播放键同源，由 useCoverAccent 从封面提取 */
  accent: string;
  /** 逐字高亮色：封面主色的互补色（整行已用主色，逐字再用主色就分不出来了） */
  wordAccent: string;
  /** 「逐字歌词」开关：关掉时连合成扫字也不做 */
  wordByWord: boolean;
}) {
  const { t } = useI18n();
  // 位置要先过一遍单调平滑：QQ 音乐偶发回退几十毫秒～几秒，
  // 直接拿来选行就会「刚切到下一句又跳回上一句」。
  const pos = usePlaybackPosition(positionMs, playing);
  // 找当前歌词行索引
  const currentIdx = lyrics.length > 0
    ? lyrics.reduce<number | null>(
        (acc, line, idx) => (line.time_ms <= pos ? idx : acc),
        null
      )
    : null;

  // 无歌词 → 一行状态，但仍占据歌词区（保证有/无歌词时"歌名在顶、控制在底"的骨架不变）
  if (lyrics.length === 0) {
    return (
      <div
        className="flex-1 min-h-0 mt-[10px] flex items-center text-[11px]"
        style={{ color: "var(--island-text-muted)" }}
      >
        <LyricCrossfade
          text={playing ? t("music.waitingLyricPlaying") : t("music.waitingLyricPaused")}
        />
      </div>
    );
  }

  // 多行歌词：视口固定 5 行，每行按"全局行号 × 行高"绝对定位，外层整条轨道用
  // translateY 滚动 —— 换行永远是"滑上去一格"，不存在重锚，也不会整块跳一格。
  // 旧实现每次跳行都会同时改字号（13/11 → 行高不同）和行位置，那正是展开态"闪"的来源。
  const cur = currentIdx ?? 0;
  const ROW_H = 18; // 固定行高：位移与行数成精确整数倍，不累积半像素
  const GAP = 2;
  const SLOT = ROW_H + GAP;
  const VIEW_ROWS = 5;
  const LEAD = 2; // 当前行固定落在视口第 3 行
  const BUFFER = 6; // 视口上下各多渲染 6 行，行在遮罩之外才卸载

  const from = Math.max(0, cur - LEAD - BUFFER);
  const to = Math.min(lyrics.length, cur + VIEW_ROWS - LEAD + BUFFER);

  // 同一毫秒上的多行歌词（对唱 / 翻译行）会让 key 撞车 → React 复用错节点，正好复现"闪"。
  const nthByTime = new Map<number, number>();
  const rows = lyrics.slice(from, to).map((line, k) => {
    const nth = (nthByTime.get(line.time_ms) ?? 0) + 1;
    nthByTime.set(line.time_ms, nth);
    return { line, idx: from + k, key: `${line.time_ms}#${nth}` };
  });

  return (
    // 歌词左对齐、占据标题与进度条之间的弹性区并垂直居中：
    // 与左侧封面构成"图 + 文"的整块阅读区（原实现是居中对齐，与封面的左轴打架）。
    <div className="flex-1 min-h-0 mt-[10px] flex flex-col justify-center min-w-0">
      <div
        className="relative overflow-hidden lyric-fade-y"
        style={{ height: VIEW_ROWS * ROW_H + (VIEW_ROWS - 1) * GAP }}
      >
        <div
          style={{
            position: "relative",
            height: 0,
            transform: `translateY(${(LEAD - cur) * SLOT}px)`,
            transition: "transform calc(340ms * var(--motion-factor, 1)) var(--ease-out)",
            willChange: "transform",
          }}
        >
          {rows.map(({ line, idx, key }) => {
            const dist = Math.abs(idx - cur);
            const isCurrent = dist === 0;
            // 逐字（卡拉OK）只做**当前行**。两条来路合并到 lineWords()：
            // 1. 自带逐字时间轴（Folia / Now Playing / AMLL TTML）→ 原样使用；
            // 2. 只有行级时间的源（网易云 / QQ / 酷狗 / lrclib）→ 按字权合成一份
            //    「假逐字」，扫字动画与真逐字完全同一条渲染路径（见 utils/lyricSweep）。
            // 不给所有行都建 span：66ms 一跳的重渲染下，一行就够表达"唱到哪个字"。
            const words = isCurrent && wordByWord ? lineWords(line, lyrics, idx) : null;
            return (
              <div
                // key 用行时间戳（不是"窗口内序号"）：窗口滑动时同一行的 key 不变，
                // 否则整条轨道重挂载，过渡从头开始 —— 那是另一种闪。
                key={key}
                className="min-w-0 max-w-full lyric-fade-x"
                style={{
                  position: "absolute",
                  top: idx * SLOT,
                  left: 0,
                  right: 0,
                  height: ROW_H,
                  lineHeight: `${ROW_H}px`,
                  fontSize: isCurrent ? 13 : 11,
                  fontWeight: isCurrent ? 500 : 400,
                  // 当前行用封面主色（与光晕/进度条同源）；相邻行保持正文色，
                  // 靠透明度分层，避免整块歌词被彩色淹没。
                  color: isCurrent ? accent : "var(--island-text)",
                  opacity: isCurrent ? 1 : dist === 1 ? 0.46 : 0.22,
                  // 当前行自发光同样取封面色，与进度条的那层辉光一致
                  textShadow: isCurrent ? `0 0 14px ${accent}59` : "none",
                  // 时长跟着「动画速度」走：--motion-factor 由岛根节点的 motionVars 下发，
                  // 设置页之外（预览等）没有该变量时按 1 计。
                  transition:
                    "font-size calc(220ms * var(--motion-factor, 1)) var(--ease-out), opacity calc(220ms * var(--motion-factor, 1)) var(--ease-out), color calc(260ms * var(--motion-factor, 1)) var(--ease-out), text-shadow calc(260ms * var(--motion-factor, 1)) var(--ease-out)",
                }}
              >
                {words ? (
                  // 逐字进度：整行高亮用封面主色，扫过的字用互补色（见 LyricWords）
                  <LyricWords
                    words={words}
                    positionMs={pos}
                    lineColor={accent}
                    wordColor={wordAccent}
                    playing={playing}
                  />
                ) : (
                  <LyricCrossfade text={line.text} />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../../languages";
import { useSettings } from "../../stores/settings";
import { useScheduleStore } from "../../stores/schedule";
import { sendNotification } from "../../services/notify";
import Hint from "../Hint";
import Toggle from "./Toggle";

type AppLogInfo = {
  path: string | null;
  persist: boolean;
  /** 运行时日志总开关；关掉后后端不再记录任何一行 */
  enabled: boolean;
  mode: string;
  integrity: string | null;
  hint: string;
};

/** 内存/CPU 采样的当前配置（Rust 侧 `memwatch_info`，camelCase）。 */
type MemWatchInfo = {
  enabled: boolean;
  path: string;
  toFile: boolean;
  mode: string;
  intervalMs: number;
};

/** 采样间隔可选值，与设置里的 `memoryMonitorIntervalMs` 一致。 */
const MEMORY_INTERVALS = [1000, 2000, 5000, 15000] as const;
/** 设置页气泡的悬停节奏：与日程页统一为 320ms。 */
const HINT_DELAY_MS = 320;

type BridgeStatus = {
  running: boolean;
  port: number;
  endpoint: string;
  item_count: number;
};

type ChatSourceStatus = { kind: string; state: string; rows: number };

type DevSnapshot = {
  version: string;
  pid: number;
  integrity: string | null;
  log_path: string | null;
  log_mode: string;
  persist: boolean;
  bridge: BridgeStatus;
  sidecar: { running?: boolean; reason?: string; note?: string } | null;
  chat: ChatSourceStatus[];
  notifications: { wal_len: number; wal_mtime: number; db_mtime: number };
};

type MusicInfo = {
  active?: boolean;
  playing?: boolean;
  title?: string | null;
  artist?: string | null;
  status?: string | null;
  position?: number;
  duration?: number;
  sessions_diag?: string | null;
};

const TAIL_LINES = 200;
const REFRESH_MS = 1500;
const SNAPSHOT_MS = 3000;

/**
 * 上一次导出的落盘路径。
 *
 * 存在模块作用域而不是组件状态：切到别的分区再回来不要丢，但应用重启后要清空
 * （用户要求「路径显示不加时间限制，下次打开应用时刷新」）。设置窗口是独立
 * webview，重开设置窗口同样会重置 —— 都算「下次打开」。
 */
let lastExportPath: string | null = null;

/** 时间戳（Unix 秒）→ 本地 `HH:MM:SS`；0 视作「读不到」。 */
function formatStamp(sec: number): string {
  if (!sec) return "—";
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 本地时间 `YYYY-MM-DD_HH-mm-ss`（24 小时制），用于导出文件名。 */
function fileStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
  );
}

type LogLevel = "E" | "W" | "I" | "D";

/**
 * 解析一行日志。
 *
 * 现行行格式：`[毫秒时间戳] [pid N] [级别] [功能] 正文`
 * 级别单字母（E/W/I/D），功能是**功能分类**而不是代码模块（启动 / 单实例 / 桥 /
 * 聊天 / 音乐 / 通知 / 日程…）—— 这个项目没有模块边界，按模块分组对排查没用。
 *
 * 兼容旧格式（`[ms] [pid N] [tag] 正文`，没有级别）：一律按 info 处理，
 * 方括号里的词当功能名，没有就落 `(untagged)`。
 */
function parseLine(line: string): { level: LogLevel; scope: string; text: string } {
  const m = line.match(/^\[\d+\] \[pid \d+\] \[([EWID])\] (?:\[([^\]\s]+)\] )?([\s\S]*)$/);
  if (m) {
    return { level: m[1] as LogLevel, scope: m[2] ?? UNTAGGED, text: m[3] };
  }
  const body = line.match(/^\[\d+\] \[pid \d+\] ([\s\S]*)$/)?.[1] ?? line;
  const tag = body.match(/^\[([^\]\s]+)\]/)?.[1];
  return { level: "I", scope: tag ?? UNTAGGED, text: body };
}

const UNTAGGED = "(untagged)";
/** 过滤器持久化键：跟着用户走，切分区/重启都不用重设。 */
const FILTER_KEY = "tauriisland.devLogFilter";
type Filter = { query: string; scope: string; level: LogLevel | "all" };
const DEFAULT_FILTER: Filter = { query: "", scope: "all", level: "all" };

function readFilter(): Filter {
  try {
    const raw = localStorage.getItem(FILTER_KEY);
    if (!raw) return DEFAULT_FILTER;
    const v = JSON.parse(raw) as Partial<Filter>;
    const level = v.level === "E" || v.level === "W" || v.level === "I" || v.level === "D"
      ? v.level
      : "all";
    return {
      query: typeof v.query === "string" ? v.query : "",
      scope: typeof v.scope === "string" ? v.scope : "all",
      level,
    };
  } catch {
    return DEFAULT_FILTER;
  }
}

/**
 * 设置页「开发者」分区。
 *
 * 两件事：
 * 1. **日志**：release 版没有控制台，用户唯一能提供的就是日志文件。让他在这里
 *    直接看到、复制、导出，比去 `%LOCALAPPDATA%` 翻文件快得多。
 * 2. **运行状态**：这块的功能故障（桥没起来、通知库读不到、SMTC 没会话）在界面上
 *    往往只表现为「某个卡片空着」，用户无从判断是没数据还是坏了。把原始状态摆在
 *    这里，排查时不用再要一份截图。
 */
export default function DeveloperSettings() {
  const { t } = useI18n();
  const { settings, updateSettings } = useSettings();
  const scheduleEvents = useScheduleStore((s) => s.events);
  const scheduleLoaded = useScheduleStore((s) => s.loaded);
  const loadSchedule = useScheduleStore((s) => s.load);

  const [info, setInfo] = useState<AppLogInfo | null>(null);
  const [memInfo, setMemInfo] = useState<MemWatchInfo | null>(null);
  const [snapshot, setSnapshot] = useState<DevSnapshot | null>(null);
  const [music, setMusic] = useState<MusicInfo | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 上一次导出的落盘路径：常驻显示，不超时消失（下次打开应用才清空） */
  const [exportPath, setExportPath] = useState<string | null>(lastExportPath);
  const [filter, setFilter] = useState<Filter>(readFilter);
  const preRef = useRef<HTMLPreElement | null>(null);
  const stickToBottom = useRef(true);

  const load = useCallback(async () => {
    try {
      const [i, l, m] = await Promise.all([
        invoke<AppLogInfo>("app_log_info"),
        invoke<string[]>("app_log_tail", { maxLines: TAIL_LINES }),
        invoke<MemWatchInfo>("memwatch_info"),
      ]);
      setInfo(i);
      setLines(l);
      setMemInfo(m);
    } catch {
      // 取不到就保持上一次的内容，页面上还有「日志不可写」的提示
    }
  }, []);

  const loadSnapshot = useCallback(async () => {
    try {
      setSnapshot(await invoke<DevSnapshot>("dev_snapshot"));
    } catch {
      // 状态拿不到不影响日志区，保持上一次的值
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    void loadSnapshot();
    const timer = window.setInterval(() => void loadSnapshot(), SNAPSHOT_MS);
    return () => window.clearInterval(timer);
  }, [loadSnapshot]);

  // 设置是「写入本地文件」的真源：进页面时先把持久化的开关推给后端，
  // 否则用户关掉后重开应用又会被默认值打开。
  useEffect(() => {
    void invoke("app_log_set_persist", { enabled: settings.logToFile }).catch(() => {});
  }, [settings.logToFile]);

  // 总开关也由设置推给后端：用户关掉后再开机也不该有日志
  useEffect(() => {
    void invoke("app_log_set_enabled", { enabled: settings.logEnabled }).catch(() => {});
  }, [settings.logEnabled]);

  // 内存采样同样由设置驱动：值没变时后端会直接返回，不会重开文件
  useEffect(() => {
    void invoke("memwatch_apply", {
      enabled: settings.memoryMonitorEnabled,
      toFile: settings.memoryMonitorToFile,
      mode: settings.memoryMonitorMode,
      intervalMs: settings.memoryMonitorIntervalMs,
    })
      .then(() => void load())
      .catch(() => {
        /* 采样配置推不下去也不影响日志区 */
      });
  }, [
    load,
    settings.memoryMonitorEnabled,
    settings.memoryMonitorToFile,
    settings.memoryMonitorMode,
    settings.memoryMonitorIntervalMs,
  ]);

  // 过滤器跟着用户走：切分区、重开设置窗口都保留
  useEffect(() => {
    try {
      localStorage.setItem(FILTER_KEY, JSON.stringify(filter));
    } catch {
      /* localStorage 不可用就只在内存里生效 */
    }
  }, [filter]);

  useEffect(() => {
    const el = preRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const flash = (msg: string) => {
    setNote(msg);
    window.setTimeout(() => setNote(null), 2600);
  };

  const onTogglePersist = async (v: boolean) => {
    updateSettings({ logToFile: v });
    await invoke("app_log_set_persist", { enabled: v }).catch(() => {});
    await load();
  };

  const onSetMode = async (mode: "append" | "overwrite") => {
    updateSettings({ logMode: mode });
    await invoke("app_log_set_mode", { mode }).catch((e) => flash(String(e)));
    flash(t("settings.developer.modeSaved"));
    await load();
  };

  const onCopy = async () => {
    try {
      // 复制「当前可见」而不是原始缓冲：筛出来的才是有用的（Folia 同口径）
      await navigator.clipboard.writeText(visible.map((e) => e.line).join("\n"));
      flash(t("settings.developer.copied"));
    } catch {
      flash(t("settings.developer.copyFailed"));
    }
  };

  const onExport = async () => {
    try {
      // 文件名时间戳由渲染进程给：本地时区、24 小时制
      const path = await invoke<string>("app_log_export", { stamp: fileStamp() });
      // 落盘路径常驻显示（用户要求不加时间限制），只有重开应用才清空
      lastExportPath = path;
      setExportPath(path);
      setNote(null);
    } catch (e) {
      flash(String(e));
    }
  };

  const onClear = async () => {
    try {
      await invoke("app_log_clear");
      await load();
      flash(t("settings.developer.cleared"));
    } catch (e) {
      flash(String(e));
    }
  };

  const onReveal = async () => {
    try {
      await invoke("app_log_reveal");
    } catch (e) {
      flash(String(e));
    }
  };

  const onRevealMemory = async () => {
    try {
      await invoke("memwatch_reveal");
    } catch (e) {
      flash(String(e));
    }
  };

  const onReadMusic = async () => {
    setBusy(true);
    try {
      setMusic(await invoke<MusicInfo>("get_music"));
    } catch (e) {
      flash(String(e));
    } finally {
      setBusy(false);
    }
  };

  const onCheckNotifications = async () => {
    setBusy(true);
    try {
      const r = await invoke<{ changed: boolean }>("check_notifications");
      flash(r.changed ? t("settings.developer.notifChanged") : t("settings.developer.notifSame"));
      await loadSnapshot();
    } catch (e) {
      flash(String(e));
    } finally {
      setBusy(false);
    }
  };

  // ── 日志筛选（仿 Folia：搜索 + 功能 + 级别） ──
  const entries = lines.map((line) => ({ line, ...parseLine(line) }));
  const scopes = (() => {
    const counts = new Map<string, number>();
    for (const e of entries) {
      counts.set(e.scope, (counts.get(e.scope) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  })();

  const query = filter.query.trim().toLowerCase();
  const visible = entries.filter((e) => {
    if (filter.level !== "all" && e.level !== filter.level) return false;
    if (filter.scope !== "all" && e.scope !== filter.scope) return false;
    if (query && !e.line.toLowerCase().includes(query)) return false;
    return true;
  });

  const setF = (patch: Partial<Filter>) => setFilter((f) => ({ ...f, ...patch }));

  const onToggleEnabled = async (v: boolean) => {
    updateSettings({ logEnabled: v });
    await invoke("app_log_set_enabled", { enabled: v }).catch(() => {});
    await load();
  };

  /**
   * 自检：**不发系统通知**，只把状态写进日志。
   *
   * 用户明确要求「删除自检通知，或者把自检状态放进日志」——发一条通知去证明
   * 通知能用，代价是每次自检都往系统通知中心留一条噪音；写日志同样能留证据，
   * 而且导出日志时一起带走。
   */
  const onSelfCheck = async () => {
    setBusy(true);
    try {
      const s = snapshot;
      const parts = [
        `selfcheck: version=${s?.version ?? "?"}`,
        `pid=${s?.pid ?? "?"}`,
        `integrity=${s?.integrity ?? "?"}`,
        `log=${s?.log_path ?? "unavailable"}`,
        `mode=${s?.log_mode ?? "?"}`,
        `persist=${s?.persist ? "on" : "off"}`,
        `bridge=${s?.bridge?.running ? `on:${s.bridge.port}` : "off"}`,
        `items=${s?.bridge?.item_count ?? 0}`,
        `chat=${s && s.chat.length > 0 ? s.chat.map((c) => `${c.kind}:${c.state}/${c.rows}`).join(",") : "none"}`,
        `notifWAL=${s?.notifications?.wal_len ?? 0}B`,
        `schedule=${scheduleLoaded ? scheduleEvents.length : "unloaded"}`,
      ];
      const line = parts.join(" ");
      await invoke("app_log_note", { text: line });
      await load();
      flash(t("settings.developer.selfCheckDone"));
    } catch (e) {
      flash(String(e));
    } finally {
      setBusy(false);
    }
  };

  /**
   * 发送一条系统通知：验 AUMID / 通知权限。
   *
   * 注意它**不是**「自检通知」——自检已经改成写日志（上面那个按钮），这条是用户
   * 主动点一次、用来看系统通知到底能不能弹的探针，只在按下去时产生。
   */
  const onSendTestNotification = async () => {
    setBusy(true);
    try {
      await sendNotification({
        title: t("settings.developer.testNotifTitle"),
        body: t("settings.developer.testNotifBody"),
      });
      flash(t("settings.developer.testNotifSent"));
    } finally {
      setBusy(false);
    }
  };

  const btn =
    "px-2.5 py-1 rounded-md text-[11px] transition-colors disabled:opacity-40";
  const Row = ({ label, value }: { label: string; value: string }) => (
    <div className="flex items-start gap-2">
      <span className="text-[11px] opacity-50 shrink-0 w-[76px]">{label}</span>
      <span className="text-[11px] break-all opacity-80 select-text">{value}</span>
    </div>
  );

  const box = "rounded-lg px-3 py-2 space-y-1.5";
  const surface = { background: "var(--surface-1)" } as const;

  return (
    <div className="space-y-4">
      {/* ── 运行状态 ── */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span
            className="text-[12px] font-medium opacity-80"
            data-settings-section
            data-label={t("settings.developer.status")}
          >
            {t("settings.developer.status")}
          </span>
          <button
            type="button"
            className={btn}
            style={surface}
            onClick={() => void loadSnapshot()}
          >
            {t("settings.developer.refreshStatus")}
          </button>
        </div>

        <div className={`${box} grid grid-cols-2 gap-x-4`} style={surface}>
          <Row label={t("settings.developer.version")} value={snapshot?.version ?? "—"} />
          <Row label={t("settings.developer.pid")} value={String(snapshot?.pid ?? "—")} />
          <Row
            label={t("settings.developer.integrity")}
            value={snapshot?.integrity ?? info?.integrity ?? "—"}
          />
          <Row
            label={t("settings.developer.logMode")}
            value={
              snapshot?.log_mode === "overwrite"
                ? t("settings.developer.modeOverwrite")
                : t("settings.developer.modeAppend")
            }
          />
        </div>

        <div className={`${box} grid grid-cols-2 gap-x-4`} style={surface}>
          <Row
            label={t("settings.developer.bridge")}
            value={
              snapshot
                ? snapshot.bridge.running
                  ? t("settings.developer.bridgeOn", { port: snapshot.bridge.port })
                  : t("settings.developer.bridgeOff")
                : "—"
            }
          />
          <Row
            label={t("settings.developer.bridgeItems")}
            value={String(snapshot?.bridge.item_count ?? 0)}
          />
          <Row
            label={t("settings.developer.chat")}
            value={
              snapshot && snapshot.chat.length > 0
                ? snapshot.chat
                    .map((c) => `${c.kind}: ${c.state}/${c.rows}`)
                    .join("  ")
                : "—"
            }
          />
          <Row
            label={t("settings.developer.api")}
            value={
              snapshot?.sidecar
                ? snapshot.sidecar.running
                  ? t("settings.developer.apiRunning")
                  : t("settings.developer.apiOff")
                : "—"
            }
          />
          <Row
            label={t("settings.developer.notifications")}
            value={
              snapshot
                ? `WAL ${formatBytes(snapshot.notifications.wal_len)} · ${formatStamp(
                    snapshot.notifications.db_mtime
                  )}`
                : "—"
            }
          />
          <Row
            label={t("settings.developer.schedule")}
            value={
              scheduleLoaded
                ? t("settings.developer.scheduleCount", { count: scheduleEvents.length })
                : t("settings.developer.scheduleNotLoaded")
            }
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.readMusicHint")}>
            <button
              type="button"
              className={btn}
              style={surface}
              onClick={() => void onReadMusic()}
              disabled={busy}
            >
              {t("settings.developer.readMusic")}
            </button>
          </Hint>
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.checkNotificationsHint")}>
            <button
              type="button"
              className={btn}
              style={surface}
              onClick={() => void onCheckNotifications()}
              disabled={busy}
            >
              {t("settings.developer.checkNotifications")}
            </button>
          </Hint>
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.testNotificationHint")}>
            <button
              type="button"
              className={btn}
              style={surface}
              onClick={() => void onSendTestNotification()}
              disabled={busy}
            >
              {t("settings.developer.testNotification")}
            </button>
          </Hint>
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.selfCheckHint")}>
            <button
              type="button"
              className={btn}
              style={surface}
              onClick={() => void onSelfCheck()}
              disabled={busy || !settings.logEnabled}
            >
              {t("settings.developer.selfCheck")}
            </button>
          </Hint>
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.reloadScheduleHint")}>
            <button
              type="button"
              className={btn}
              style={surface}
              onClick={() => void loadSchedule()}
            >
              {t("settings.developer.reloadSchedule")}
            </button>
          </Hint>
        </div>

        {music && (
          <div className={box} style={surface}>
            <Row
              label={t("settings.developer.music")}
              value={
                music.active
                  ? `${music.title ?? "—"} / ${music.artist ?? "—"}`
                  : t("settings.developer.musicNone")
              }
            />
            <Row
              label={t("settings.developer.musicState")}
              value={`${music.status ?? "—"} · ${music.playing ? "playing" : "paused"} · ${(
                music.position ?? 0
              ).toFixed(1)}s`}
            />
            {music.sessions_diag && (
              <Row label={t("settings.developer.musicDiag")} value={music.sessions_diag} />
            )}
          </div>
        )}
      </div>

      {/* ── 日志 ── */}
      <div className="space-y-1.5 pt-1">
        <span
          className="text-[12px] font-medium opacity-80"
          data-settings-section
          data-label={t("settings.developer.log")}
        >
          {t("settings.developer.log")}
        </span>
        <div className={box} style={surface}>
          <Row
            label={t("settings.developer.path")}
            value={info?.hint ?? t("settings.developer.loading")}
          />
          <Row label={t("settings.developer.integrity")} value={info?.integrity ?? "—"} />
        </div>

        <Toggle
          label={t("settings.developer.enabled")}
          value={settings.logEnabled}
          onChange={(v) => void onToggleEnabled(v)}
        />
        {!settings.logEnabled && (
          <div className="text-[11px]" style={{ color: "var(--warning, #D97706)" }}>
            {t("settings.developer.disabledHint")}
          </div>
        )}

        <Toggle
          label={t("settings.developer.persist")}
          value={settings.logToFile}
          onChange={(v) => void onTogglePersist(v)}
        />

        <Toggle
          label={t("settings.developer.webviewMenu")}
          value={settings.webviewContextMenu}
          onChange={(v) => updateSettings({ webviewContextMenu: v })}
        />
        <div className="text-[10.5px] opacity-45 -mt-1">
          {t("settings.developer.webviewMenuHint")}
        </div>

        {/* 调试模式：从「高级」页搬来。控制控制台里每拍的 [useMusic] tick 这类日志 */}
        <Toggle
          label={t("settings.advanced.debugMode")}
          value={settings.debugMode}
          onChange={(v) => updateSettings({ debugMode: v })}
        />
        <div className="text-[10.5px] opacity-45 -mt-1">
          {t("settings.developer.debugModeHint")}
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[11px] opacity-50 shrink-0 w-[76px]">
            {t("settings.developer.logMode")}
          </span>
          {(["append", "overwrite"] as const).map((m) => {
            const active = settings.logMode === m;
            return (
              <Hint key={m} delayMs={HINT_DELAY_MS} detail={t("settings.developer.modeHint")}>
                <button
                  type="button"
                  className={`${btn} ${active ? "font-medium" : "opacity-55"}`}
                  style={{
                    background: active ? "var(--surface-2)" : "transparent",
                    boxShadow: active
                      ? "inset 0 0 0 1px var(--border, rgba(0,0,0,0.12))"
                      : "none",
                  }}
                  onClick={() => void onSetMode(m)}
                >
                  {m === "append"
                    ? t("settings.developer.modeAppend")
                    : t("settings.developer.modeOverwrite")}
                </button>
              </Hint>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.refreshHint")}>
            <button type="button" className={btn} style={surface} onClick={() => void load()}>
              {t("settings.developer.refresh")}
            </button>
          </Hint>
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.copyHint")}>
            <button
              type="button"
              className={btn}
              style={surface}
              onClick={() => void onCopy()}
              disabled={lines.length === 0}
            >
              {t("settings.developer.copy")}
            </button>
          </Hint>
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.exportHint")}>
            <button
              type="button"
              className={btn}
              style={surface}
              onClick={() => void onExport()}
              disabled={lines.length === 0}
            >
              {t("settings.developer.export")}
            </button>
          </Hint>
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.revealHint")}>
            <button
              type="button"
              className={btn}
              style={surface}
              onClick={() => void onReveal()}
              disabled={!info?.path}
            >
              {t("settings.developer.reveal")}
            </button>
          </Hint>
          <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.clearHint")}>
            <button type="button" className={btn} style={surface} onClick={() => void onClear()}>
              {t("settings.developer.clear")}
            </button>
          </Hint>
          {note && <span className="text-[11px] opacity-60">{note}</span>}
        </div>

        {exportPath && (
          <div className="flex items-start gap-2">
            <span className="text-[11px] opacity-50 shrink-0">
              {t("settings.developer.exportedAt")}
            </span>
            <span className="text-[11px] break-all opacity-80 select-text">{exportPath}</span>
          </div>
        )}

        {/* 日志筛选：搜索 / 模块 / 只看问题 */}
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            type="search"
            value={filter.query}
            onChange={(e) => setF({ query: e.target.value })}
            placeholder={t("settings.developer.filterSearch")}
            className="flex-1 min-w-[140px] px-2 py-1 rounded-md text-[11px] outline-none"
            style={{
              background: "var(--surface-1)",
              boxShadow: "inset 0 0 0 1px var(--border, rgba(0,0,0,0.12))",
            }}
          />
          <select
            value={filter.level}
            onChange={(e) => setF({ level: e.target.value as Filter["level"] })}
            className="px-1.5 py-1 rounded-md text-[11px] outline-none"
            style={{
              background: "var(--surface-1)",
              boxShadow: "inset 0 0 0 1px var(--border, rgba(0,0,0,0.12))",
            }}
          >
            <option value="all">{t("settings.developer.filterLevelAll")}</option>
            <option value="E">{t("settings.developer.filterLevelError")} (E)</option>
            <option value="W">{t("settings.developer.filterLevelWarn")} (W)</option>
            <option value="I">{t("settings.developer.filterLevelInfo")} (I)</option>
            <option value="D">{t("settings.developer.filterLevelDebug")} (D)</option>
          </select>
          <select
            value={filter.scope}
            onChange={(e) => setF({ scope: e.target.value })}
            className="px-1.5 py-1 rounded-md text-[11px] outline-none"
            style={{
              background: "var(--surface-1)",
              boxShadow: "inset 0 0 0 1px var(--border, rgba(0,0,0,0.12))",
            }}
          >
            <option value="all">{t("settings.developer.filterAllScopes", { count: lines.length })}</option>
            {scopes.map(([name, count]) => (
              <option key={name} value={name}>
                {name} ({count})
              </option>
            ))}
          </select>
        </div>
        <div className="text-[10.5px] opacity-45 select-text">
          {t("settings.developer.filterCount", { shown: visible.length, total: lines.length })}
        </div>

        <pre
          ref={preRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
          className="rounded-lg px-3 py-2 text-[10.5px] leading-[1.55] overflow-auto select-text whitespace-pre-wrap break-all"
          style={{
            background: "var(--surface-1)",
            maxHeight: 260,
            minHeight: 120,
            fontFamily: 'ui-monospace, "Cascadia Mono", "Consolas", monospace',
            opacity: 0.85,
          }}
        >
          {visible.length > 0
            ? visible.map((e) => e.line).join("\n")
            : lines.length > 0
              ? t("settings.developer.filterEmpty")
              : t("settings.developer.empty")}
        </pre>
      </div>

      {/* ── 内存监控 ── */}
      <div className="space-y-1.5 pt-1">
        <span
          className="text-[12px] font-medium opacity-80"
          data-settings-section
          data-label={t("settings.developer.memory")}
        >
          {t("settings.developer.memory")}
        </span>
        <div className="text-[10.5px] opacity-45">{t("settings.developer.memoryHint")}</div>

        <Toggle
          label={t("settings.developer.memoryEnabled")}
          value={settings.memoryMonitorEnabled}
          onChange={(v) => updateSettings({ memoryMonitorEnabled: v })}
        />

        <div className={`${box} space-y-1.5`} style={surface}>
          <Row
            label={t("settings.developer.memoryFile")}
            value={memInfo?.path ?? t("settings.developer.loading")}
          />
          <div className="flex items-center justify-between gap-2">
            <Toggle
              label={t("settings.developer.memoryToFile")}
              value={settings.memoryMonitorToFile}
              onChange={(v) => updateSettings({ memoryMonitorToFile: v })}
            />
            <Hint delayMs={HINT_DELAY_MS} detail={t("settings.developer.memoryFolderHint")}>
              <button
                type="button"
                className={btn}
                style={surface}
                onClick={() => void onRevealMemory()}
                disabled={!memInfo?.path}
              >
                {t("settings.developer.memoryFolder")}
              </button>
            </Hint>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-[11px] opacity-50 shrink-0 w-[76px]">
              {t("settings.developer.memoryMode")}
            </span>
            {(["append", "overwrite"] as const).map((m) => {
              const active = settings.memoryMonitorMode === m;
              return (
                <Hint key={m} delayMs={HINT_DELAY_MS} detail={t("settings.developer.modeHint")}>
                  <button
                    type="button"
                    className={`${btn} ${active ? "font-medium" : "opacity-55"}`}
                    style={{
                      background: active ? "var(--surface-2)" : "transparent",
                      boxShadow: active
                        ? "inset 0 0 0 1px var(--border, rgba(0,0,0,0.12))"
                        : "none",
                    }}
                    onClick={() => updateSettings({ memoryMonitorMode: m })}
                  >
                    {m === "append"
                      ? t("settings.developer.modeAppend")
                      : t("settings.developer.modeOverwrite")}
                  </button>
                </Hint>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-[11px] opacity-50 shrink-0 w-[76px]">
              {t("settings.developer.memoryInterval")}
            </span>
            {MEMORY_INTERVALS.map((ms) => {
              const active = settings.memoryMonitorIntervalMs === ms;
              return (
                <button
                  key={ms}
                  type="button"
                  className={`${btn} ${active ? "font-medium" : "opacity-55"}`}
                  style={{
                    background: active ? "var(--surface-2)" : "transparent",
                    boxShadow: active
                      ? "inset 0 0 0 1px var(--border, rgba(0,0,0,0.12))"
                      : "none",
                  }}
                  onClick={() => updateSettings({ memoryMonitorIntervalMs: ms })}
                >
                  {`${ms / 1000}s`}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

import { useEffect, useState } from "react";
import { useSettings } from "../../stores/settings";
import { useNameList } from "./useNameList";
import { useI18n } from "../../languages";
import { fetchMusic } from "../../services/music";
import { probeLocalLyric } from "../../services/playbackSources/folia";
import {
  describeControlStatus,
  describeNowPlayingOutcome,
  describeOutcome,
  describeStageOutcome,
  getControlStatus,
  getLocalLyricStatus,
  getNowPlayingStatus,
  getStageStatus,
  type ControlStatus,
  type LocalLyricStatus,
  type NowPlayingStatus,
  type StageStatus,
} from "../../services/playbackSources/status";
import { BTN_STYLE, FIELD_STYLE } from "./styles";
import Section from "./Section";
import Dropdown from "./Dropdown";
import type { Settings } from "../../types";

/** 歌词匹配优先级：auto＝跟随当前播放器，其余＝强制主源 */
const PROVIDER_OPTIONS: { key: Settings["lyricProviderPriority"]; labelKey: string }[] = [
  { key: "auto", labelKey: "settings.music.providerAuto" },
  { key: "qqmusic", labelKey: "settings.music.providerQq" },
  { key: "netease", labelKey: "settings.music.providerNetease" },
  { key: "kugou", labelKey: "settings.music.providerKugou" },
];

/** 本地歌词接口优先级 */
const LOCAL_PRIORITY_OPTIONS: { key: Settings["localLyricPriority"]; labelKey: string }[] = [
  { key: "local", labelKey: "settings.music.localPriorityLocal" },
  { key: "online", labelKey: "settings.music.localPriorityOnline" },
];

/** 偏移的滑杆范围：再大的偏差就不是「校准」而是歌词源本身错了 */
const OFFSET_RANGE = 1500;

/** 按平台的歌词偏移（三家播放器上报 position 的基线各不相同） */
type PlatformOffsetKey = keyof Settings["lyricPlatformOffsets"];

const PLATFORM_OFFSET_ROWS: { key: PlatformOffsetKey; labelKey: string }[] = [
  { key: "kugou", labelKey: "settings.music.platformKugou" },
  { key: "netease", labelKey: "settings.music.platformNetease" },
  { key: "qqmusic", labelKey: "settings.music.platformQq" },
];

const segmentStyle = (active: boolean) =>
  ({
    background: active ? "var(--surface-3)" : "transparent",
    cursor: "pointer",
    border: "none",
    color: active ? "var(--island-text)" : "var(--island-text-muted)",
    fontWeight: active ? 600 : 400,
  }) as const;

/**
 * 歌曲设置 - 白名单
 *
 * 参考 eIsland 的设置页：只有白名单内的播放器才会触发歌曲信息获取。
 * 匹配规则：忽略大小写 + 子串匹配（与 eIsland 一致）。
 * 白名单为空时不做任何过滤（避免清空后永远拿不到歌曲）。
 */
/**
 * 毫秒 → ` m:ss`（前面留一个全角空格，直接拼在曲名后）。
 * 同曲时两边时长应当接近 —— 这是判断「同一首歌的不同叫法」还是「放的不是同一首」的关键依据。
 */
function fmtDur(ms?: number): string {
  if (!ms || ms <= 0) return "";
  const total = Math.round(ms / 1000);
  return `　${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** 「歌曲」页：白名单 + 检测。接口配置已搬到「外部链接」页（见下方 MusicInterfacesSettings）。 */
export default function WhitelistSettings() {
  return <MusicSettings section="main" />;
}

/** 「外部链接」页里的 HTTP 歌词接口 / Now Playing / Stage API。 */
export function MusicInterfacesSettings() {
  return <MusicSettings section="interfaces" />;
}

function MusicSettings({ section }: { section: "main" | "interfaces" }) {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();
  const list = settings.musicWhitelist ?? [];

  const [input, setInput] = useState("");
  const [detecting, setDetecting] = useState(false);

  // 全局时间偏移：输入框用草稿值（允许中途是空串/只有一个负号），失焦或回车才落盘。
  // 滑杆则即时生效 —— 边听边拖最容易对准。
  const [offsetDraft, setOffsetDraft] = useState(String(settings.lyricOffsetMs));
  const commitOffset = (raw: string) => {
    const trimmed = raw.trim();
    const n = Number(trimmed);
    const next =
      trimmed !== "" && Number.isFinite(n)
        ? Math.max(-OFFSET_RANGE, Math.min(OFFSET_RANGE, Math.round(n)))
        : settings.lyricOffsetMs;
    updateSettings({ lyricOffsetMs: next });
    setOffsetDraft(String(next));
  };
  // 设置被别处改动时（滑杆、保存/放弃草稿的回滚）同步输入框里的字
  useEffect(() => {
    setOffsetDraft(String(settings.lyricOffsetMs));
  }, [settings.lyricOffsetMs]);

  // 按平台的偏移：同样草稿态，失焦才落盘，避免「输入 8 → 850」时被 clamp 打断。
  const [platformDrafts, setPlatformDrafts] = useState<Record<PlatformOffsetKey, string>>(
    () => ({
      kugou: String(settings.lyricPlatformOffsets.kugou),
      netease: String(settings.lyricPlatformOffsets.netease),
      qqmusic: String(settings.lyricPlatformOffsets.qqmusic),
    })
  );
  useEffect(() => {
    setPlatformDrafts({
      kugou: String(settings.lyricPlatformOffsets.kugou),
      netease: String(settings.lyricPlatformOffsets.netease),
      qqmusic: String(settings.lyricPlatformOffsets.qqmusic),
    });
  }, [settings.lyricPlatformOffsets]);
  const commitPlatformOffset = (key: PlatformOffsetKey, raw: string) => {
    const trimmed = raw.trim();
    const n = Number(trimmed);
    const current = settings.lyricPlatformOffsets[key];
    const next =
      trimmed !== "" && Number.isFinite(n)
        ? Math.max(-OFFSET_RANGE, Math.min(OFFSET_RANGE, Math.round(n)))
        : current;
    updateSettings({
      lyricPlatformOffsets: { ...settings.lyricPlatformOffsets, [key]: next },
    });
    setPlatformDrafts((prev) => ({ ...prev, [key]: String(next) }));
  };

  const { hint, setHint, exists, addEntry, removeEntry } = useNameList({
    list,
    commit: (next) => updateSettings({ musicWhitelist: next }),
    keys: {
      empty: "settings.music.emptyInput",
      exists: "settings.music.alreadyInWhitelist",
      added: "settings.music.added",
      removed: "settings.music.removed",
    },
  });

  // —— 本地歌词接口 ——
  // 该链路「失败一律静默」（设计如此），所以这里把最近一次尝试的结论显示出来，
  // 否则「没拿到逐字歌词」完全没法排查。
  const [localStatus, setLocalStatus] = useState<LocalLyricStatus | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeHint, setProbeHint] = useState<{ text: string; tone: "ok" | "warn" } | null>(null);
  // 超时用草稿态：直接在 onChange 里 clamp 会让"输入 5 → 300"没法打字
  const [timeoutDraft, setTimeoutDraft] = useState(String(settings.localLyricTimeoutMs));
  useEffect(() => {
    setLocalStatus(getLocalLyricStatus());
    const t = window.setInterval(() => setLocalStatus(getLocalLyricStatus()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // —— Stage API（Folia 32107）——
  // 它是唯一能给出「播放进度」的本地源，但采纳与否取决于曲目能否对上，
  // 所以这里把「取到的是哪首 / 有没有采纳」也显示出来 —— 否则进度不对时无从判断。
  const [stageStatus, setStageStatus] = useState<StageStatus | null>(null);
  const [controlStatus, setControlStatus] = useState<ControlStatus | null>(null);
  // —— Now Playing（9863）——
  // 它同时给歌词与进度，但**进度是推算值**：只跟播放/暂停、不跟 seek
  // （2026-10-11 真机实测：40s / 78 次采样，拖动进度条期间零跳变）。
  const [npStatus, setNpStatus] = useState<NowPlayingStatus | null>(null);
  const [npTimeoutDraft, setNpTimeoutDraft] = useState(String(settings.nowPlayingTimeoutMs));
  useEffect(() => {
    const sync = () => {
      setStageStatus(getStageStatus());
      setControlStatus(getControlStatus());
      setNpStatus(getNowPlayingStatus());
    };
    sync();
    const t = window.setInterval(sync, 1000);
    return () => window.clearInterval(t);
  }, []);
  useEffect(() => {
    setTimeoutDraft(String(settings.localLyricTimeoutMs));
  }, [settings.localLyricTimeoutMs]);
  useEffect(() => {
    setNpTimeoutDraft(String(settings.nowPlayingTimeoutMs));
  }, [settings.nowPlayingTimeoutMs]);

  const handleProbe = async () => {
    if (probing) return;
    setProbing(true);
    setProbeHint(null);
    try {
      const r = await probeLocalLyric();
      setProbeHint({ text: r.detail, tone: r.ok ? "ok" : "warn" });
    } catch {
      setProbeHint({ text: t("settings.music.probeFail"), tone: "warn" });
    } finally {
      setProbing(false);
    }
  };

  const commitTimeout = () => {
    const v = Number(timeoutDraft);
    const clamped = Number.isFinite(v)
      ? Math.min(5000, Math.max(300, Math.round(v)))
      : settings.localLyricTimeoutMs;
    updateSettings({ localLyricTimeoutMs: clamped });
    setTimeoutDraft(String(clamped));
  };

  const commitNpTimeout = () => {
    const v = Number(npTimeoutDraft);
    const clamped = Number.isFinite(v)
      ? Math.min(5000, Math.max(300, Math.round(v)))
      : settings.nowPlayingTimeoutMs;
    updateSettings({ nowPlayingTimeoutMs: clamped });
    setNpTimeoutDraft(String(clamped));
  };

  /** 从当前 SMTC 会话读取播放器标识并加入白名单（用未过滤的原始数据） */
  const handleDetect = async () => {
    if (detecting) return;
    setDetecting(true);
    setHint(null);
    try {
      // 显式传空白名单：这里要看「系统当前在放什么」的原始会话，
      // 不能被已有白名单挑选逻辑改变（否则检测出来的是已经在列表里的那个）。
      const m = await fetchMusic([]);
      const name = m.app_name?.trim();
      if (!name) {
        setHint({ text: t("settings.music.detectNone"), tone: "warn" });
        return;
      }
      if (exists(name)) {
        setHint({ text: t("settings.music.detectAlready", { name }), tone: "warn" });
        return;
      }
      updateSettings({ musicWhitelist: [...list, name] });
      setHint({ text: t("settings.music.added", { name }), tone: "ok" });
    } catch {
      setHint({ text: t("settings.music.detectFail"), tone: "warn" });
    } finally {
      setDetecting(false);
    }
  };

  const btnStyle = BTN_STYLE;

  return (
    <div className="space-y-4">
      {section === "main" && (
        <>
      {/* ① 歌词来源 */}
      <Section card label={t("settings.music.lyricSource")}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[12px]">{t("settings.music.autoBestLyric")}</div>
            <div className="text-[11px] opacity-55 leading-relaxed">
              {t("settings.music.autoBestLyricHint")}
            </div>
          </div>
          <div
            className={`switch shrink-0${settings.autoBestLyric ? " active" : ""}`}
            onClick={() => updateSettings({ autoBestLyric: !settings.autoBestLyric })}
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[12px]">{t("settings.music.providerPriority")}</div>
            <div className="text-[11px] opacity-55 leading-relaxed">
              {t("settings.music.providerPriorityHint")}
            </div>
          </div>
          <div className="shrink-0" style={{ width: 132 }}>
            <Dropdown
              value={settings.lyricProviderPriority}
              options={PROVIDER_OPTIONS}
              onChange={(v) => updateSettings({ lyricProviderPriority: v })}
              t={t}
              ariaLabel={t("settings.music.providerPriority")}
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[12px]">{t("settings.music.keepPlatformWords")}</div>
            <div className="text-[11px] opacity-55 leading-relaxed">
              {t("settings.music.keepPlatformWordsHint")}
            </div>
          </div>
          <div
            className={`switch shrink-0${settings.keepPlatformWordLyrics ? " active" : ""}`}
            onClick={() =>
              updateSettings({ keepPlatformWordLyrics: !settings.keepPlatformWordLyrics })
            }
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[12px]">{t("settings.music.localPriority")}</div>
            <div className="text-[11px] opacity-55 leading-relaxed">
              {t("settings.music.localPriorityHint")}
            </div>
          </div>
          <div
            className="flex shrink-0 gap-1 p-1 rounded-lg"
            style={{ background: "var(--surface-2)", border: "1px solid var(--island-border)" }}
          >
            {LOCAL_PRIORITY_OPTIONS.map((o) => (
              <button
                key={o.key}
                type="button"
                aria-pressed={settings.localLyricPriority === o.key}
                onClick={() => updateSettings({ localLyricPriority: o.key })}
                className="text-[11px] px-2.5 py-1 rounded-md"
                style={segmentStyle(settings.localLyricPriority === o.key)}
              >
                {t(o.labelKey)}
              </button>
            ))}
          </div>
        </div>
      </Section>

      {/* ② 时间与偏移 */}
      <Section card label={t("settings.music.timing")}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[12px]">{t("settings.music.offset")}</div>
            <div className="text-[11px] opacity-55 leading-relaxed">
              {t("settings.music.offsetHint")}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <input
              type="number"
              inputMode="numeric"
              value={offsetDraft}
              onChange={(e) => setOffsetDraft(e.target.value)}
              onBlur={(e) => commitOffset(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
              className="text-[12px] px-2 py-1.5 rounded-md outline-none tabular-nums"
              style={{ ...FIELD_STYLE, width: 84, textAlign: "right" }}
              aria-label={t("settings.music.offset")}
            />
            <span className="text-[11px] opacity-50">ms</span>
          </div>
        </div>

        <input
          type="range"
          min={-OFFSET_RANGE}
          max={OFFSET_RANGE}
          step={10}
          value={Math.max(-OFFSET_RANGE, Math.min(OFFSET_RANGE, settings.lyricOffsetMs))}
          onChange={(e) => {
            const v = Number(e.target.value);
            updateSettings({ lyricOffsetMs: v });
            setOffsetDraft(String(v));
          }}
          className="w-full"
          aria-label={t("settings.music.offset")}
        />
        <div className="flex items-center justify-between text-[11px] opacity-45">
          <span>−{OFFSET_RANGE}</span>
          <button
            type="button"
            onClick={() => {
              updateSettings({ lyricOffsetMs: 0 });
              setOffsetDraft("0");
            }}
            style={{ ...btnStyle, padding: "3px 8px", fontSize: 10 }}
          >
            {t("settings.music.offsetReset")}
          </button>
          <span>+{OFFSET_RANGE}</span>
        </div>

        {/* 按平台的偏移：三家播放器上报 position 的基线不同，一个全局值只能迁就一家 */}
        <div className="text-[11px] opacity-55 leading-relaxed pt-1">
          {t("settings.music.platformOffsetsHint")}
        </div>
        {PLATFORM_OFFSET_ROWS.map((row) => (
          <div key={row.key} className="flex items-center justify-between gap-3">
            <div className="text-[12px] min-w-0">{t(row.labelKey)}</div>
            <div className="flex shrink-0 items-center gap-1.5">
              <input
                type="number"
                inputMode="numeric"
                value={platformDrafts[row.key] ?? ""}
                onChange={(e) =>
                  setPlatformDrafts((prev) => ({ ...prev, [row.key]: e.target.value }))
                }
                onBlur={(e) => commitPlatformOffset(row.key, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                }}
                className="text-[12px] px-2 py-1.5 rounded-md outline-none tabular-nums"
                style={{ ...FIELD_STYLE, width: 84, textAlign: "right" }}
                aria-label={t(row.labelKey)}
              />
              <span className="text-[11px] opacity-50">ms</span>
            </div>
          </div>
        ))}
      </Section>

      {/* ③ 播放器白名单 */}
      <Section card label={t("settings.music.whitelist")}>
        <div className="flex items-center justify-end">
          <span className="text-[11px] opacity-50">{t("common.countItems", { count: list.length })}</span>
        </div>
        <div className="text-[11px] opacity-55 leading-relaxed">
          {t("settings.music.whitelistHint")}
        </div>

        {list.length === 0 ? (
          <div className="text-[11px] opacity-45">{t("settings.music.whitelistEmpty")}</div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {list.map((name) => (
              <span
                key={name}
                className="flex items-center gap-1 text-[11px] leading-none"
                style={{
                  padding: "5px 6px 5px 9px",
                  borderRadius: 999,
                  background: "var(--surface-2)",
                  border: "1px solid var(--island-border)",
                }}
              >
                <span>{name}</span>
                <button
                  type="button"
                  aria-label={t("common.removeName", { name })}
                  data-tip={t("common.removeName", { name })}
                  onClick={() => removeEntry(name)}
                  className="flex items-center justify-center cursor-pointer"
                  style={{
                    width: 14,
                    height: 14,
                    borderRadius: 999,
                    border: "none",
                    background: "var(--surface-3)",
                    color: "var(--island-text)",
                    fontSize: 10,
                    lineHeight: 1,
                  }}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
      </Section>

      {/* ④ 添加播放器 */}
      <Section card label={t("settings.music.addTitle")}>
        <div className="text-[11px] opacity-55 leading-relaxed">
          {t("settings.music.addHint")}
        </div>
        <div className="flex gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={t("settings.music.inputPlaceholder")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && addEntry(input)) setInput("");
            }}
            className="flex-1 text-[12px] px-3 py-1.5 rounded-md outline-none min-w-0"
            style={FIELD_STYLE}
          />
          <button
            type="button"
            onClick={() => {
              if (addEntry(input)) setInput("");
            }}
            style={btnStyle}
          >
            {t("common.add")}
          </button>
        </div>
        {hint && (
          <div
            className="text-[11px]"
            style={{ color: hint.tone === "ok" ? "var(--state-info)" : "var(--island-text-muted)" }}
          >
            {hint.text}
          </div>
        )}
      </Section>

      {/* ⑤ 获取播放进程 */}
      <Section card label={t("settings.music.detectTitle")}>
        <div className="text-[11px] opacity-55 leading-relaxed">
          {t("settings.music.detectHint")}
        </div>
        <button
          type="button"
          onClick={() => void handleDetect()}
          disabled={detecting}
          style={{ ...btnStyle, opacity: detecting ? 0.55 : 1 }}
        >
          {detecting ? t("common.reading") : t("settings.music.detect")}
        </button>
      </Section>

        </>
      )}

      {section === "interfaces" && (
        <>
      {/* ④ 本地歌词接口（默认 Folia 32109） */}
      <Section card label={t("settings.music.localLyric")}>
        <div className="flex items-center justify-end">
          <div
            className={`switch shrink-0${settings.localLyricEnabled ? " active" : ""}`}
            onClick={() => updateSettings({ localLyricEnabled: !settings.localLyricEnabled })}
          />
        </div>
        <div className="text-[11px] opacity-55 leading-relaxed">
          {t("settings.music.localLyricHint")}
        </div>

        <div className="space-y-1">
          <div className="text-[11px] opacity-80">{t("settings.music.endpoint")}</div>
          <input
            type="text"
            value={settings.localLyricEndpoint}
            onChange={(e) => updateSettings({ localLyricEndpoint: e.target.value })}
            placeholder="http://127.0.0.1:32109/v1/lyric"
            className="w-full text-[12px] px-3 py-1.5 rounded-md outline-none"
            style={FIELD_STYLE}
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <span className="text-[11px] opacity-80">{t("settings.music.timeout")}</span>
          <input
            type="number"
            min={300}
            max={5000}
            step={100}
            value={timeoutDraft}
            onChange={(e) => setTimeoutDraft(e.target.value)}
            onBlur={commitTimeout}
            className="text-[12px] px-2 py-1 rounded-md outline-none"
            style={{ ...FIELD_STYLE, width: 88 }}
          />
        </div>

        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] opacity-80">{t("settings.music.trustLocal")}</div>
            <div className="text-[10px] opacity-45 leading-relaxed mt-0.5">
              {t("settings.music.trustLocalHint")}
            </div>
          </div>
          <div
            className={`switch shrink-0${settings.localLyricTrust ? " active" : ""}`}
            onClick={() => updateSettings({ localLyricTrust: !settings.localLyricTrust })}
          />
        </div>

        <button
          type="button"
          onClick={() => void handleProbe()}
          disabled={probing}
          style={{ ...btnStyle, opacity: probing ? 0.55 : 1 }}
        >
          {probing ? t("common.reading") : t("settings.music.probe")}
        </button>
        {probeHint && (
          <div
            className="text-[11px] leading-relaxed"
            style={{
              color: probeHint.tone === "ok" ? "var(--state-info)" : "var(--island-text-muted)",
            }}
          >
            {probeHint.text}
          </div>
        )}

        {/* 最近一次取数结论 —— 这条链路失败是静默的，这里是唯一的排查窗口 */}
        <div
          className="text-[11px] leading-relaxed pt-2 space-y-0.5"
          style={{ borderTop: "1px solid var(--island-border)" }}
        >
          {localStatus ? (
            <>
              <div className="opacity-80">{t("settings.music.recent", { outcome: describeOutcome(localStatus.outcome) })}</div>
              <div className="opacity-55">
                {t("settings.music.wantPlaying", { track: localStatus.want })}
                {fmtDur(localStatus.wantDurationMs)}
              </div>
              <div className="opacity-55">
                {t("settings.music.gotPlaying", { track: localStatus.got ?? t("settings.music.gotNone") })}
                {fmtDur(localStatus.gotSpanMs)}
              </div>
              {localStatus.outcome === "mismatch" && (
                <div className="opacity-45">
                  {t("settings.music.mismatchHint")}
                </div>
              )}
              {localStatus.detail && <div className="opacity-45">{t("settings.music.detail", { detail: localStatus.detail })}</div>}
            </>
          ) : (
            <div className="opacity-45">{t("settings.music.notFetched")}</div>
          )}
        </div>
      </Section>

      {/* ⑤ Now Playing（9863）—— 歌词 + 播放进度 */}
      <Section card label={t("settings.music.nowPlaying")}>
        <div className="flex items-center justify-end">
          <div
            className={`switch shrink-0${settings.nowPlayingEnabled ? " active" : ""}`}
            onClick={() => updateSettings({ nowPlayingEnabled: !settings.nowPlayingEnabled })}
          />
        </div>
        <div className="text-[11px] opacity-55 leading-relaxed">
          {t("settings.music.nowPlayingHint")}
        </div>
        <div
          className="text-[10px] opacity-45 leading-relaxed"
          style={{ borderLeft: "2px solid var(--island-border)", paddingLeft: 8 }}
        >
          {t("settings.music.nowPlayingNote")}
        </div>

        <div className="space-y-1">
          <div className="text-[11px] opacity-80">{t("settings.music.endpoint")}</div>
          <input
            type="text"
            value={settings.nowPlayingBase}
            onChange={(e) => updateSettings({ nowPlayingBase: e.target.value })}
            placeholder="http://127.0.0.1:9863"
            className="w-full text-[12px] px-3 py-1.5 rounded-md outline-none"
            style={FIELD_STYLE}
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <span className="text-[11px] opacity-80">{t("settings.music.timeout")}</span>
          <input
            type="number"
            min={300}
            max={5000}
            step={100}
            value={npTimeoutDraft}
            onChange={(e) => setNpTimeoutDraft(e.target.value)}
            onBlur={commitNpTimeout}
            className="text-[12px] px-2 py-1 rounded-md outline-none"
            style={{ ...FIELD_STYLE, width: 88 }}
          />
        </div>

        {/* 最近一次取数结论 —— 同样是静默降级链路，这里是唯一的排查窗口 */}
        <div
          className="text-[11px] leading-relaxed pt-2 space-y-0.5"
          style={{ borderTop: "1px solid var(--island-border)" }}
        >
          {npStatus ? (
            <>
              <div className="opacity-80">
                {t("settings.music.recent", { outcome: describeNowPlayingOutcome(npStatus.outcome) })}
              </div>
              {npStatus.want && (
                <div className="opacity-55">
                  {t("settings.music.wantPlaying", { track: npStatus.want })}
                  {fmtDur(npStatus.wantDurationMs)}
                </div>
              )}
              <div className="opacity-55">
                {t("settings.music.gotPlaying", { track: npStatus.got ?? t("settings.music.gotNone") })}
                {fmtDur(npStatus.gotSpanMs)}
              </div>
              {typeof npStatus.positionMs === "number" && (
                <div className="opacity-55">{t("settings.music.stageProgress", { position: fmtDur(npStatus.positionMs).trim() })}</div>
              )}
              {npStatus.outcome === "mismatch" && (
                <div className="opacity-45">
                  {t("settings.music.npMismatch")}
                </div>
              )}
              {npStatus.outcome === "noSong" && (
                <div className="opacity-45">
                  {t("settings.music.npNoSong")}
                </div>
              )}
              {npStatus.detail && <div className="opacity-45">{t("settings.music.detail", { detail: npStatus.detail })}</div>}
            </>
          ) : (
            <div className="opacity-45">
              {t("settings.music.npNotFetched")}
            </div>
          )}
        </div>
      </Section>

      {/* ⑥ Stage API（Folia 32107）—— 带控制能力的本地源 */}
      <Section card label={t("settings.music.stage")}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] opacity-55 leading-relaxed">
              {t("settings.music.stageHint")}
            </div>
          </div>
          <div
            className={`switch shrink-0${settings.stageApiEnabled ? " active" : ""}`}
            onClick={() => updateSettings({ stageApiEnabled: !settings.stageApiEnabled })}
          />
        </div>

        <div className="space-y-1">
          <div className="text-[11px] opacity-80">{t("settings.music.endpoint")}</div>
          <input
            type="text"
            value={settings.stageApiEndpoint}
            onChange={(e) => updateSettings({ stageApiEndpoint: e.target.value })}
            placeholder="http://127.0.0.1:32107"
            className="w-full text-[12px] px-3 py-1.5 rounded-md outline-none"
            style={FIELD_STYLE}
          />
        </div>

        <div className="space-y-1">
          <div className="text-[11px] opacity-80">{t("settings.music.token")}</div>
          <input
            type="password"
            value={settings.stageApiToken}
            onChange={(e) => updateSettings({ stageApiToken: e.target.value })}
            placeholder={t("settings.music.tokenPlaceholder")}
            className="w-full text-[12px] px-3 py-1.5 rounded-md outline-none"
            style={FIELD_STYLE}
          />
        </div>

        {/* 最近一次结论 —— 进度不对时唯一的排查窗口 */}
        <div
          className="text-[11px] leading-relaxed pt-2 space-y-0.5"
          style={{ borderTop: "1px solid var(--island-border)" }}
        >
          {stageStatus ? (
            <>
              <div className="opacity-80">{t("settings.music.stageRecent", { outcome: describeStageOutcome(stageStatus.outcome) })}</div>
              <div className="opacity-55">
                {t("settings.music.stagePlaying", { track: stageStatus.got ?? t("settings.music.gotNone") })}
                {fmtDur(stageStatus.gotDurationMs)}
              </div>
              {stageStatus.positionMs !== undefined && (
                <div className="opacity-55">
                  {t("settings.music.stageProgress", { position: fmtDur(stageStatus.positionMs) || " 0:00" })}
                  {stageStatus.playerState ? `　${stageStatus.playerState}` : ""}
                </div>
              )}
              {stageStatus.outcome === "mismatch" && (
                <div className="opacity-45">
                  {t("settings.music.stageMismatch")}
                </div>
              )}
              {stageStatus.detail && <div className="opacity-45">{t("settings.music.detail", { detail: stageStatus.detail })}</div>}
              {/* 控制走的是哪条路 —— 按了没反应时唯一能分清原因的地方 */}
              {controlStatus && (
                <div className="opacity-45">{describeControlStatus(controlStatus)}</div>
              )}
            </>
          ) : (
            <div className="opacity-45">{t("settings.music.stageNotFetched")}</div>
          )}
        </div>
      </Section>
        </>
      )}
    </div>
  );
}

import { useEffect, useState } from "react";
import { useSettings } from "../../stores/settings";
import { useI18n } from "../../languages";
import type { IslandStyle, HorizontalPosition } from "../../types";
import { THEME_PRESETS } from "../../types";
import { listMonitors, type MonitorInfo } from "../../services/monitors";
import Section from "./Section";
import Toggle from "./Toggle";

/**
 * 岛的位置 —— 从「外观」里单拎出来独立成一个侧边栏页。
 *
 * 这里放的都是"岛摆在桌面哪儿"的设定：形态（悬浮胶囊 / 贴边挂角）、水平基准位置，
 * 以及在基准之上的左右/上下微调；多显示器与 DPI 感知也归这里（它们决定屏幕映射）。
 *
 * ⚠️ 两个微调滑块**拖动期间只改本地草稿，松开才写进设置**：
 *    偏移一变就会触发岛的窗口位移动画（280ms 缓动 + 每帧一次 setPosition）。
 *    拖动时每秒变十几次 → 窗口在追一个持续移动的目标，每次都被重新计时/重定向，
 *    屏幕上就是用户反馈的"抽搐"。改成松手才提交后，拖动纯粹是本地反馈，
 *    窗口只动一次。顺带把落盘次数从"一次拖动几十次"降到一次。
 */

const STYLES: { key: IslandStyle; labelKey: string; hintKey: string }[] = [
  { key: "floating", labelKey: "settings.position.styleFloating", hintKey: "settings.position.styleFloatingHint" },
  { key: "docked", labelKey: "settings.position.styleDocked", hintKey: "settings.position.styleDockedHint" },
];

const POSITIONS: { key: HorizontalPosition; labelKey: string }[] = [
  { key: "left", labelKey: "settings.position.horizontalLeft" },
  { key: "center", labelKey: "settings.position.horizontalCenter" },
  { key: "right", labelKey: "settings.position.horizontalRight" },
];

export default function PositionSettings() {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();
  const theme = THEME_PRESETS[settings.theme];
  const docked = settings.style === "docked";

  // 拖动中的草稿值（null = 没有未提交的改动，显示 settings 里的真值）
  const [draftX, setDraftX] = useState<number | null>(null);
  const [draftY, setDraftY] = useState<number | null>(null);

  /**
   * 提交草稿。绑在 pointerup / pointercancel / keyup / blur 上：
   *  - pointerup：鼠标/触摸拖动松手（range 输入框会隐式捕获指针，指针移出输入框也能收到）
   *  - keyup：键盘方向键调值
   *  - blur：兜底，万一 pointerup 丢了（比如在窗口外松开）
   */
  const commitOffsets = () => {
    const patch: { offsetX?: number; offsetY?: number } = {};
    if (draftX !== null) patch.offsetX = draftX;
    if (draftY !== null) patch.offsetY = draftY;
    if (patch.offsetX !== undefined || patch.offsetY !== undefined) updateSettings(patch);
    setDraftX(null);
    setDraftY(null);
  };

  const holdProps = {
    onPointerUp: commitOffsets,
    onPointerCancel: commitOffsets,
    onKeyUp: commitOffsets,
    onBlur: commitOffsets,
  };

  const shownX = draftX ?? settings.offsetX;
  const shownY = draftY ?? settings.offsetY;

  // 显示器列表（多显示器多选）。只在「多显示器支持」打开时枚举 —— 失败返回空数组，
  // 页面降级成一行「无法枚举显示器」，不影响其余位置设置。
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [monitorsLoaded, setMonitorsLoaded] = useState(false);

  useEffect(() => {
    if (!settings.multiMonitor) return;
    let alive = true;
    void listMonitors().then((list) => {
      if (!alive) return;
      setMonitors(list);
      setMonitorsLoaded(true);
      // 拔掉的显示器 key 在列表里匹配不到 → 自动剔除（验收要求：回落成空数组/跟随当前）。
      const known = new Set(list.map((m) => m.key));
      const kept = settings.monitorKeys.filter((k) => known.has(k));
      if (kept.length !== settings.monitorKeys.length) {
        updateSettings({ monitorKeys: kept });
      }
      // 主岛指定的显示器被拔掉时同样回落成「跟随当前显示器」。
      if (settings.primaryMonitorKey && !known.has(settings.primaryMonitorKey)) {
        updateSettings({ primaryMonitorKey: "" });
      }
    });
    return () => {
      alive = false;
    };
    // 只在「多显示器支持」开关变化时重新枚举；勾选本身不需要重新枚举。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.multiMonitor]);

  /** 点一行切换选中；顺序即选择顺序（岛摆第一台选中的显示器上）。 */
  const toggleMonitor = (key: string) => {
    const next = settings.monitorKeys.includes(key)
      ? settings.monitorKeys.filter((k) => k !== key)
      : [...settings.monitorKeys, key];
    updateSettings({ monitorKeys: next });
  };

  /** 把位置相关的两项一起复位；顺手清掉未提交的草稿，否则松手时会把旧草稿写回去 */
  const resetOffsets = () => {
    setDraftX(null);
    setDraftY(null);
    updateSettings({ offsetX: 0, offsetY: 0 });
  };

  return (
    <div className="space-y-6">
      <Section label={t("settings.position.islandStyle")}>
        <div className="grid grid-cols-2 gap-2">
          {STYLES.map((s) => (
            <button
              key={s.key}
              onClick={() => updateSettings({ style: s.key })}
              className="px-3 py-2.5 rounded-lg text-[12px] font-medium text-center transition-all"
              style={{
                background: settings.style === s.key ? theme.cardBg : "transparent",
                border: `1px solid ${theme.border}`,
                cursor: "pointer",
                color: theme.text,
              }}
            >
              <div>{t(s.labelKey)}</div>
              <div className="text-[10px] mt-0.5" style={{ opacity: 0.5 }}>
                {t(s.hintKey)}
              </div>
            </button>
          ))}
        </div>
      </Section>

      <Section label={t("settings.position.horizontal")}>
        <div className="flex gap-1">
          {POSITIONS.map((p) => (
            <button
              key={p.key}
              onClick={() => updateSettings({ horizontalPosition: p.key })}
              className="flex-1 py-1.5 px-3 rounded-md text-[11px] transition-all"
              style={{
                background:
                  settings.horizontalPosition === p.key ? theme.cardBg : "transparent",
                cursor: "pointer",
                border: `1px solid ${theme.border}`,
                color: theme.text,
              }}
            >
              {t(p.labelKey)}
            </button>
          ))}
        </div>
      </Section>

      <Section label={t("settings.position.sectionOffset")}>
        {/* 水平微调 */}
        <div>
          <div className="flex justify-between text-[11px] mb-1.5">
            <span className="opacity-60">{t("settings.position.offsetX")}</span>
            <span className="tabular-nums">
              {shownX > 0 ? `+${shownX}` : shownX}px
            </span>
          </div>
          <input
            type="range"
            min={-200}
            max={200}
            step={1}
            value={shownX}
            onChange={(e) => setDraftX(Number(e.target.value))}
            {...holdProps}
          />
          <div className="flex justify-between text-[10px] mt-0.5 opacity-40">
            <span>{t("settings.position.offsetXMin")}</span>
            <span>{t("settings.position.offsetXMax")}</span>
          </div>
        </div>

        {/* 垂直微调 */}
        <div>
          <div className="flex justify-between text-[11px] mb-1.5">
            <span className="opacity-60">{t("settings.position.offsetY")}</span>
            <span className="tabular-nums">{shownY}px</span>
          </div>
          <input
            type="range"
            min={0}
            max={200}
            step={1}
            value={shownY}
            disabled={docked}
            onChange={(e) => setDraftY(Number(e.target.value))}
            {...holdProps}
            style={docked ? { opacity: 0.35 } : undefined}
          />
          {docked ? (
            <div className="text-[10px] mt-1" style={{ opacity: 0.55 }}>
              {t("settings.position.dockedHint")}
            </div>
          ) : (
            <div className="flex justify-between text-[10px] mt-0.5 opacity-40">
              <span>{t("settings.position.offsetYMin")}</span>
              <span>{t("settings.position.offsetYMax")}</span>
            </div>
          )}
        </div>

        <div>
          <button
            onClick={resetOffsets}
            className="px-3 py-1.5 rounded-md text-[11px]"
            style={{
              background: "var(--surface-1)",
              border: `1px solid ${theme.border}`,
              color: theme.text,
              cursor: "pointer",
            }}
          >
            {t("settings.position.reset")}
          </button>
        </div>
      </Section>

      {/* 多显示器与 DPI 感知：原「显示器」页并入本页，不单独起分区块（因此不生成 tab） */}
      <Section>
        <Toggle
          dense
          label={t("settings.monitor.multi")}
          value={settings.multiMonitor}
          onChange={(v) => updateSettings({ multiMonitor: v })}
        />
        {/* 多显示器多选：打开「多显示器支持」后列出所有显示器，勾选岛显示在哪台（可多选）。
            勾了几台就在几台上各摆一块岛；不勾 = 跟随窗口当前所在的显示器。 */}
        {settings.multiMonitor && (
          <div className="space-y-1.5 pt-1">
            <div className="text-[11px] opacity-60">{t("settings.position.monitors")}</div>
            {monitors.length === 0 && monitorsLoaded ? (
              <div className="text-[11px] opacity-45">{t("settings.position.monitorsEmpty")}</div>
            ) : (
              monitors.map((m) => {
                const selected = settings.monitorKeys.includes(m.key);
                const logicalW = Math.round(m.width / (m.scaleFactor || 1));
                const logicalH = Math.round(m.height / (m.scaleFactor || 1));
                // 优先显示 EDID 友好名称（与 Windows 设置 → 显示 一致）；内置屏没有型号名，
                // Windows 设置里叫「内部显示器」，这里补同样的名字，设备名作副标题。
                const title =
                  m.friendlyName ||
                  (m.internal ? t("settings.position.monitorsInternal") : m.name);
                return (
                  <button
                    key={m.key}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => toggleMonitor(m.key)}
                    title={m.key}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-left text-[11px] transition-all"
                    style={{
                      background: selected ? theme.cardBg : "transparent",
                      border: `1px solid ${theme.border}`,
                      borderLeft: `2px solid ${selected ? theme.text : "transparent"}`,
                      color: theme.text,
                      cursor: "pointer",
                    }}
                  >
                    <span className="min-w-0 flex-1 leading-tight">
                      <span className="block truncate">{title}</span>
                      {m.friendlyName && (
                        <span className="block truncate text-[10px] opacity-40">{m.name}</span>
                      )}
                      {!m.friendlyName && m.internal && (
                        <span className="block truncate text-[10px] opacity-40">{m.name}</span>
                      )}
                    </span>
                    <span className="tabular-nums opacity-50 shrink-0">
                      {logicalW}×{logicalH}
                    </span>
                    {m.primary && (
                      <span className="opacity-45 shrink-0">{t("settings.position.monitorsPrimary")}</span>
                    )}
                  </button>
                );
              })
            )}
            <div className="text-[10px] opacity-45 leading-relaxed">{t("settings.position.monitorsHint")}</div>

            {/* 主岛所在显示器：决定哪块岛是 main（快捷键/系统通知/提示音都归它）。
                不选 = 跟随当前显示器（旧行为）。 */}
            <div className="pt-2">
              <div className="text-[11px] opacity-60 mb-1.5">
                {t("settings.position.primaryMonitor")}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { key: "", title: t("settings.position.primaryMonitorFollow") },
                  ...monitors.map((m) => ({
                    key: m.key,
                    title:
                      m.friendlyName ||
                      (m.internal ? t("settings.position.monitorsInternal") : m.name),
                  })),
                ].map((opt) => {
                  const active = settings.primaryMonitorKey === opt.key;
                  return (
                    <button
                      key={opt.key || "follow"}
                      type="button"
                      aria-pressed={active}
                      onClick={() => updateSettings({ primaryMonitorKey: opt.key })}
                      className="px-2.5 py-1 rounded-md text-[11px] transition-all"
                      style={{
                        background: active ? theme.cardBg : "transparent",
                        border: `1px solid ${theme.border}`,
                        borderLeft: `2px solid ${active ? theme.text : "transparent"}`,
                        color: theme.text,
                        cursor: "pointer",
                      }}
                    >
                      {opt.title}
                    </button>
                  );
                })}
              </div>
              <div className="text-[10px] opacity-45 leading-relaxed mt-1">
                {t("settings.position.primaryMonitorHint")}
              </div>
            </div>
          </div>
        )}
        <Toggle
          dense
          label={t("settings.monitor.dpi")}
          value={settings.dpiAware}
          onChange={(v) => updateSettings({ dpiAware: v })}
        />
      </Section>
    </div>
  );
}

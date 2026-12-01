import { useSettings } from "../../stores/settings";
import { useI18n } from "../../i18n";
import { ANIMATION_DURATION, type AnimationSpeed, type FullscreenHideAnim } from "../../types";
import Toggle from "./Toggle";

const SPEEDS: { key: AnimationSpeed; labelKey: string }[] = [
  { key: "slow", labelKey: "settings.interaction.speedSlow" },
  { key: "normal", labelKey: "settings.interaction.speedNormal" },
  { key: "fast", labelKey: "settings.interaction.speedFast" },
];

const FULLSCREEN_ANIMS: { key: FullscreenHideAnim; labelKey: string }[] = [
  { key: "fade", labelKey: "settings.advanced.hideAnim.fade" },
  { key: "slide", labelKey: "settings.advanced.hideAnim.slide" },
  { key: "both", labelKey: "settings.advanced.hideAnim.both" },
];

const segmentStyle = (active: boolean) => ({
  background: active ? "var(--surface-3)" : "var(--surface-1)",
  cursor: "pointer",
  border: "none",
  color: "var(--island-text)",
} as const);

export default function InteractionSettings() {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();

  return (
    <div className="space-y-5">
      <h3 className="text-[13px] font-semibold opacity-90">{t("settings.interaction.title")}</h3>

      <div>
        <div className="flex justify-between text-[11px] mb-1.5">
          <span className="opacity-60">{t("settings.interaction.hoverDelay")}</span>
          <span className="tabular-nums">{settings.hoverDelay}ms</span>
        </div>
        <input
          type="range"
          min={0}
          max={500}
          step={50}
          value={settings.hoverDelay}
          onChange={(e) => updateSettings({ hoverDelay: Number(e.target.value) })}
        />
      </div>

      <div>
        <div className="flex justify-between text-[11px] mb-1.5">
          <span className="opacity-60">{t("settings.interaction.collapseDelay")}</span>
          <span className="tabular-nums">{settings.collapseDelay}ms</span>
        </div>
        <input
          type="range"
          min={500}
          max={5000}
          step={100}
          value={settings.collapseDelay}
          onChange={(e) => updateSettings({ collapseDelay: Number(e.target.value) })}
        />
      </div>

      <div>
        <div className="flex justify-between text-[11px] mb-2">
          <span className="opacity-60">{t("settings.interaction.animationSpeed")}</span>
          {/* 三挡的基准时长直接来自 ANIMATION_DURATION，和动效实际取时长是同一个源 */}
          <span className="tabular-nums">
            {ANIMATION_DURATION[settings.animationSpeed]}ms
          </span>
        </div>
        <div className="flex gap-1">
          {SPEEDS.map((s) => (
            <button
              key={s.key}
              onClick={() => updateSettings({ animationSpeed: s.key })}
              className="flex-1 py-1.5 rounded-md text-[11px]"
              style={segmentStyle(settings.animationSpeed === s.key)}
            >
              {t(s.labelKey)}
            </button>
          ))}
        </div>
      </div>

      {/* 全屏时隐藏：从「高级」页搬来 */}
      <div className="flex items-start justify-between gap-3 pt-1">
        <div className="min-w-0">
          <div className="text-[12px]">{t("settings.advanced.hideOnFullscreen")}</div>
        </div>
        <div
          className={`switch shrink-0${settings.hideOnFullscreen ? " active" : ""}`}
          onClick={() => updateSettings({ hideOnFullscreen: !settings.hideOnFullscreen })}
        />
      </div>
      {settings.hideOnFullscreen && (
        <div>
          <div className="text-[11px] opacity-60 mb-1.5">{t("settings.advanced.hideAnim")}</div>
          <div className="flex items-center gap-1">
            {FULLSCREEN_ANIMS.map((a) => (
              <button
                key={a.key}
                onClick={() => updateSettings({ fullscreenHideAnim: a.key })}
                className="flex-1 py-1.5 rounded-md text-[11px]"
                style={segmentStyle(settings.fullscreenHideAnim === a.key)}
              >
                {t(a.labelKey)}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 显示器：原「显示器」页并入本页 */}
      <div className="space-y-2 pt-2" style={{ borderTop: "1px solid var(--border, rgba(0,0,0,0.08))" }}>
        <h3 className="text-[13px] font-semibold opacity-90">{t("settings.monitor.title")}</h3>
        <Toggle
          dense
          label={t("settings.monitor.multi")}
          value={settings.multiMonitor}
          onChange={(v) => updateSettings({ multiMonitor: v })}
        />
        <Toggle
          dense
          label={t("settings.monitor.dpi")}
          value={settings.dpiAware}
          onChange={(v) => updateSettings({ dpiAware: v })}
        />
      </div>
    </div>
  );
}

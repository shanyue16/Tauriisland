import { useSettings } from "../../stores/settings";
import { useI18n } from "../../languages";
import {
  ANIMATION_DURATION,
  type AnimationSpeed,
  type FullscreenHideAnim,
  type MinimalHidden,
} from "../../types";
import Section from "./Section";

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

const MINIMAL_HIDDEN_MODES: { key: MinimalHidden; labelKey: string }[] = [
  { key: "off", labelKey: "settings.interaction.minimalHiddenOff" },
  { key: "full", labelKey: "settings.interaction.minimalHiddenFull" },
  { key: "strip", labelKey: "settings.interaction.minimalHiddenStrip" },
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
    <div className="space-y-6">
      <Section label={t("settings.interaction.sectionHover")}>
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
      </Section>

      <Section label={t("settings.interaction.sectionAnimation")}>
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
      </Section>

      {/* 最小态隐藏：完全隐藏/条状隐藏都由 Rust 侧轮询屏幕顶边唤起（见 island_reveal.rs） */}
      <Section label={t("settings.interaction.sectionMinimalHidden")}>
        <div>
          <div className="text-[11px] opacity-60 mb-1.5">
            {t("settings.interaction.minimalHiddenMode")}
          </div>
          <div className="flex gap-1">
            {MINIMAL_HIDDEN_MODES.map((m) => (
              <button
                key={m.key}
                onClick={() => updateSettings({ minimalHidden: m.key })}
                className="flex-1 py-1.5 rounded-md text-[11px]"
                style={segmentStyle(settings.minimalHidden === m.key)}
              >
                {t(m.labelKey)}
              </button>
            ))}
          </div>
        </div>
        {/* 条状隐藏才需要长度；切回其它档位时不占位置 */}
        {settings.minimalHidden === "strip" && (
          <div>
            <div className="flex justify-between text-[11px] mb-1.5">
              <span className="opacity-60">{t("settings.interaction.minimalHiddenBarWidth")}</span>
              <span className="tabular-nums">{settings.minimalHiddenBarWidth}px</span>
            </div>
            <input
              type="range"
              min={80}
              max={600}
              step={10}
              value={settings.minimalHiddenBarWidth}
              onChange={(e) =>
                updateSettings({ minimalHiddenBarWidth: Number(e.target.value) })
              }
            />
          </div>
        )}
        <div className="text-[11px] opacity-60 leading-relaxed">
          {t("settings.interaction.minimalHiddenHint")}
        </div>
      </Section>

      {/* 全屏时隐藏：从「高级」页搬来 */}
      <Section label={t("settings.interaction.sectionFullscreen")}>
        <div className="flex items-center justify-between gap-3">
          <div className="text-[12px]">{t("settings.advanced.hideOnFullscreen")}</div>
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
      </Section>
    </div>
  );
}

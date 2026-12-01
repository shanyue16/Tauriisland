import { useSettings } from "../../stores/settings";
import { useI18n } from "../../languages";
import Toggle from "./Toggle";

export default function AdvancedSettings() {
  const { settings, updateSettings, resetSettings } = useSettings();
  const { t } = useI18n();

  return (
    <div className="space-y-5">
      {/* 页名由设置窗口的固定标题栏给出 */}

      <Toggle
        label={t("settings.advanced.autoStart")}
        value={settings.autoStart}
        onChange={(v) => updateSettings({ autoStart: v })}
      />

      <button
        onClick={resetSettings}
        className="w-full py-2 rounded-lg text-[11px] transition-all"
        style={{
          background: "rgba(239, 68, 68, 0.15)",
          color: "#fca5a5",
          border: "1px solid rgba(239, 68, 68, 0.3)",
          cursor: "pointer",
        }}
      >
        {t("settings.advanced.reset")}
      </button>
    </div>
  );
}

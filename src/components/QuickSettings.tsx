import { invoke } from "@tauri-apps/api/core";
import { useSettings } from "../stores/settings";
import { useI18n } from "../languages";
import { THEME_PRESETS, type ThemeType } from "../types";
import { recordError } from "../services/appLog";

/**
 * 最大态（岛内设置页）的「快捷设置」。
 *
 * 用户口径：**岛里只保留少量设置，更多设置跳转到窗口**。
 * 之所以这么切：岛体最大也就 530×280，十个分区塞进来每个都得让步，
 * 结果滑块步长被压缩、说明文字被砍、黑名单只能显示两行 —— 越"全"越难用。
 *
 * 留在这里的都是「边看岛边调、调完立刻想看到效果」的项：
 * 主题、背景透明度、圆角。其它（位置/交互/快捷键/内容源/歌曲/通知/高级/显示器/关于）
 * 全部搬到独立窗口（`open_settings_window`）。
 */
const THEMES: { key: ThemeType; labelKey: string }[] = [
  { key: "dark", labelKey: "settings.appearance.themeDark" },
  { key: "light", labelKey: "settings.appearance.themeLight" },
];

export default function QuickSettings() {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();
  const theme = THEME_PRESETS[settings.theme];

  return (
    <div className="w-full h-full flex flex-col gap-3 px-[42px] pt-[24px] pb-[26px]">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium opacity-85">{t("settings.quick.title")}</span>
        <span className="text-[10px] opacity-40">{t("settings.quick.hint")}</span>
      </div>

      {/* 主题：只有两个值，按钮比下拉快 */}
      <div className="grid grid-cols-2 gap-2">
        {THEMES.map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => updateSettings({ theme: item.key })}
            className="text-[11px] font-medium"
            style={{
              padding: "7px 10px",
              borderRadius: 8,
              border: `1px solid ${theme.border}`,
              background: settings.theme === item.key ? theme.cardBg : "transparent",
              color: theme.text,
              cursor: "pointer",
            }}
          >
            {t(item.labelKey)}
          </button>
        ))}
      </div>

      {/* 背景透明度 */}
      <div>
        <div className="flex justify-between text-[11px] mb-1">
          <span className="opacity-60">{t("settings.appearance.opacity")}</span>
          <span className="tabular-nums">{settings.opacity}%</span>
        </div>
        <input
          type="range"
          min={0}
          max={100}
          value={settings.opacity}
          onChange={(e) => updateSettings({ opacity: Number(e.target.value) })}
        />
      </div>

      {/* 圆角 */}
      <div>
        <div className="flex justify-between text-[11px] mb-1">
          <span className="opacity-60">{t("settings.appearance.borderRadius")}</span>
          <span className="tabular-nums">{settings.borderRadius}px</span>
        </div>
        <input
          type="range"
          min={0}
          max={30}
          value={settings.borderRadius}
          onChange={(e) => updateSettings({ borderRadius: Number(e.target.value) })}
        />
      </div>

      {/* 更多设置：独立窗口 */}
      <button
        type="button"
        onClick={() => {
          // 显式给 tab（null = 落在默认页）：Rust 侧签名是
          // `open_settings_window(app, tab: Option<String>)`，少传参数在部分
          // Tauri 版本上会直接拒绝调用。
          void invoke("open_settings_window", { tab: null }).catch((e) => {
            recordError("settings:open_settings_window", e);
          });
        }}
        className="mt-auto text-[11px] font-medium"
        style={{
          padding: "8px 12px",
          borderRadius: 8,
          border: `1px solid ${theme.border}`,
          background: theme.cardBg,
          color: theme.text,
          cursor: "pointer",
        }}
      >
        {t("settings.quick.more")}
      </button>
    </div>
  );
}

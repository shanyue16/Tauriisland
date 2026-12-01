import { useState, type ComponentType, type SVGProps } from "react";
import AppearanceSettings from "./settings/AppearanceSettings";
import PositionSettings from "./settings/PositionSettings";
import InteractionSettings from "./settings/InteractionSettings";
import ContentSourceSettings from "./settings/ContentSourceSettings";
import WhitelistSettings from "./settings/WhitelistSettings";
import AdvancedSettings from "./settings/AdvancedSettings";
import NotificationSettings from "./settings/NotificationSettings";
import ShortcutsSettings from "./settings/ShortcutsSettings";
import ExternalLinksSettings from "./settings/ExternalLinksSettings";
import ExperimentalSettings from "./settings/ExperimentalSettings";
import About from "./settings/About";
import DeveloperSettings from "./settings/DeveloperSettings";
import SettingsSectionNav from "./SettingsSectionNav";
import {
  PaletteIcon,
  MoveIcon,
  MouseIcon,
  KeyboardIcon,
  ClipboardListIcon,
  NoteIcon,
  SparklesIcon,
  WrenchIcon,
  BellIcon,
  LinkIcon,
  InfoIcon,
  TerminalIcon,
} from "./Icons";
import { useSettings } from "../stores/settings";
import { useI18n } from "../languages";
import { THEME_PRESETS } from "../types";

type TabKey =
  | "appearance"
  | "position"
  | "interaction"
  | "shortcuts"
  | "content"
  | "whitelist"
  | "notification"
  | "advanced"
  | "external"
  | "experimental"
  | "developer"
  | "about";

type IconType = ComponentType<SVGProps<SVGSVGElement> & { size?: number }>;

const TABS: { key: TabKey; labelKey: string; Icon: IconType }[] = [
  { key: "appearance", labelKey: "settings.tabs.appearance", Icon: PaletteIcon },
  { key: "position", labelKey: "settings.tabs.position", Icon: MoveIcon },
  { key: "interaction", labelKey: "settings.tabs.interaction", Icon: MouseIcon },
  { key: "shortcuts", labelKey: "settings.tabs.shortcuts", Icon: KeyboardIcon },
  { key: "content", labelKey: "settings.tabs.content", Icon: ClipboardListIcon },
  { key: "whitelist", labelKey: "settings.tabs.music", Icon: NoteIcon },
  { key: "notification", labelKey: "settings.tabs.notification", Icon: BellIcon },
  { key: "advanced", labelKey: "settings.tabs.advanced", Icon: WrenchIcon },
  { key: "external", labelKey: "settings.tabs.external", Icon: LinkIcon },
  { key: "experimental", labelKey: "settings.tabs.experimental", Icon: SparklesIcon },
  { key: "developer", labelKey: "settings.tabs.developer", Icon: TerminalIcon },
  { key: "about", labelKey: "settings.tabs.about", Icon: InfoIcon },
];

export default function SettingsPanel() {
  const [active, setActive] = useState<TabKey>("appearance");
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const { settings } = useSettings();
  const { t, lang } = useI18n();
  const theme = THEME_PRESETS[settings.theme];
  // 侧边栏宽度随语言自适应：中文 112px 足够，英文标签更长（如 Notifications），
  // 放宽到 150px 避免 nowrap 溢出/截断。
  // 注意：这套尺寸是给**独立设置窗口**的（800×640，高度富余），不再是当年为 274px
  // 岛体「10 项 × 25px 刚好塞满」而压缩的版本 —— 岛内最大态早已换成 QuickSettings。
  const sidebarW = lang === "en" ? 150 : 112;

  return (
    <div
      className="w-full h-full flex"
      style={{ color: theme.text, background: "transparent" }}
    >
      {/* 侧边栏：12 个标签全部可见（导航项被折起来是硬伤，不滚动）。
          行高 34px 比旧版（25px）明显更好点，图标与文字也一起放大。 */}
      <div
        className="flex flex-col overflow-hidden shrink-0"
        style={{
          width: sidebarW,
          padding: "14px 10px",
          gap: 2,
          background: theme.sidebarBg,
          borderRight: `1px solid ${theme.border}`,
        }}
      >
        {TABS.map(({ key, labelKey, Icon }) => (
          <button
            key={key}
            onClick={() => setActive(key)}
            className={`sidebar-tab flex flex-row items-center justify-start gap-2.5${
              active === key ? " active" : ""
            }`}
            style={{
              width: "100%",
              height: 34,
              flexShrink: 0,
              fontSize: 12.5,
              lineHeight: 1,
              whiteSpace: "nowrap",
              cursor: "pointer",
              border: "none",
              borderRadius: 8,
              color: theme.text,
              overflow: "hidden",
              textOverflow: "ellipsis",
              paddingLeft: 10,
            }}
          >
            <Icon
              size={16}
              style={{ display: "block", flexShrink: 0, lineHeight: 1 }}
            />
            <span style={{ lineHeight: 1 }}>{t(labelKey)}</span>
          </button>
        ))}
      </div>

      {/* 右侧内容区：固定标题栏（第一行页面名称、第二行横向选项栏，都不随滚轮滚动）
          + 独立滚动的正文区。选项栏按当前页面的分区块自动生成，见 SettingsSectionNav。 */}
      <div className="flex-1 min-w-0 flex flex-col">
        <div
          className="shrink-0"
          style={{ borderBottom: "1px solid var(--border, rgba(0,0,0,0.08))" }}
        >
          <div
            style={{
              padding: "14px 20px 0",
              fontSize: 15,
              fontWeight: 600,
              lineHeight: 1.2,
            }}
          >
            {t(TABS.find((tab) => tab.key === active)?.labelKey ?? "")}
          </div>
          <SettingsSectionNav scroller={body} pageKey={active} />
        </div>
        <div
          ref={setBody}
          className="flex-1 overflow-y-auto settings-body"
          style={{ padding: "16px 20px 20px" }}
        >
          {/* key 换页 + .panel-swap：分区切换时新面板从下方 4px 淡入。
              用 remount（key）而不是常驻八份，是因为八个面板里有两个在挂载时读盘。 */}
          <div key={active} className="panel-swap">
            {active === "appearance" && <AppearanceSettings />}
            {active === "position" && <PositionSettings />}
            {active === "interaction" && <InteractionSettings />}
            {active === "shortcuts" && <ShortcutsSettings />}
            {active === "content" && <ContentSourceSettings />}
            {active === "whitelist" && <WhitelistSettings />}
            {active === "notification" && <NotificationSettings />}
            {active === "advanced" && <AdvancedSettings />}
            {active === "external" && <ExternalLinksSettings />}
            {active === "experimental" && <ExperimentalSettings />}
            {active === "developer" && <DeveloperSettings />}
            {active === "about" && <About />}
          </div>
        </div>
      </div>
    </div>
  );
}

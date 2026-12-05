import { useEffect, useState, type ComponentType, type SVGProps } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import AppearanceSettings from "./settings/AppearanceSettings";
import PositionSettings from "./settings/PositionSettings";
import InteractionSettings from "./settings/InteractionSettings";
import ContentSourceSettings from "./settings/ContentSourceSettings";
import WhitelistSettings from "./settings/WhitelistSettings";
import ClipboardSettings from "./settings/ClipboardSettings";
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
  ClipboardCopyIcon,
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
  | "clipboard"
  | "notification"
  | "advanced"
  | "external"
  | "experimental"
  | "developer"
  | "about";

type IconType = ComponentType<SVGProps<SVGSVGElement> & { size?: number }>;

/**
 * 「进来时想落在哪一页」的一次性缓存。
 *
 * Rust 侧 `take_settings_tab` 取一次就清空；但 React StrictMode 会把 mount effect
 * 跑两遍，第二遍再取就是 null → 窗口会落回「外观」页（用户实测的就是这个）。
 * 所以我们把第一次取到的值缓存住，后续重复挂载继续用。
 */
/**
 * 打开设置窗口时想落在哪个 tab。
 *
 * 第一优先级是 URL 参数（`index.html?tab=clipboard`）：Rust 建窗口时就把 tab 写进去，
 * 页面一加载就能读到，没有 StrictMode 双跑、也没有「窗口先加载、pending 后写入」的竞态。
 * 取不到再退回旧的 `take_settings_tab` / `settings:open-tab` 通道（窗口已开着时走这条）。
 */
function tabFromUrl(): TabKey | null {
  try {
    const raw = new URLSearchParams(window.location.search).get("tab");
    return raw && TABS.some((item) => item.key === raw) ? (raw as TabKey) : null;
  } catch {
    return null;
  }
}

let initialTabCache: TabKey | null = null;

const TABS: { key: TabKey; labelKey: string; Icon: IconType }[] = [
  { key: "appearance", labelKey: "settings.tabs.appearance", Icon: PaletteIcon },
  { key: "position", labelKey: "settings.tabs.position", Icon: MoveIcon },
  { key: "interaction", labelKey: "settings.tabs.interaction", Icon: MouseIcon },
  { key: "shortcuts", labelKey: "settings.tabs.shortcuts", Icon: KeyboardIcon },
  { key: "content", labelKey: "settings.tabs.content", Icon: ClipboardListIcon },
  { key: "whitelist", labelKey: "settings.tabs.music", Icon: NoteIcon },
  { key: "clipboard", labelKey: "settings.tabs.clipboard", Icon: ClipboardCopyIcon },
  { key: "notification", labelKey: "settings.tabs.notification", Icon: BellIcon },
  { key: "advanced", labelKey: "settings.tabs.advanced", Icon: WrenchIcon },
  { key: "external", labelKey: "settings.tabs.external", Icon: LinkIcon },
  { key: "experimental", labelKey: "settings.tabs.experimental", Icon: SparklesIcon },
  { key: "developer", labelKey: "settings.tabs.developer", Icon: TerminalIcon },
  { key: "about", labelKey: "settings.tabs.about", Icon: InfoIcon },
];

export default function SettingsPanel() {
  const [active, setActive] = useState<TabKey>(() => initialTabCache ?? tabFromUrl() ?? "appearance");
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const { settings } = useSettings();
  const { t, lang } = useI18n();
  const theme = THEME_PRESETS[settings.theme];
  // 侧边栏宽度随语言自适应：中文 112px 足够，英文标签更长（如 Notifications），
  // 放宽到 150px 避免 nowrap 溢出/截断。
  // 注意：这套尺寸是给**独立设置窗口**的（800×640，高度富余），不再是当年为 274px
  // 岛体「10 项 × 25px 刚好塞满」而压缩的版本 —— 岛内最大态早已换成 QuickSettings。
  const sidebarW = lang === "en" ? 150 : 112;

  // 从剪贴板页「设置」按钮进来时，Rust 会把目标页暂存起来（或对已开的窗口发事件），
  // 这里落到对应 tab —— 否则用户点「设置」却停在「外观」，还要自己找一遍。
  useEffect(() => {
    let alive = true;
    // URL 参数最可靠（窗口新建时 Rust 写进去的）；没有才问 IPC。
    const fromUrl = tabFromUrl();
    if (fromUrl) {
      initialTabCache = fromUrl;
      setActive(fromUrl);
    } else {
      void invoke<string | null>("take_settings_tab")
        .then((tab) => {
          if (!alive) return;
          if (tab && TABS.some((item) => item.key === tab)) {
            initialTabCache = tab as TabKey;
            setActive(tab as TabKey);
          } else if (initialTabCache) {
            // StrictMode 的第二次挂载：Rust 那边已经被取空，用缓存补上。
            setActive(initialTabCache);
          }
        })
        .catch(() => {});
    }
    // 监听必须**无条件**注册：之前 URL 分支提前 return，导致「窗口已打开时
    // 再从岛里点齿轮」这条 emit 路径没人接，页面就停在上一次的 tab 上。
    let unlisten: (() => void) | null = null;
    void listen<string>("settings:open-tab", (event) => {
      const tab = event.payload;
      if (tab && TABS.some((item) => item.key === tab)) {
        initialTabCache = tab as TabKey;
        setActive(tab as TabKey);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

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
            {active === "clipboard" && <ClipboardSettings />}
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

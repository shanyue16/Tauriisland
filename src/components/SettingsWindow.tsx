import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import SettingsPanel from "./SettingsPanel";
import { THEME_PRESETS } from "../types";
import { useSettings } from "../stores/settings";
import { islandThemeVars } from "../utils/themeVars";
import { useI18n } from "../languages";

/**
 * 独立的设置窗口（label = "settings"，由 Rust 的 `open_settings_window` 创建）。
 *
 * 与岛内的最大态设置面板是**同一套分区组件**（`SettingsPanel`），差别只在容器：
 * 窗口是普通可缩放窗口（800×640），不需要为 530×280 的岛体压缩排版，
 * 因此滑块/说明文字/黑名单列表都能按正常尺寸展开。
 *
 * 窗口形态（用户要求）：**无边框 + 连续曲率圆角 + 自绘标题栏**。
 * Rust 侧用 `decorations(false) + transparent(true) + shadow(false)` 建窗口，
 * 外观全部由这里画：
 * - 圆角走 CSS `corner-shape: squircle`（WebView2 158 原生支持超椭圆/连续曲率圆角）。
 *   不支持的引擎会忽略这一行，退化成普通圆角，不会破相。
 * - 无边框之后系统不再提供边缘缩放和拖动，所以标题栏用 `data-tauri-drag-region`
 *   拖动、四周补 8 个透明拉伸条调 `startResizeDragging`。
 *
 * 两个必须做的移植：
 * 1. **注入主题 CSS 变量**。`settings/*` 组件全在用 `var(--island-text)`、
 *    `var(--surface-1)`、`var(--input-bg)`；岛里这些变量由 `Island` 的行内 style 提供，
 *    窗口里没有岛体，不注入就会回落到 `index.css` 的深色默认值（浅色主题下白字压白底）。
 * 2. **把同一批变量镜像到 `<html>`**。Dropdown / Hint 是 portal 到 `document.body` 的浮层，
 *    不在本组件子树里，拿不到行内变量。
 *
 * 保存语义（用户第三轮口径）：**改动立即在岛里预览，但不落盘**；点「保存」才写文件，
 * 有未保存改动时关闭窗口会弹窗问「保存并关闭 / 放弃修改 / 取消」。
 * 实现靠 store 的 `previewMode`：进窗口开草稿模式，`updateSettings` 只改内存并广播给岛，
 * 离开时由用户决定 save / discard（见 src/stores/settings.ts）。
 */

/** 拉伸条宽度（px）：贴着窗口边缘的一条，命中范围比视觉宽一点更好抓 */
const EDGE = 6;
/** 四角拉伸的边长 */
const CORNER = 14;

type ResizeDir =
  | "North"
  | "South"
  | "East"
  | "West"
  | "NorthEast"
  | "NorthWest"
  | "SouthEast"
  | "SouthWest";

const RESIZE_ZONES: { dir: ResizeDir; style: React.CSSProperties }[] = [
  {
    dir: "North",
    style: { top: 0, left: CORNER, right: CORNER, height: EDGE, cursor: "ns-resize" },
  },
  {
    dir: "South",
    style: { bottom: 0, left: CORNER, right: CORNER, height: EDGE, cursor: "ns-resize" },
  },
  {
    dir: "West",
    style: { left: 0, top: CORNER, bottom: CORNER, width: EDGE, cursor: "ew-resize" },
  },
  {
    dir: "East",
    style: { right: 0, top: CORNER, bottom: CORNER, width: EDGE, cursor: "ew-resize" },
  },
  {
    dir: "NorthWest",
    style: { top: 0, left: 0, width: CORNER, height: CORNER, cursor: "nwse-resize" },
  },
  {
    dir: "NorthEast",
    style: { top: 0, right: 0, width: CORNER, height: CORNER, cursor: "nesw-resize" },
  },
  {
    dir: "SouthWest",
    style: { bottom: 0, left: 0, width: CORNER, height: CORNER, cursor: "nesw-resize" },
  },
  {
    dir: "SouthEast",
    style: { bottom: 0, right: 0, width: CORNER, height: CORNER, cursor: "nwse-resize" },
  },
];

export default function SettingsWindow() {
  const { settings, dirty, setPreviewMode, saveSettings, discardSettings } = useSettings();
  const { t } = useI18n();
  const theme = THEME_PRESETS[settings.theme];
  const dark = settings.theme === "dark";
  const [maximized, setMaximized] = useState(false);
  const [askUnsaved, setAskUnsaved] = useState(false);
  // 真正的"关闭"要绕过下面那个 onCloseRequested 守卫，否则会被自己拦下来
  const forceCloseRef = useRef(false);

  // 进窗口就进草稿模式：改动只应用不落盘；窗口销毁时退出（此时已 save 或 discard）
  useEffect(() => {
    setPreviewMode(true);
    return () => setPreviewMode(false);
  }, [setPreviewMode]);

  useEffect(() => {
    const root = document.documentElement;
    const vars = islandThemeVars(settings.theme);
    for (const [key, value] of Object.entries(vars)) {
      if (typeof value === "string") root.style.setProperty(key, value);
    }
    // 无边框 + 透明窗口：页面本身必须透明，颜色由下面那层"圆角卡片"画，
    // 否则四角会被 body 的底色填成方块。
    root.style.background = "transparent";
    document.body.style.background = "transparent";
    document.body.style.overflow = "hidden";
  }, [settings.theme, dark]);

  // 标题栏按钮要反映真实的窗口状态（用户也可能用 Win+↑ 之类改状态）
  useEffect(() => {
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    void win.isMaximized().then(setMaximized).catch(() => {});
    void win
      .onResized(() => {
        void win.isMaximized().then(setMaximized).catch(() => {});
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => unlisten?.();
  }, []);

  // 未保存就关窗 → 拦下来问用户；确认之后走 destroy()。
  //
  // ⚠️ 注册了 onCloseRequested 之后，点 X / close() **不再自动关窗**（Tauri v2 的行为：
  // 有监听器就把关闭决定权交给前端），所以这里每条分支都必须自己把窗口收掉，
  // 否则表现就是"点 X 毫无反应"（第一版就是这样，实测点三次都没关掉）。
  useEffect(() => {
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    void win
      .onCloseRequested((event) => {
        event.preventDefault();
        if (forceCloseRef.current) {
          void win.destroy().catch(() => {});
          return;
        }
        if (useSettings.getState().dirty) {
          setAskUnsaved(true);
          return;
        }
        void win.destroy().catch(() => {});
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        /* 非 Tauri 环境忽略 */
      });
    return () => unlisten?.();
  }, []);

  // Ctrl/⌘+S 保存：桌面应用的肌肉记忆，成本很低
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        useSettings.getState().saveSettings();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const win = getCurrentWindow();
  const toggleMaximize = () => {
    void win.toggleMaximize().catch((e) => console.error("toggleMaximize failed:", e));
  };

  const closeNow = useCallback(() => {
    // 用 destroy 而不是 close：close 会再发一次 close-requested，还得靠 forceCloseRef 兜，
    // 而用户此刻已经做过选择，直接销毁最干脆。
    forceCloseRef.current = true;
    void win.destroy().catch(() => {});
  }, [win]);

  const saveAndClose = () => {
    saveSettings();
    closeNow();
  };

  const discardAndClose = () => {
    discardSettings();
    closeNow();
  };

  const panelBg = dark ? "#161618" : "#f4f4f6";
  const barBg = dark ? "rgba(255,255,255,0.04)" : "rgba(0,0,0,0.03)";
  // 强调色沿用岛体的 CSS 变量（index.css 的 :root 里有 --island-accent）
  const accent = "var(--island-accent)";

  return (
    <div className="w-screen h-screen" style={{ background: "transparent" }}>
      {/* 有窗体的那一层：圆角 + 连续曲率（corner-shape 不支持时退化成普通圆角） */}
      <div
        className="settings-frame w-full h-full flex flex-col relative"
        style={{
          background: panelBg,
          color: theme.text,
          border: `1px solid ${dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)"}`,
          // 弹窗底色：`--surface-*` 是给岛用的半透明色，用在设置窗口的弹窗上会
          // 透出后面的遮罩，看起来像「弹窗自己也被变暗了」。这里给一个不透明的变量。
          ["--settings-modal-bg" as string]: dark ? "#1e1e22" : "#ffffff",
          overflow: "hidden",
        }}
      >
        {/* 自绘标题栏：整条都能拖，右侧按钮不参与拖动 */}
        <div
          className="flex items-center shrink-0 select-none"
          data-tauri-drag-region
          onDoubleClick={toggleMaximize}
          style={{
            height: 40,
            paddingLeft: 14,
            paddingRight: 6,
            paddingTop: 8,
            paddingBottom: 8,
            gap: 8,
            background: barBg,
            borderBottom: `1px solid ${dark ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.07)"}`,
          }}
        >
          <span
            className="text-[12px] font-semibold tracking-[0.01em]"
            data-tauri-drag-region
            style={{ color: theme.text }}
          >
            {t("settings.window.title")}
          </span>
          <span
            className="text-[10px] opacity-45"
            data-tauri-drag-region
            style={{ color: theme.text }}
          >
            Tauriisland
          </span>

          <div className="ml-auto flex items-center gap-1">
            {/* 放弃：把草稿回滚成上次保存的样子，留在窗口里继续调（用户 m02409-1）。
                没有未保存改动时置灰 —— 和「保存」用同一套 dirty 判据，两个按钮永远同步。 */}
            <button
              type="button"
              onClick={discardSettings}
              disabled={!dirty}
              title={t("settings.window.discard")}
              className="flex items-center"
              style={{
                height: 24,
                padding: "0 10px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.10)"}`,
                background: "transparent",
                color: dirty ? theme.text : theme.textMuted,
                opacity: dirty ? 1 : 0.5,
                cursor: dirty ? "pointer" : "default",
                fontSize: 11,
                fontWeight: 600,
                transition: "color 120ms ease, opacity 120ms ease",
              }}
            >
              {t("settings.window.discardShort")}
            </button>
            {/* 保存：有未保存改动时才高亮，否则只是"已保存"的灰字 */}
            <button
              type="button"
              onClick={saveSettings}
              disabled={!dirty}
              title={t("settings.window.hint")}
              className="flex items-center gap-1.5"
              style={{
                height: 24,
                padding: "0 10px",
                marginRight: 4,
                borderRadius: 6,
                border: "none",
                cursor: dirty ? "pointer" : "default",
                background: dirty ? accent : "transparent",
                color: dirty ? "#ffffff" : theme.textMuted,
                fontSize: 11,
                fontWeight: 600,
                transition: "background 120ms ease, color 120ms ease",
              }}
            >
              <span
                aria-hidden
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: 3,
                  background: dirty ? "#ffffff" : dark ? "rgba(255,255,255,0.25)" : "rgba(0,0,0,0.22)",
                }}
              />
              {dirty ? t("settings.window.save") : t("settings.window.saved")}
            </button>
            <BarButton
              label={t("settings.window.minimize")}
              onClick={() => void win.minimize().catch(() => {})}
              dark={dark}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
                <path d="M2 5h6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </BarButton>
            <BarButton
              label={maximized ? t("settings.window.restore") : t("settings.window.maximize")}
              onClick={toggleMaximize}
              dark={dark}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden>
                {maximized ? (
                  <>
                    <rect x="2.2" y="3.4" width="4.4" height="4.4" rx="0.9" stroke="currentColor" strokeWidth="1.2" />
                    <path d="M3.6 3.4V2.4a.9.9 0 0 1 .9-.9h3.1a.9.9 0 0 1 .9.9v3.1a.9.9 0 0 1-.9.9H6.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                  </>
                ) : (
                  <rect x="2.2" y="2.2" width="5.6" height="5.6" rx="1" stroke="currentColor" strokeWidth="1.2" />
                )}
              </svg>
            </BarButton>
            <BarButton
              label={t("settings.window.close")}
              danger
              onClick={() => void win.close().catch(() => {})}
              dark={dark}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
                <path
                  d="M2.6 2.6l4.8 4.8M7.4 2.6l-4.8 4.8"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
              </svg>
            </BarButton>
          </div>
        </div>

        {/* 内容区：设置分区自己负责排版，这里只管撑满与滚动 */}
        <div className="flex-1 min-h-0 overflow-y-auto">
          <SettingsPanel />
        </div>
      </div>

      {/* 无边框窗口没有系统拉伸边框：四周补透明的命中条，按下就交给系统做 resize */}
      {RESIZE_ZONES.map((zone) => (
        <div
          key={zone.dir}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            void win.startResizeDragging(zone.dir).catch(() => {});
          }}
          style={{ position: "fixed", zIndex: 20, ...zone.style }}
        />
      ))}

      {/* 未保存拦截：自绘的确认框，不用系统对话框（无边框窗口弹原生框很割裂） */}
      {askUnsaved && (
        <div
          className="fixed inset-0 flex items-center justify-center"
          style={{ zIndex: 40, background: "rgba(0,0,0,0.42)", backdropFilter: "blur(2px)" }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setAskUnsaved(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            style={{
              width: 360,
              padding: 18,
              borderRadius: 14,
              background: dark ? "#1e1e22" : "#ffffff",
              border: `1px solid ${dark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)"}`,
              boxShadow: "0 18px 48px rgba(0,0,0,0.45)",
              color: theme.text,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600 }}>{t("settings.window.unsavedTitle")}</div>
            <div style={{ marginTop: 6, fontSize: 11.5, lineHeight: 1.55, color: theme.textMuted }}>
              {t("settings.window.unsavedHint")}
            </div>
            <div className="flex items-center justify-end" style={{ marginTop: 16, gap: 8 }}>
              <DialogButton onClick={() => setAskUnsaved(false)} dark={dark}>
                {t("settings.window.cancel")}
              </DialogButton>
              <DialogButton onClick={discardAndClose} danger dark={dark}>
                {t("settings.window.discard")}
              </DialogButton>
              <DialogButton onClick={saveAndClose} primary accent={accent}>
                {t("settings.window.saveAndClose")}
              </DialogButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 标题栏上的方按钮：悬停给一点底色，关闭键悬停变红 */
function BarButton({
  label,
  onClick,
  children,
  danger,
  dark,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  danger?: boolean;
  dark: boolean;
}) {
  const [hover, setHover] = useState(false);
  const hoverBg = danger
    ? "#c42b1c"
    : dark
      ? "rgba(255,255,255,0.10)"
      : "rgba(0,0,0,0.07)";
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      className="flex items-center justify-center"
      style={{
        width: 30,
        height: 24,
        borderRadius: 6,
        border: "none",
        background: hover ? hoverBg : "transparent",
        color: hover && danger ? "#ffffff" : "inherit",
        cursor: "pointer",
        transition: "background 120ms ease, color 120ms ease",
      }}
    >
      {children}
    </button>
  );
}

/** 确认框里的按钮：primary = 强调色实心，danger = 红字描边，其余中性 */
function DialogButton({
  children,
  onClick,
  dark,
  primary,
  danger,
  accent,
}: {
  children: React.ReactNode;
  onClick: () => void;
  dark?: boolean;
  primary?: boolean;
  danger?: boolean;
  accent?: string;
}) {
  const [hover, setHover] = useState(false);
  const base = dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)";
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        height: 28,
        padding: "0 12px",
        borderRadius: 7,
        fontSize: 11.5,
        fontWeight: 600,
        cursor: "pointer",
        transition: "background 120ms ease, color 120ms ease",
        border: primary ? "none" : `1px solid ${dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.10)"}`,
        background: primary
          ? accent
          : danger
            ? hover
              ? "rgba(196,43,28,0.16)"
              : "transparent"
            : hover
              ? base
              : "transparent",
        color: primary ? "#ffffff" : danger ? "#e5484d" : undefined,
      }}
    >
      {children}
    </button>
  );
}

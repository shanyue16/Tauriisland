import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { hydrateSettings, useSettings } from "../../stores/settings";
import { islandThemeVars } from "../../utils/themeVars";
import type { ThemeType } from "../../types";

/**
 * 悬停预览窗（`label = "clip-preview"`）。
 *
 * 单独开一个无边框置顶窗而不是岛内的浮层：岛体只有 530×280，长文本根本展不开，
 * 用户明确要求「允许这个预览窗超出岛的窗口」。
 *
 * 主题：这是独立窗口，`--island-*` 变量不会从岛继承过来，必须自己按当前主题铺一遍。
 * 但**不能**把 `html/body` 刷成实色 —— 那会把圆角外面的四角也涂满，用户看到的
 * 就是「暗色主题下是亮色窗口、没有圆角」的方块。这里保持透明，只让最外层 div 画底，
 * 圆角才真正生效。
 *
 * 主题切换也不会自动同步：插件的 settings store 只在窗口创建时 hydrate 一次，
 * 之后主窗切主题，这个窗口拿到的还是旧值（亮色主题停在暗色 / 反之）。
 * 所以每次 `clip-preview:show` 都重新 hydrate 一次再渲染。
 *
 * 复制/粘贴的提示不再用这个窗口，改走岛自己的「新通知提醒」层
 * （见 Island.tsx 对 `clipboard://toast` 的监听）。
 */

interface Payload {
  text: string;
  meta: string;
  image?: string | null;
  mode?: "preview" | "toast";
  /** 调用方（岛）传过来的主题：这个窗口自己的 store 可能只 hydrate 过一次。 */
  theme?: "dark" | "light" | null;
}

export default function ClipPreviewWindow() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const storeTheme: ThemeType = useSettings((s) => s.settings.theme);
  // 以调用方传的主题为准，退回本窗口 store 的值。
  const theme: ThemeType =
    payload?.theme === "dark" || payload?.theme === "light" ? payload.theme : storeTheme;
  const vars = islandThemeVars(theme);

  // 只声明 color-scheme 与透明底；背景交给最外层 div 画，圆角才有意义。
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const prev = {
      htmlBg: html.style.background,
      bodyBg: body.style.background,
      bodyMargin: body.style.margin,
      bodyOverflow: body.style.overflow,
      scheme: html.style.colorScheme,
    };
    html.style.background = "transparent";
    body.style.background = "transparent";
    body.style.margin = "0";
    body.style.overflow = "hidden";
    html.style.colorScheme = theme === "dark" ? "dark" : "light";
    return () => {
      html.style.background = prev.htmlBg;
      body.style.background = prev.bodyBg;
      body.style.margin = prev.bodyMargin;
      body.style.overflow = prev.bodyOverflow;
      html.style.colorScheme = prev.scheme;
    };
  }, [theme]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    // 窗口是懒创建的：第一次 show 时页面可能还没加载完、listen 还没注册，
    // 那一帧的事件会丢（用户反馈「启动后第一次悬停没有文字」）。
    // 挂载时先补拉一次最近的内容，之后再交给事件更新。
    void invoke<Payload | null>("clipboard_preview_last").then((last) => {
      if (last) setPayload(last);
    });
    void listen<Payload>("clip-preview:show", (event) => {
      // 先刷一次设置：主窗可能刚切过主题/字号，而这个窗口的 store 是旧的。
      void hydrateSettings();
      setPayload(event.payload);
      // 事件到达时窗口可能刚 show 出来，滚回顶部避免沿用上一条的滚动位置。
      document.getElementById("clip-preview-scroll")?.scrollTo({ top: 0 });
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  const image = payload?.image ?? null;

  return (
    <>
      {/* 首帧就必须是透明的：WebView2 默认白底，`useEffect` 要等到 commit 之后，
          白底会先画一帧，在圆角外侧露成一圈白框（用户说的「矩形边框」）。
          这段样式随组件一起提交，赶在第一次绘制之前生效。 */}
      <style>{`html,body,#root{background:transparent!important;margin:0!important;overflow:hidden!important;border-radius:12px}`}</style>
      <div
        style={{
          ...vars,
          position: "fixed",
          inset: 0,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        borderRadius: 12,
        background: "var(--popover-bg, #1e2026)",
        // 不用 border：1px 实线边框在圆角处会被系统按矩形裁切，看起来就是「矩形边框」。
        // 改用内描边（inset ring），它跟着圆角走，永远不会画出直角。
        // 不要任何 1px 描边：用户反复看到的「矩形边框」就是这圈线。
        // 卡片边缘与桌面之间的区分交给投影。
        boxShadow: "var(--popover-shadow, 0 14px 36px rgba(0,0,0,0.45))",
        color: "var(--island-text, #fff)",
        fontFamily: "inherit",
      }}
    >
      <div
        style={{
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "6px 10px 5px",
          fontSize: 8.5,
          color: "var(--island-text-muted)",
          opacity: 0.85,
          borderBottom: "1px solid var(--island-border, rgba(255,255,255,0.08))",
        }}
      >
        <span
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {payload?.meta ?? ""}
        </span>
      </div>

      {image && (
        <div
          style={{
            flexShrink: 0,
            padding: "8px 10px 4px",
            display: "flex",
            justifyContent: "center",
          }}
        >
          <img
            src={image}
            alt=""
            onLoad={(e) => {
              // 图片尺寸只有解码完才知道：弹出时给的是占位高度，
              // 竖图会被裁、宽图会留一大片底色（用户反馈「图片预览窗有大的无内容区」）。
              // 按真实比例算出窗口该有多高，再让 Rust 收身一次。
              const img = e.currentTarget;
              const naturalW = img.naturalWidth || 0;
              const naturalH = img.naturalHeight || 0;
              if (naturalW <= 0 || naturalH <= 0) return;
              const contentW = 344 - 20; // 左右各 10 的内边距
              const drawnW = Math.min(contentW, naturalW);
              const drawnH = Math.round((naturalH * drawnW) / naturalW);
              const height = Math.min(440, Math.max(120, 70 + drawnH));
              void invoke("clipboard_preview_resize", { width: 344, height }).catch(() => {
                /* 窗口已收起就算了 */
              });
            }}
            style={{
              maxWidth: "100%",
              maxHeight: 300,
              objectFit: "contain",
              borderRadius: 6,
              background: "var(--surface-2)",
              display: "block",
            }}
          />
        </div>
      )}

      <div
        id="clip-preview-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: image ? "2px 10px 8px" : "7px 10px 9px",
          fontSize: 10.5,
          lineHeight: 1.5,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          color: "var(--island-text)",
        }}
      >
        {payload?.text ?? ""}
      </div>
      </div>
    </>
  );
}

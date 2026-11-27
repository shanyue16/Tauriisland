import type { CSSProperties } from "react";
import type { ThemeType } from "../types";

/**
 * 主题 CSS 变量表（深/浅两套）。
 *
 * 为什么抽出来：这批变量原本内联在 `Island.tsx` 里，只有岛体子树拿得到。
 * 后来多了独立的设置窗口，它同样要渲染设置分区（`settings/*` 的组件全都在用
 * `var(--island-text)` / `var(--surface-1)` / `var(--input-bg)`），
 * 窗口里没有岛体 → 变量缺失 → 回落到 `index.css` 的 `:root` 深色默认值，
 * 浅色主题下就会「白底窗口里一堆白字」。共用同一张表即可避免两份定义漂移。
 *
 * ⚠️ 注意 `--island-border` 必须注入：`:root` 的默认值是深色主题的白色描边，
 *    浅色主题下不覆盖的话，发丝分隔线在近白底上几乎看不见。
 */
export function islandThemeVars(theme: ThemeType): CSSProperties {
  return (
    theme === "dark"
      ? {
          "--island-text": "#ffffff",
          "--island-text-muted": "rgba(255,255,255,0.65)",
          "--island-border": "rgba(255,255,255,0.12)",
          "--sidebar-tab-hover": "rgba(255,255,255,0.08)",
          "--sidebar-tab-active": "rgba(255,255,255,0.14)",
          "--sidebar-tab-active-hover": "rgba(255,255,255,0.2)",
          "--slider-track": "rgba(255,255,255,0.15)",
          "--slider-thumb-bg": "#ffffff",
          "--switch-track": "rgba(255,255,255,0.2)",
          "--switch-thumb-bg": "#ffffff",
          // 通用语义面/状态色（各页面别再就地写 rgba(255,255,255,x)）
          "--surface-1": "rgba(255,255,255,0.05)",
          "--surface-2": "rgba(255,255,255,0.08)",
          "--surface-3": "rgba(255,255,255,0.14)",
          "--input-bg": "rgba(0,0,0,0.2)",
          "--accent-glow": "rgba(255,255,255,0.45)",
          "--state-info": "#5aa9ff",
          // 浮层（年月下拉 / 悬浮提示）：深色主题用比岛体略亮的深灰
          "--popover-bg": "rgba(30,32,38,0.98)",
          "--popover-shadow": "0 10px 26px rgba(0,0,0,0.55)",
          // 日历语义色（深色底上用亮色）
          "--cal-holiday": "#ff7a7a",
          "--cal-festival": "#5aa9ff",
          "--cal-rest-cell": "rgba(255,122,122,0.10)",
          "--cal-rest-pill-bg": "rgba(255,122,122,0.16)",
          "--cal-rest-pill-fg": "#ff9a9a",
          "--cal-work-pill-bg": "rgba(255,207,107,0.16)",
          "--cal-work-pill-fg": "#ffcf6b",
        }
      : {
          "--island-text": "#1d1d1f",
          "--island-text-muted": "rgba(29,29,31,0.55)",
          "--island-border": "rgba(0,0,0,0.12)",
          "--sidebar-tab-hover": "rgba(0,0,0,0.06)",
          "--sidebar-tab-active": "rgba(0,0,0,0.1)",
          "--sidebar-tab-active-hover": "rgba(0,0,0,0.14)",
          "--slider-track": "rgba(0,0,0,0.12)",
          "--slider-thumb-bg": "#ffffff",
          "--switch-track": "rgba(0,0,0,0.15)",
          "--switch-thumb-bg": "#ffffff",
          "--surface-1": "rgba(0,0,0,0.04)",
          "--surface-2": "rgba(0,0,0,0.06)",
          "--surface-3": "rgba(0,0,0,0.10)",
          "--input-bg": "rgba(0,0,0,0.05)",
          "--accent-glow": "rgba(0,0,0,0.22)",
          "--state-info": "#0a6cff",
          "--popover-bg": "rgba(252,252,253,0.98)",
          "--popover-shadow": "0 10px 26px rgba(0,0,0,0.18)",
          // 日历语义色（浅色底上要用更深的同色系，浅红/浅蓝在近白底上会糊成一片）
          "--cal-holiday": "#d70015",
          "--cal-festival": "#0a6cff",
          "--cal-rest-cell": "rgba(255,59,48,0.12)",
          "--cal-rest-pill-bg": "rgba(255,59,48,0.12)",
          "--cal-rest-pill-fg": "#d70015",
          "--cal-work-pill-bg": "rgba(255,159,10,0.18)",
          "--cal-work-pill-fg": "#a15c00",
        }
  ) as CSSProperties;
}

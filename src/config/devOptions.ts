/**
 * 开发阶段开关（只在这里改，不进设置页、不写 settings.json）。
 *
 * 为什么放代码常量而不是 tauri.conf.json：
 * tauri.conf.json 改了要重编 Rust 并重启「启动.bat」，而这个开关只影响前端行为，
 * 放在 TS 里改完存盘就是一次 Vite 热更新（若没生效按 Ctrl+R 重载窗口）。
 * 除右键菜单外，其余开关都以 `import.meta.env.DEV` 为前置条件 —— 打包后的正式版
 * 不走这些调试分支。
 */

/**
 * 开发期与运行期的前端闸门。
 *
 * `DEV_OPTIONS` 只是开发期常量；**右键菜单**那道闸是运行期行为，由设置页
 * 「开发者 → 网页右键菜单」控制（`settings.webviewContextMenu`），正式版同样生效。
 */

import { useSettings } from "../stores/settings";

export interface DevOptions {
  /**
   * 兼容旧开关：`true` = 屏蔽 WebView2 自带的浏览器右键菜单。
   * 运行时是否放行由设置项 `webviewContextMenu` 决定（见 installContextMenuGuard）。
   */
  blockBrowserContextMenu: boolean;
}

export const DEV_OPTIONS: DevOptions = {
  blockBrowserContextMenu: true,
};

/**
 * 在 `main.tsx` 里挂载一次。
 *
 * 右键菜单这道闸**正式版也要装**：默认屏蔽浏览器菜单，用户在开发者页打开
 * 「网页右键菜单」后才放行。用 capture 阶段拦，确保任何子元素的右键都拦得住；
 * 只拦 contextmenu，不影响左键、拖拽、文本选择。
 */
export function installDevGuards(): void {
  installContextMenuGuard();
  if (!import.meta.env.DEV) return;
  installFatalOverlay();
}

function installContextMenuGuard(): void {
  window.addEventListener(
    "contextmenu",
    (event) => {
      if (useSettings.getState().settings.webviewContextMenu) return;
      event.preventDefault();
    },
    { capture: true }
  );
}

/**
 * 未捕获错误的可视兜底（仅开发期）。
 *
 * 为什么需要：React 19 在渲染期抛错、又没挂 error boundary 时，会**卸载整棵树** ——
 * 岛窗口就剩一块透明的空窗口。现场只有「灵动岛突然没了」，而 WebView2 没开 devtools、
 * 右键菜单又被上面的开关屏蔽，控制台根本拿不到。这里把错误直接画到页面上，
 * 至少截一张图就知道是哪一行炸的。
 *
 * 只接 `error`、不接 `unhandledrejection`：后者在正常流程里也会出现
 * （某处 invoke 失败没 catch），拿它盖住岛反而会误报。
 */
function installFatalOverlay(): void {
  const paint = (kind: string, detail: string) => {
    let el = document.getElementById("__dev_fatal");
    if (!el) {
      el = document.createElement("pre");
      el.id = "__dev_fatal";
      el.style.cssText = [
        "position:fixed",
        "inset:0",
        "z-index:2147483647",
        "margin:0",
        "padding:10px",
        "background:#141416",
        "color:#ff8080",
        "font:11px/1.45 Consolas,monospace",
        "white-space:pre-wrap",
        "word-break:break-all",
        "overflow:auto",
      ].join(";");
      document.body.appendChild(el);
    }
    el.textContent = `${kind}\n\n${detail}`;
  };

  window.addEventListener("error", (event) => {
    const ev = event as ErrorEvent;
    // ResizeObserver 的循环告警是噪音（岛靠它量提醒高度），不算崩溃
    if (!ev.error && /ResizeObserver loop/i.test(ev.message ?? "")) return;
    const stack = (ev.error as Error | undefined)?.stack ?? "";
    paint(
      "未捕获错误（岛已停止渲染；改代码热更新或按 Ctrl+R 重载）",
      `${ev.message}\n${stack}\n@ ${ev.filename}:${ev.lineno}:${ev.colno}`
    );
  });
}

/**
 * 前端错误日志：把 `invoke` 失败 / 未捕获异常写进开发者页的那份日志。
 *
 * 为什么需要它：岛屿页里几乎所有交互都是 Tauri 命令调用，失败时错误只在
 * DevTools 里出现。用户平时不开 DevTools，看到的就是「点了没反应」，
 * 也没法把原因抄出来。这里统一走 Rust 的 `app_log_frontend`，写进
 * `%LOCALAPPDATA%\Tauriisland\logs\…`，开发者在「设置 → 开发者」里能直接看到。
 *
 * 纪律：写日志本身失败时直接放弃（`writing` 闸门）——诊断通道不能反过来把业务打挂。
 */

export type AppLogLevel = "error" | "warn" | "info";

/** 正在往 Rust 写：写日志失败时不再套娃。 */
let writing = false;
/** 已安装全局捕获：避免重复挂 window 监听。 */
let installed = false;

/** 记一条。`scope` 用 `功能:命令名` 的形式，方便一眼看出是谁失败。 */
export function record(level: AppLogLevel, scope: string, message: string): void {
  const text = message.trim();
  if (!text || writing) return;

  // 同步给 Rust（fire-and-forget，失败静默）。动态 import 避免和 invoke 循环依赖。
  writing = true;
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("app_log_frontend", { level, scope, message: text }))
    .catch(() => {
      /* 写不进去就算了 */
    })
    .finally(() => {
      writing = false;
    });
}

/** 把任意异常转成一行可读文案。 */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** 记一条错误（带 scope）。 */
export function recordError(scope: string, error: unknown): void {
  record("error", scope, describeError(error));
}

/** 挂上 `error` / `unhandledrejection` 监听（全应用只挂一次）。 */
export function installGlobalErrorCapture(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.addEventListener("error", (event) => {
    const where = event.filename ? ` (${event.filename}:${event.lineno})` : "";
    record("error", "window", `${event.message || "脚本错误"}${where}`);
  });

  window.addEventListener("unhandledrejection", (event) => {
    record("error", "promise", describeError(event.reason));
  });
}

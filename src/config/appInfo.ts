/**
 * 应用元信息：版本号与技术栈，都在这里改。
 *
 * 版本号不要在本文件里写死 —— 它由构建期从 `package.json` 注入（见 `vite.config.ts`
 * 的 `define`），所以发版只需改一处：`package.json` 的 `version`。
 * 版本号规则是 **YY.M.DDBB**（年.月.日×100+当日第几版，例：26.11.2801 = 2026-11-28 第 1 个包），
 * 详见 `Temp/README.md` 的「版本号规则」一节。
 */
export const APP_VERSION = __APP_VERSION__;

/** 对外展示的技术栈，顺序即展示顺序。加/减依赖时记得同步这里。 */
export const APP_STACK = [
  "Tauri 2",
  "Rust",
  "React 19",
  "TypeScript",
  "Tailwind CSS 4",
  "Vite 6",
] as const;

/** 关于页一行显示的形态：`Tauri 2 · Rust · React 19 · …` */
export const APP_STACK_LINE = APP_STACK.join(" · ");

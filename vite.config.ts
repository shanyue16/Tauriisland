import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// 版本号只从 package.json 读一次，避免"关于页写死一个、打包又是另一个"
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // Windows 上 Rust 编译的 DLL 会被 cargo 锁定，Vite 尝试 watch 会触发 EBUSY
      // 忽略 src-tauri 构建产物和 node_modules
      ignored: [
        "**/src-tauri/target/**",
        "**/node_modules/**",
        "**/dist/**",
        // 编辑器/脚本做原子替换时会先在同一目录写临时文件（如
        // `.useNotifications.ts.6092.xxxx.tmpdir/useNotifications.ts.tmp`），
        // 文件建好又立刻被删 → chokidar 的 watch 句柄拿到 EBUSY，
        // 未捕获的 'error' 事件直接把整个 vite dev server 打挂，
        // 连带 `tauri dev` 报 "beforeDevCommand terminated"。忽略这些临时物。
        "**/.*.tmpdir/**",
        "**/*.tmp",
        // Temp/ 是调研与探针工作区（临时 crate、截图、日志都在里面）。
        // 里面的 `Temp/uia-spike/target/**` 会在 cargo 链接时锁住 build_script_build.exe，
        // chokidar 拿到 EBUSY 同样会打挂 vite。整个 Temp 都不参与 HMR。
        "**/Temp/**",
      ],
    },
  },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    target: "es2021",
    minify: !process.env.TAURI_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
});

# 发版前检查清单

发版这件事有两个完全不同的"干净"：

1. **安装包干净** —— 包里不带任何本机设置。这一条本项目天然满足：`src-tauri/tauri.conf.json` 的 `bundle` 段没有 `resources`，只带图标与 nsis 模板，所以 MSI/NSIS 装出来的永远是默认设置。
2. **验证环境干净** —— 在**自己这台机器**上装完之后，看到的仍然是"用户第一次打开"的样子。这一条要靠手动清，因为 `%APPDATA%` / `%LOCALAPPDATA%` 里的旧数据会被新版本原样接上。

## 一键清本机测试数据

```powershell
# 先预演：只打印要移动哪些目录、各占多大
powershell -ExecutionPolicy Bypass -File scripts\reset-local-data.ps1

# 确认后真的移动（要求 Tauriisland 已退出）
powershell -ExecutionPolicy Bypass -File scripts\reset-local-data.ps1 -Apply

# 想留着旧日志排查
powershell -ExecutionPolicy Bypass -File scripts\reset-local-data.ps1 -Apply -KeepLogs
```

脚本只做**移动**不做删除，全部搬到 `%TEMP%\tauriisland-reset-<时间戳>\`，随时可以搬回去。

涉及的三处：

| 位置 | 里面有什么 |
|---|---|
| `%APPDATA%\com.tauriisland.app` | `settings.json`（全部设置与白名单）、日程数据 |
| `%LOCALAPPDATA%\com.tauriisland.app` | WebView2 用户数据、缓存、`.cookies` |
| `%LOCALAPPDATA%\Tauriisland` | `logs\`（启动日志、`memory.log`、`log-mode.txt`）、`bridge.json`、`bridge-token.txt`、`bin\` 下的验证包 |

## 发版前的固定流程

1. 四处版本号同步：`package.json`（真源）/ `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` / `Cargo.lock`。
2. `cargo test --lib`、`cargo clippy --lib -- -D warnings`、`npx tsc --noEmit` 全绿。
3. `npm run build`，再 `cargo build --release --features tauri/custom-protocol`（缺这个特性会去连 `localhost:1420`，窗口显示"无法访问网页"）。
4. 若只改了前端，务必先 `cargo clean -p tauriisland` —— 前端资源是编译期嵌入的，增量构建不会重新打包。
5. 先跑一遍 `scripts\reset-local-data.ps1 -Apply`，再用安装包做一次"首次安装"验证。
6. 验证包从**资源管理器**双击启动。从受限容器/沙箱里启动的进程是 Low 完整性，写不了 `%LOCALAPPDATA%`，会在启动时就失败。

回项目主页：[README](../README.md)

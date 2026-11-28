# 图标与品牌

## 源文件

| 位置 | 说明 |
|---|---|
| 设计稿 `4.png`（1254×1254） | 品牌标志：胶囊里放「音符 + 声波 + 日历（带天气角标）」，浅色磨砂版。**注意它是"假透明"** —— 导出的棋盘格是画上去的灰白格子，不是 alpha 通道 |
| `2.png`（1254×1254，带 alpha） | 同一标志的蓝色渐变版，深色背景更醒目 |
| `src/assets/logo.png`（512×512） | 关于页用 |
| `src-tauri/icons/` | 打包用全套尺寸（见下） |
| `src-tauri/icons/apps/` | 通知卡用的小图标：`weixin.png`、`feishu.png`、`tauriisland.png` |

## 各尺寸清单

`icon.ico` 内含 **16 / 24 / 32 / 48 / 64 / 128 / 256** 七个尺寸；`icon.png` 是 1024×1024；Windows Store 那套是 `Square30/44/71/89/107/142/150/284/310Logo.png` 加 `StoreLogo.png`(50)。

`icon.icns` 保留原样（本项目只发 Windows 包，不参与构建）。

## 怎么替换

标志是**横长的胶囊**，放进方形画布要按宽度缩放、上下留白，否则会顶到边。步骤：

1. 抠掉"假透明"棋盘格：取「三通道几乎相等且足够亮」的像素，从四边做 flood fill，剩下的就是图形；再按 alpha 外框裁切
2. 按宽度缩放到方形画布的 **88%**，垂直居中，得到 1024 的主图
3. 从主图导出上表各尺寸（Lanczos），`icon.ico` 用多尺寸保存
4. 更新 `src/assets/logo.png`（512）与 `src-tauri/icons/apps/tauriisland.png`（128）

一次性脚本在 `Temp/scripts/build_icons.py`（Pillow）与 `Temp/scripts/install_assets.py`（拷贝到位 + 备份旧图）。

## 用在哪里

| 位置 | 文件 | 说明 |
|---|---|---|
| exe / 任务栏 / 开始菜单 | `icon.ico` | 由 `tauri.conf.json` 的 `bundle.icon` 指定 |
| 托盘图标 | 同上 | `TrayIconBuilder` 用 `app.default_window_icon()`，即 exe 内嵌图标 |
| 关于页 | `src/assets/logo.png` | 56×56 的圆角容器里按宽度缩放 |
| 岛自己的提醒卡（日程 / 闹钟 / 测试通知） | `icons/apps/tauriisland.png` | AUMID 里含 `tauriisland` 时启用（本应用不注册 AUMID，靠这条兜底） |
| 聊天提醒卡 | `icons/apps/weixin.png` / `feishu.png` | 微信、飞书各一张 128×128 |
| 系统通知的应用图标 | 运行时从 AUMID 解析 | 见 `src-tauri/src/icons.rs`：数据库 `IconUri` → 注册表 → 壳命名空间，三级回退 |

## 注意

- **data URL 的 MIME 必须与字节一致**。早期把 32bpp BMP 字节写成 `data:image/png`，结果 QQ 的图标整张不显示、Outlook/Steam++ 的透明区变成黑块。现在一律自己编码 PNG（`icons.rs` 里有手写 crc32/adler32）。
- 通知卡里的图标固定 32×32、圆角 8，锚点是**卡片上下边缘**（不是文字基线）。
- 换图后记得重新打包：图标是编译期嵌进 exe 的，改文件不生效。

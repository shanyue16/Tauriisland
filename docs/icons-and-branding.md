# 图标与品牌

## 源文件

| 位置 | 说明 |
|---|---|
| `logo\淡色-无签名-ClipSnap.png`（1024×1024，**真 RGBA**） | 现在的品牌标志：淡蓝半透明胶囊，里面是音符 / 日历 / 铃铛 / 气泡。四角 `alpha=0`，不需要再抠棋盘格 |
| `logo\淡色-有签名-ClipSnap.png`（1024×1024，真 RGBA） | 同一标志 + 下方 `Tauriisland` 字标，只用于文档横幅（`docs/images/brand-with-wordmark.png`） |
| `logo\4.png`（1254×1254，**无 alpha**） | 上一版设计稿。棋盘格是**画上去的灰白格子**，不是真透明 —— 如果哪天还要用这张，必须按「抠图」那节处理 |
| `logo\2.png`（1254×1254，真 alpha） | 同一标志的蓝色渐变版，深色背景更醒目，可作为深色场景备选 |
| `src/assets/logo.png`（512×512） | 关于页用 |
| `src-tauri/icons/` | 打包用全套尺寸（见下） |
| `docs/images/brand-mark.png` | README 顶部的标志（512，真透明） |
| `src-tauri/icons/apps/` | 通知卡用的小图标：`weixin.png`、`feishu.png`、`tauriisland.png` |

## 各尺寸清单

`icon.ico` 内含 **16 / 24 / 32 / 48 / 64 / 128 / 256** 七个尺寸；`icon.png` 是 1024×1024；Windows Store 那套是 `Square30/44/71/89/107/142/150/284/310Logo.png` 加 `StoreLogo.png`(50)。

`icon.icns` 保留原样（本项目只发 Windows 包，不参与构建）。

## 怎么替换

标志是**横长的胶囊**（宽高比约 2.25:1），放进方形画布要按宽度缩放、上下留白，否则会顶到边。步骤：

1. 按 alpha 通道 `getbbox()` 裁到图形本身（源文件四周的空白不算画布）
2. 按宽度缩放到方形画布的 **92%**（≤48px 的小尺寸用 98%，否则 16px 下糊成一团），垂直居中，得到 1024 的主图
3. 从主图导出上表各尺寸（Lanczos），`icon.ico` 用多尺寸保存
4. 更新 `src/assets/logo.png`（512）、`docs/images/brand-mark.png`（512）、`src-tauri/icons/apps/tauriisland.png`（128）

一次性脚本：`Temp/scripts/build_icons2.py`（Pillow，从真 alpha 源直接导出）。

### 如果源图又是"假透明"棋盘格

`4.png` 那版的情况：取「三通道几乎相等（max−min ≤ 8）且足够亮（min ≥ 214）」的像素，从四边做 flood fill，剩下的就是图形；再按 alpha 外框裁切。脚本见 `Temp/scripts/build_icons.py`。

## 用在哪里

| 位置 | 文件 | 说明 |
|---|---|---|
| exe / 任务栏 / 开始菜单 | `icon.ico` | 由 `tauri.conf.json` 的 `bundle.icon` 指定 |
| 托盘图标 | 同上 | `TrayIconBuilder` 用 `app.default_window_icon()`，即 exe 内嵌图标 |
| 关于页 | `src/assets/logo.png` | `w-20 h-14` 的圆角容器里按宽度铺满 |
| 岛自己的提醒卡（日程 / 闹钟 / 测试通知） | `icons/apps/tauriisland.png` | AUMID 里含 `tauriisland` 时启用（本应用不注册 AUMID，靠这条兜底） |
| 聊天提醒卡 | `icons/apps/weixin.png` / `feishu.png` | 微信、飞书各一张 128×128 |
| 系统通知的应用图标 | 运行时从 AUMID 解析 | 见 `src-tauri/src/icons.rs`：数据库 `IconUri` → 注册表 → 壳命名空间，三级回退 |

## 注意

- **这个标志是淡色的**：深色任务栏/深色壁纸上清晰，浅色任务栏上偏淡，32px 下只剩一团浅蓝。要更强对比就用 `logo\2.png`（蓝色渐变版）重新导出。
- **data URL 的 MIME 必须与字节一致**。早期把 32bpp BMP 字节写成 `data:image/png`，结果 QQ 的图标整张不显示、Outlook/Steam++ 的透明区变成黑块。现在一律自己编码 PNG（`icons.rs` 里有手写 crc32/adler32）。
- 通知卡里的图标固定 32×32、圆角 8，锚点是**卡片上下边缘**（不是文字基线）。
- 换图后记得重新打包：图标是编译期嵌进 exe 的，改文件不生效。

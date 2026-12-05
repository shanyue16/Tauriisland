<div align="center">

<img src="docs/images/brand-mark.png" alt="Tauriisland" width="132" />

# Tauriisland

**Windows 桌面「灵动岛」**

把正在播放的音乐、歌词、日历、日程、天气与系统通知，收进屏幕顶部一颗可展开的胶囊里。

![platform](https://img.shields.io/badge/platform-Windows-0078D4)
![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB)
![React](https://img.shields.io/badge/React-19-61DAFB)
![license](https://img.shields.io/badge/license-AGPL--3.0-blue)

[下载最新版](https://github.com/shanyue16/Tauriisland/releases/latest)

</div>

---

## 它是什么

一颗常驻屏幕顶部的胶囊，鼠标移上去会展开，把当前该看的信息一次性摆出来。用系统媒体接口（SMTC）读正在播放的内容，用在线曲库补歌词与封面，用本机系统文件读通知，日程则完全存在本地 —— **不注入、不挂钩、不读进程内存**。

四种状态：

| 状态 | 出现方式 | 显示 |
|---|---|---|
| 失焦（minimal） | 默认 | 时间 / 天气，或封面 + 歌名 + 当前歌词 |
| 悬浮（medium） | 鼠标移入 | 时间、天气、音乐三页，可滚轮切换 |
| 展开（expanded） | 点击或稍作停留 | 音乐详情 / 日历 / 日程 / 通知 / 剪贴板五页 |
| 设置（maximal） | 在展开态继续下滚 | 完整设置面板 |

全屏看视频、放映 PPT 时胶囊自动隐藏，退出全屏自动回来（默认开启，隐藏动画三选一）。

## 截图

| 失焦（浅色） | 悬浮 · 音乐（深色） | 展开 · 日程（深色） |
|---|---|---|
| ![](docs/images/minimal-idle-light.png) | ![](docs/images/medium-music-dark.png) | ![](docs/images/expanded-schedule-dark.png) |
| **展开 · 日历（浅色）** | **设置面板（浅色）** | **设置窗口（深色）** |
| ![](docs/images/expanded-calendar-light.png) | ![](docs/images/settings-panel-light.png) | ![](docs/images/settings-window-dark.png) |

四态 × 深浅色共 23 张，见 [展示图](docs/screenshots.md)。

## 功能

**音乐**
- 从系统媒体接口采集曲目、歌手、专辑、封面、播放状态与进度，**跟随进度条拖动**
- 上一首 / 播放暂停 / 下一首；进度条可直接拖动跳转
- 展开态封面取主色作为光晕与进度条配色，三种状态取色同源
- 播放器无时间线时（部分播放器不上报进度）自动降级为本地时钟外推，进度条不会冻在 0

**歌词**
- 多源级联，命中即用：本地接口 → 在线曲库（QQ / 网易云 / 酷狗 / lrclib / AMLL TTML）→ 兜底，任一环失败都静默回落
- **逐字（卡拉OK）高亮**：优先用平台原生的逐字时间轴（QQ 的 QRC、网易云的 YRC、酷狗的 KRC），拿不到才按行级时间合成
- 展开态显示 5 行，当前行高亮、上下行渐隐；悬浮态显示单句
- 外部源的曲目会与系统正在播放的曲目做身份核对，**不匹配就丢弃**，不会显示别人的歌词
- 歌词匹配优先级、自动挑选最佳歌词、本地优先/在线优先都可配置；全局与按平台（酷狗/网易云/QQ）的时间偏移可调，补偿各平台不同的上报延迟

**日历**
- 公历 + 农历、节气、法定节假日与调休（含"休/班"角标）
- 左侧通高日期块：星期、大号日号、农历、节日、干支、第 N 周 · 年内第 N 天；当天有日程时这块会自动让位，下方列出日程
- 有日程的日子在格子上打点（最多 3 个）；**双击某个格子直接跳到日程页的那一天**
- 自绘年月下拉，支持前后翻月与「回到今天」

**日程**
- 本地存储、可建可改：标题、起止时间（支持跨天与全天）、地点、备注、重复、提醒、是否响铃
- 重复规则支持每天 / 每周 / 每月 / 每年 + 间隔，按次数或日期截止；**单个重复日程可以「只改这一次」或「只停这一次」**，其余实例不受影响
- 提醒时间可自定义：提前 1-60 分钟 / 1-24 小时 / 1-30 天，或准时
- 到点后发系统通知 + 在岛上弹提醒卡（展开态直接显示，非展开态短暂展开），可选同时响铃（最长 30 秒自动停，点岛或按 `Alt+C` 立即停）
- **导入日程**：`.ics` 文件或订阅链接（`https://…ics` / `webcal://`），解析后先预览「新增 N 条 / 更新 M 条 / 移除 N 条」再确认；按 `UID` 合并，重复导入不会堆两条
- **CalDAV**：填服务器地址与账号密码即可发现日历并导入；账号密码用 Windows DPAPI 加密后只存本机
- 订阅可开启自动重拉（每 30 分钟、应用可见时），远端删除的日程会同步清理；「内容源」页可查看、同步、删除订阅
- 日程页按日期分组，默认从今天起 7 天，滚轮滚动（滚到头才翻页）

**剪贴板**
- 自动记录**文本 / 富文本（带格式）/ 图片 / 文件与目录路径**，可设置是否只记纯文本
- 岛内独立一页：搜索（内容、来源应用、标签）、按类型筛选、置顶、标签、删除、清空；点条目即复制并粘贴回原窗口，右键带格式粘贴
- 悬停显示预览小窗（长文本可滚、图片按比例自适应），复制/粘贴可弹提示并响一声提示音
- 历史存 SQLite（可与 TieZ 的库互导：从 TieZ 导入后可自由编辑，导出为 TieZ 格式），支持条数上限、重复内容合并、持久化存储与粘贴后自动删除/置顶
- 支持用自定义热键（默认 `Ctrl+Space`）或 `Win+V` 打开剪贴板页，粘贴时支持「以管理员运行」提示（UIPI 拦截时会明确告知）

**天气**
- 当前天气与预报，支持自动定位或手动指定城市，15 分钟缓存

**通知**
- 读取 Windows 通知中心（解析本机通知数据库）并列表展示
- 新通知到达时短暂展开胶囊提醒，**悬停时不自动收起**；可单独关闭提醒只留列表
- 可配置"不读取的应用"黑名单，把不想看到的应用排除掉
- 可整体关闭**系统通知推送**（关掉后仍会在岛内提醒，只是不再向 Windows 通知中心发；HTTP 回环桥里显式 `system_notification: true` 的请求不受这个开关限制）
- 可发送测试通知（用于确认提醒链路是否正常）
- 长文本可点击展开全文；本轮"清除"只影响列表显示，**不会删除系统通知中心里的通知**
- **HTTP 回环桥**：外部应用可通过本地 HTTP 接口推送通知到岛（详见[接入说明](docs/http-bridge.md)）
- **聊天应用**（可选，默认开）：用 UI Automation 读微信 / 飞书 的会话列表，**只在未读数上涨时**弹卡；
  微信收进托盘后只提示「N 条新消息」，飞书可显示会话名 + 标签 + 摘要（详见[聊天应用接入](docs/chat-notifications.md)）

**声音**
- 通知音、闹钟音与剪贴板提示音分开选择，内置 4 + 4 个音色，可试听
- **可自定义音频**：选本地文件加入音效库（通知/闹钟/剪贴板各自归类），同一份可命名、试听、随时删除，最多 12 条
- 自定义音频本体存在独立的 `sounds.json`，不塞进设置文件

**设置**
- 位置：悬浮胶囊 / 贴边挂角，靠左·居中·靠右，水平与垂直微调
- 外观：深色 / 浅色主题、圆角、透明度、各状态宽度；语言可跟随系统或手动指定中/英
- 交互：动效速度三挡（慢 / 正常 / 快）；全屏隐藏开关与隐藏动画（淡出 / 滑出 / 两者兼有）
- 快捷键：退出、显示/隐藏岛、打开剪贴板，可自行改键；键被别的程序占用时会显示红条提示
- 歌曲：歌词来源与匹配优先级、本地/在线优先、全局与按平台时间偏移、AMLL TTML 源开关
- 剪贴板：采集范围、条数上限、重复合并、粘贴后行为、提示样式与音效、存储位置、TieZ 互导
- 通知：开关、轮询、最大条数、提醒时长、黑名单、系统通知推送、音效
- 诊断：外部数据源与播放控制通道的最近一次状态，便于排查"为什么没生效"

## 安装

到 [Releases](https://github.com/shanyue16/Tauriisland/releases/latest) 下载 `Tauriisland_<版本>_x64-setup.exe` 直接安装。

需要 **WebView2 运行时** —— Windows 11 已内置；Windows 10 通常已随 Edge 一并安装，若提示缺失可从 [Microsoft 官网](https://developer.microsoft.com/microsoft-edge/webview2/) 安装。

> 目前只提供 NSIS 安装包（不出 MSI）。

> **授权**：本项目以 **AGPL-3.0** 发布 —— 可自由使用、修改、分发（含商用），但**分发修改版时必须同样开源**；  
> 如果你把它作为网络服务提供给他人，也要向用户提供对应源码（详见 [许可](#许可)）。

## 从源码构建

**前置要求**

- Windows 10 / 11（x64）
- [Node.js](https://nodejs.org/) 18 或更高（推荐 LTS）
- [Rust](https://rustup.rs/) 稳定版工具链，目标为 MSVC
- Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载（Rust 链接器需要）
- WebView2 运行时

**开发**

```bash
npm install
npm run tauri dev
```

**检查**

```bash
npx tsc --noEmit                 # 前端类型检查（已开 noUnusedLocals/Parameters）
cd src-tauri && cargo check      # 后端类型检查
```

**打包**

```bash
npm run tauri build
```

产物在 `src-tauri/target/release/bundle/nsis/`。

> 首次打包会联网下载 NSIS 工具链（含哈希校验），网络不通会在这里失败。

## 使用

- **移入**胶囊展开到悬浮态；**移出**自动收起
- **滚轮**：在悬浮/展开态翻页；翻到最后一页继续下滚进入设置，在设置页滚到顶继续上滚返回
- **方向键**：悬浮/展开态内翻页（设置页不响应）
- **Esc**：退出当前展开态
- **拖动进度条**：跳转播放位置（松手才提交，避免拖动过程中反复请求）
- **双击日历格子**：跳到日程页并定位到那一天
- **日程页**：右上角 `+` 新建，点任意一行编辑（重复日程会让你选「仅此次」还是「整个系列」），右上角导入图标读 `.ics`
- **全局快捷键**：`Alt+Z` 退出应用，`Alt+C` 显示/隐藏胶囊（默认值，可在设置里改）

## 数据与隐私

所有外部请求都是**直接访问公开接口或本机服务**，不经过任何自建服务器，也没有任何遥测或统计上报。应用持有的网络白名单是封闭的，只有下面这些目标可被访问 —— 其中「日历订阅 / CalDAV」是你自己填的地址，其余都是固定的公开服务：

| 用途 | 目标 |
|---|---|
| 天气 / 日历 / 农历 | `uapis.cn` |
| 歌词主源与兜底 | `lrclib.net`、`music.163.com`、`c.y.qq.com` 等、`lyrics.kugou.com` |
| AMLL TTML 歌词库 | `raw.githubusercontent.com`、`cdn.jsdelivr.net`（只在设置里开启 AMLL 源时才请求） |
| 封面兜底 | `itunes.apple.com`、`imge.kugou.com` |
| 日历订阅 / CalDAV | **你填的地址**（`https://…`）；CalDAV 请求由本机 Rust 侧直连，不经 WebView |
| 本机播放器数据源（可选） | `127.0.0.1` 的 32109 / 32107 / 9863 / 8765 |

剪贴板与通知不产生任何外部请求。发送系统通知走系统 API，不经网络。

**本地数据都在 `%APPDATA%\com.tauriisland.app\`**（Roaming，不是 Local）：

| 文件 | 内容 |
|---|---|
| `settings.json` | 全部设置项（几百字节，不含音频本体） |
| `sounds.json` | 自定义音效的音频数据（只在添加过自定义音效后存在） |
| `schedule.json` | 全部日程与重复规则；`.ics` / CalDAV 导入的内容也只进这里 |
| `ics-subs.json` | 日历订阅（`.ics` 链接与 CalDAV）；CalDAV 密码是 DPAPI 密文，换 Windows 账户就解不开，需要重新输入 |
| `clipboard.db` | 剪贴板历史（SQLite，WAL 模式）；图片存同目录 `clipboard/attachments/`，文件名按内容寻址 |
| `bridge-token.txt` | HTTP 回环桥的 Token（启用过才会生成） |

剪贴板库里有历史记录时才会出现 `-wal` / `-shm` 旁文件，属正常现象。清理办法：剪贴板历史在 设置 → 剪贴板 里「清空历史」，日程与订阅在对应页面里删。

## 可选：本机播放器数据源

下面这些是**独立的第三方程序**，装不装都能正常使用本应用 —— 没装或没启动时，歌词会自动回落到在线曲库，控制仍走系统媒体接口。

| 端口 | 提供者 | 作用 |
|---|---|---|
| 32109 / 32107 | Folia | 本地歌词接口；Stage API 提供播放进度与控制 |
| 9863 | Now Playing 服务 | 部分播放器的歌曲与歌词信息 |

它们需要各自在本机安装并开启接口，本应用**只作为客户端去读**，不安装、不守护、不拉起这些进程。

## HTTP 回环桥接入

开启后，外部应用可以通过本机 HTTP 接口把通知推进岛里 —— 构建脚本、监控告警、自动化任务都能用。默认端口 `32110`，只监听 `127.0.0.1`。

Token 首次启用时生成，之后**保存在 `bridge-token.txt`，重启应用不再变化**；在设置 → 外部链接 →  HTTP 回环桥里可以复制或重新生成（重新生成后旧 Token 立即失效）。

```powershell
# 前提：应用在运行，且设置里开过一次「启用 HTTP 回环桥」
powershell -ExecutionPolicy Bypass -File scripts\push-notification.ps1 `
    -AppName "构建机器人" -Title "构建完成" -Body "18 个测试通过，耗时 12 秒。"
# 额外弹 Windows 通知（不受岛内「发送通知」开关限制）：加 -SystemNotification
```

三个接口：`POST /tauriisland/notify` 推送（`/v1/notifications` 保留为等价别名）、`DELETE /v1/notifications/{id}` 撤回、`GET /health` 探活。

推送请求体可带可选字段 `system_notification`（布尔，默认 `false`）：不传或传 `false` 时只做岛内提醒，不进 Windows 通知中心；传 `true` 时直接弹系统通知，**不受设置里「通知 → 发送通知」总开关限制**（这是调用方显式点名要的系统通知，与全局开关不是一层语义）。弹出去的那条 toast 不会再作为「Windows 通知」回流成列表里的第二条——本应用自己产生的系统通知一律跳过，只保留 HTTP 这一条。

字段说明、`bridge.json` / `bridge-token.txt` 服务发现、**中文被编码成问号**的排查、幂等键与 TTL、安全限制（Host 校验 / 速率限制 / 请求体上限），以及 PowerShell / Python / curl 三份完整示例，都在 **[HTTP 回环桥接入](docs/http-bridge.md)**。

## 已知限制

- **仅支持 Windows**：核心依赖系统媒体接口（WinRT）、Windows 通知数据库与 Win32 全屏检测
- **酷狗不上报时间线**：系统媒体接口对它拿不到进度与时长，此时使用外部时长 + 本地时钟外推，**拖动进度条无法被感知**（这是播放器侧的限制，不是应用能修的）
- **逐字歌词取决于歌词源**：只有自带逐字时间轴的歌词才有逐字高亮，行级 LRC 只有整行高亮
- **通知正文可能不完整**：Windows 通知中心里存的就是发送方推送时的那份文本，部分应用（如 QQ）在推送前就已截断，应用与系统通知中心显示的内容逐字一致，无可补全
- **`.ics` 支持的是子集**：重复规则只解析每天/每周/每月/每年 + 间隔、次数/截止、星期与几号；`FREQ=HOURLY` 等会退化为单次并在导入预览里给出警告；带 `TZID` 的时间按本机时区理解（不联网查时区库，预览里会提示）
- **提醒的补发窗口有限**：应用没在运行时错过的提醒不会补发（只补最近 30 分钟内到点的），避免开一次机弹一堆历史提醒
- **粘贴到管理员窗口会失败**：Windows 的 UIPI 不允许普通权限进程向提权窗口模拟输入；此时应用会明确提示「已复制到剪贴板，请手动粘贴」，不会假装成功（整个应用到管理员权限运行可以绕开，代价是自启要改任务计划）
- **剪贴板热键可能被抢占**：`Ctrl+Space` / `Win+V` 走的是低级键盘钩子，若已被输入法或其他工具占用，钩子收不到，系统行为照常（可在设置里换键）
- **剪贴板预览窗的圆角是硬裁剪**：透明窗口的圆角用系统 region 裁出来，极端 DPI 下边缘仍可能有细微台阶
- 首次运行若未播放任何音频，音乐页会显示空态

## 项目结构

```
src/                     前端（React + TypeScript）
  components/            岛本体、四态内容、设置面板与各子面板
    schedule/            日程导入（`.ics` 链接 / CalDAV）浮层
    clipboard/           剪贴板预览窗、标签管理、符号面板
  pages/                 音乐 / 日历 / 日程 / 天气 / 通知 / 时间 / 剪贴板页
  hooks/                 音乐、通知、封面取色、天气、拖动跳转、动效方向等
  services/              外部接口：歌词多源级联（QQ / 网易云 / 酷狗 / lrclib / AMLL）、
                         播放源、天气、通知、播放控制、`.ics` 与 CalDAV、剪贴板、音效播放
  stores/                设置/日程/订阅/自定义音效/剪贴板提示持久化（逐字段校验，音频与设置分文件）
  utils/                 动效、滚动、页面路由、逐字歌词解析（QRC/YRC/KRC/LRC）、取色、portal 主题
src-tauri/               后端（Rust）
  src/smtc.rs            系统媒体接口采集与控制
  src/notifications.rs   通知数据库解析
  src/clipboard.rs       剪贴板采集、SQLite 历史、写回与粘贴、热键钩子
  src/caldav.rs          CalDAV 请求（PROPFIND/REPORT）与 DPAPI 加解密
  src/fullscreen.rs      全屏检测与自动隐藏
  src/hotkeys.rs         全局快捷键（RegisterHotKey）
  capabilities/          网络与权限白名单
  src/assets/logo.png    品牌标志（关于页用）
  src-tauri/icons/       应用图标：ico / icns / Windows Store 各尺寸
  src-tauri/src/icons.rs 系统通知的应用图标解析（AUMID → data URL）
  src-tauri/src/chat/    微信 / 飞书 会话读取（UI Automation）
public/sounds/           内置通知音与闹钟音
docs/                    设计稿、功能说明与展示图
  images/                README 与文档引用的截图
```

## 文档

`docs/` 面向读者的项目文档。

- [日程与提醒](docs/schedule-reminders.md) —— 数据模型、重复规则、单次例外、`.ics` 映射与提醒语义（改这部分前先读）
- [音乐页版式稿](docs/music-layout.html) —— 单文件可交互，改版式前可先在浏览器里调数值
- [动态岛设计稿](docs/superpowers/specs/2026-10-06-dynamic-island-design.md)
- [聊天应用接入](docs/chat-notifications.md) —— 微信 / 飞书怎么读、托盘态限制、两个开关的语义
- [HTTP 回环桥接入](docs/http-bridge.md) —— 外部应用怎么把通知推进来、字段与安全限制
- [图标与品牌](docs/icons-and-branding.md) —— logo 源文件、各尺寸导出、换图流程
- [展示图](docs/screenshots.md) —— 四态 × 深浅色完整截图
- [文档索引](docs/README.md) —— 全部文档一览

## 致谢

这个项目有几块能力是站在别人的肩膀上做出来的，特此致谢：

- **[amll-dev/amll-ttml-db](https://github.com/amll-dev/amll-ttml-db)** —— 提供高质量的 TTML 歌词文件，本应用的「AMLL TTML 歌词源」就建立在这个库之上。感谢这个歌词库的作者与所有贡献者。
- **[chthollyphile/folia-major](https://github.com/chthollyphile/folia-major)** —— 提供离线逐字歌词方案，本应用的本地歌词接口与逐字合成思路参考了它，也是从这里了解到 AMLL TTML 歌词库。
- **[jimuzhe/tiez-clipboard](https://github.com/jimuzhe/tiez-clipboard)** —— 剪贴板功能的实现参考（采集类型、数据库结构、标签与预览交互），本应用的剪贴板页在此基础上按自己的形态重做。

## 许可

按 **[GNU Affero General Public License v3.0](LICENSE)**（AGPL-3.0）授权，是 **OSI 认可的开源协议**。

| | |
|---|---|
| ✅ 可以使用 | 个人、公司、商业项目都可以用，**不收费**、不需要授权 |
| ✅ 可以修改 | 可以随意改、私有化改造 |
| ✅ 可以分发 | 可以二次分发，允许收费（提供支持/打包服务） |
| 📌 必须开源 | **分发修改版时必须附上完整源码**，并同样以 AGPL-3.0 授权 |
| 📌 必须保留 | 版权声明与协议全文，修改过的文件要标注「已修改」及日期 |
| 📌 网络服务也要开源 | 改了它并作为**网络服务**给他人用时，必须向用户提供对应源码（AGPL 相比 GPL 的额外要求） |

Copyright (c) 2026 shanyue16 · <https://github.com/shanyue16/Tauriisland>

> 协议全文见仓库根目录的 [LICENSE](LICENSE)。

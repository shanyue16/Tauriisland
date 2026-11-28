# 微信 / 飞书 消息接入（Phase 0 结论 + 实施方案）

> 状态：**机制已验证（飞书弹窗 + OCR 全链路跑通），代码未开工**。本文替代口头交接，从这里接着做。

## 0. 已确认的飞书弹窗结构（2026-11-28 实测）

右侧屏幕右下角、`541×121`、`Chrome_WidgetWin_1`、无标题、存活约 10 秒。卡片里只有三块内容：

```
[头像 56×56]   用户994557        ← 第 1 行：会话 / 发件人
               [图片]            ← 第 2 行：消息正文（文字消息就是文字；图片消息是「[图片]」）
                          10:11  ← 右上角：时间 HH:mm
                               ×  ← 右上角关闭
```

- 正文**就是第 2 行**：用户发 `10-28-10-08` 这条文本时，第 2 行原样是 `10-28-10-08`；发图片时第 2 行是 `[图片]`。
- 窗口是**淡入**的（前 1~2 帧半透明、背景透出桌面），约 140–280ms 后才是实心卡片。**必须抓实心帧**，否则 OCR 会把桌面元素一起读进来。
- 抓帧实测：`popup-<hwnd>-0..5.png`，第 0~1 帧半透明（71KB/78KB），第 2 帧起实心（6.3KB），所以**取 300ms 之后的那一帧**即可。

### OCR 参数（实测精度）

| 处理方式 | 昵称行 | 正文行 |
|---|---|---|
| 整窗直接 OCR | `用户9` / `57`（断错） | 丢失 |
| 整窗放大 3× + autocontrast | `用户 99457`（少一位） | 丢失 |
| **裁文字列 + 灰度 + 放大 5~6×（LANCZOS）** | **`用 户 994557` ✓** | **`[ 图 片 ]` ✓** |

结论：**必须裁掉头像列、灰度、放大 5–6 倍**；识别结果里 CJK 之间会插空格，按行 `replace(" ", "")` 后再用。


| 应用 | UIA 读主窗口 | UIA 读弹窗 | 系统通知（wpndatabase） | 可行路线 |
|---|---|---|---|---|
| 微信 4.x | ✗ 只有 3 个节点 | 未知（未抓到独立弹窗窗口） | ✗ 只注册了 `WeixinShare`（分享到微信） | **像素 OCR**（兜底） |
| 飞书 | ✗ 6 层容器壳 | ✗ 弹窗只有 1 个空名字后代 | ✗ 未注册 handler | **像素 OCR**（主推） |

> atrium-desktop 的做法（读飞书弹窗 UIA / 读微信 `mmui::ChatSessionCell` 会话行）**在本机两个应用上都验证失败**：
> - 微信 raw view 从主窗口往下走只有 **3 个节点**（rawwalk 已用 `TreeWalker.RawViewWalker`，不是 Control 视图过滤问题）；
> - 飞书弹窗窗口确实存在（`Chrome_WidgetWin_1`、无标题、`541×121 @2003,1463` 屏右下角、存活约 10s），但对顶层窗口和 `Chrome_RenderWidgetHostHWND` 子窗口分别 `AutomationElement.FromHandle` 后 `FindAll(Descendants)` 都只有 1 个空名字后代 —— Chromium 的渲染器可访问性没开，UIA 拿不到文本。
> 结论：**这两个应用的文本只能从像素里拿**。

## 2. 已验证可用：Windows 自带 OCR

`Windows.Media.Ocr`（WinRT，离线，无需装任何东西）：

```
engine languages: zh-Hans-CN        # 系统已装简体中文识别包
```

拿 `Temp\settings-window.png`（800×640 界面截图）实测，识别结果按行输出，中文完整、控件标签基本正确（`设 置` / `外 观` / `圆 角 大 小` / `背 景 透 明 度` …）。

- PowerShell 验证脚本：`Temp\ocr-test.ps1`（**注意**：必须走 `InMemoryRandomAccessStream` + `DataWriter` 喂字节；`StorageFile.GetFileFromPathAsync` 在普通控制台宿主里会 `AggregateException`）。
- Rust 侧对应实现：`windows` crate 开 `Media_Ocr` + `Graphics_Imaging` + `Storage_Streams` + `Foundation`，`OcrEngine::TryCreateFromUserProfileLanguages()` → `OcrEngine::RecognizeAsync(&SoftwareBitmap)`；`SoftwareBitmap::CreateCopyFromBuffer` 可直接吃 GDI 抓到的 BGRA 缓冲，**不需要落 PNG**。
- 已知识别噪声：CJK 字符之间会被插空格（`外 观`），需要 `text.replace(" ", "")` 或按行合并后再去空格；纯图标标签（位置/快捷键/通知）会丢字。

## 3. 实施方案（明天照做）

### 3.1 抓取面（Rust，`src-tauri/src/chat/`）

```
chat/
  mod.rs        共享：ChatEvent { app: AppKind, chat: String, body: String, at: i64, hwnd: isize }
  feishu.rs     弹窗监视线程
  wechat.rs     弹窗监视线程（微信 4.x 是否也弹独立窗口待确认）
  capture.rs    BitBlt 抓屏 → BGRA → SoftwareBitmap
  ocr.rs        OcrEngine 单例 + recognize(bgra, w, h) -> Vec<String>
```

**飞书弹窗识别（已实测的判据）**：
- `EnumWindows` 过滤：`GetWindowThreadProcessId` == 飞书 pid、`IsWindowVisible`、`GetClassNameW` == `Chrome_WidgetWin_1`、`GetWindowRect` 宽高落在 `120..760 × 60..260`；
- 屏右下角优先（实测 `541×121 @2003,1463`，屏 2560×1600 → 右边距 16、下边距 16）；
- 弹出后**等 ~250ms 再抓**（内容有加载动画），`BitBlt` 抓该矩形（`SRCCOPY|CAPTUREBLT`，注意 **`BitBlt` 在 `gdi32.dll`，不是 `user32.dll`** —— 本次踩过）；
- OCR 行列表：第 1 行 = 会话/发件人，其余 = 正文（atrium 头注释同样口径）；
- 同 hwnd 只处理一次；弹窗消失后清状态。

**微信**：优先确认它是否也弹独立小窗（本次没抓到，因为没人给它发消息）；若没有，退一步只在主窗口可见时抓**左侧会话列表区域**做 OCR（更脆，需要先定位列表矩形）。

### 3.2 设置（`src/types/index.ts` + `src/stores/settings.ts` + 通知设置页）

```ts
notifyFeishu: boolean;   // 默认 false
notifyWeChat: boolean;   // 默认 false
```
- 两者**互相独立**（用户明确要求）；
- 关闭时不启动对应监视线程。

### 3.3 通知条目

- `source: "feishu" | "wechat"`（`NotificationSource` 已支持这两个值）；
- 头像：拿不到就用**应用图标**（用户明确同意）→ icon 字段填 exe 图标转 data URL；
- 点击弹窗 → `invoke("focus_chat_app", { app })`：找该 app 主窗口 → `ShowWindow(SW_RESTORE)` + `SetForegroundWindow`（`AllowSetForegroundWindow` / `SwitchToThisWindow` 兜底）。

## 4. 明天开工顺序

1. `ocr.rs` + `capture.rs`（独立单测：喂已知 PNG/位图，断言能识别出中文行）；
2. `feishu.rs` 弹窗监视 → 端到端跑一条真实通知（需要一个**别人发来的**飞书消息；自己给自己发不弹窗，已实测）；
3. 设置开关 + 图标兜底 + 点击唤起；
4. 微信：先确认有无独立弹窗；
5. 发版（`tauri.conf.json` 仍是 `26.10.1801`）。

## 5. 复用的现场脚本（都在 `Temp/`）

| 脚本 | 用途 |
|---|---|
| `popup-watch2.ps1` | 盯某 pid 的新弹窗，顶层 + render-widget 子窗口 UIA，并抓图存 `popup-<hwnd>.png` |
| `ocr-test.ps1` | Windows.Media.Ocr 识别任意 PNG（已验证 zh-Hans-CN 可用） |
| `wechat-rows.ps1` | 微信主窗口 raw view 深度遍历（实测 3 节点） |
| `uia-probe.ps1` / `uia-warm.ps1` / `uia-poke.ps1` | UIA 树 dump / 预热 / `WM_GETOBJECT` 刺激 |
| `win-dump.ps1` | 枚举全部可见顶层窗口（hwnd/pid/class/title） |
| `ghost-probe.ps1` | 合成 ghost 窗口验证全屏误判修复 |

## 6. 踩坑清单

- **PS 5.1 无 BOM 时按 ANSI 解析**：脚本源码里出现中文 → 语法错。所有探针脚本必须纯 ASCII，中文用 `[char]0x..` 拼。
- `param($Pid)` 与自动变量 `$PID` 冲突 → `Cannot overwrite variable Pid`，改 `$TargetPid`。
- `Add-Type -MemberDefinition` 里用 `StringBuilder` 要 `-UsingNamespace System.Text`。
- `BitBlt`/`CreateCompatibleBitmap`/`PrintWindow` 分属 `gdi32.dll` / `user32.dll`，写错只报 `EntryPointNotFoundException`。
- `[void](函数调用)` 会把函数里 `Write-Output` 的全部输出吞掉（本次直接导致 UIA dump 一行都没进日志）。
- 分层（layered）Chromium 窗口 `PrintWindow` 常抓黑；**从屏幕 DC 抓该矩形**更可靠（弹窗是置顶的）。

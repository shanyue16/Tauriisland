# 交接：微信 / 飞书消息接入 —— 从 OCR 退回 UIA（Atrium 式）

> 状态：**代码已归零，等待 UIA 探针取证**。
> 仓库 `E:\Project\Tauriisland`，HEAD = `ac0d4c0`（`docs(chat): 飞书弹窗结构已实测确认…`），工作区干净。
> 上一版 OCR 实现的全部改动保存在 `git stash@{0}`，随时可 `git stash pop` 取回，**不需要重写**。

---

## 1. 为什么推倒重来

上一版用「`PrintWindow` 截图 + `Windows.Media.Ocr`」读微信会话列表、读飞书弹窗。实测暴露四个问题（用户 2026-11-28 反馈）：

| 问题 | 现象 | OCR 方案的死因 |
|---|---|---|
| 读不到自己的新消息 | 别人发给用户的消息，岛里不弹卡 | 像素里没有"未读数变化"这个信号，只能靠摘要文本比对 |
| 切换列表误判为新消息 | 换会话、列表滚动 → 误报 | 摘要/行位置变化被当成新消息 |
| 文字乱码 | `晊恦` → `诠恫`，emoji 昵称变 `卩0艹呀、（．．` | OCR 对手写体/生僻字/emoji 无能为力 |
| 不查看就反复提醒 | 同一条消息隔一会儿又弹 | 窗口重绘导致差集抖动 |

用户另外确认：**Atrium（`D:\Program Files\Atrium\Atrium.exe`）在本机能正常显示微信消息卡片**（含会话名与正文），源码在 `E:\GIt\atrium-desktop`。所以问题不是"UIA 走不通"，而是**我们的 UIA 查询方式不对**。

---

## 2. 之前那次"UIA 不通"的结论是错的

Phase 0 时用 PowerShell 做的是：

```powershell
$root = [AutomationElement]::FromHandle($hwnd)
$all  = $root.FindAll([TreeScope]::Descendants, [Condition]::TrueCondition)   # ← 无条件、无缓存
# 微信：2 个节点（Pane Weixin / Pane MMUIRenderSubWindowHW）
# 飞书弹窗：1 个节点（Intermediate D3D Window）
```

据此写下"UIA 两条路都走不通，改用 OCR"（提交 `fecf659`）。**这个结论是查询方式造成的假阴性。**

---

## 3. Atrium 的真实机制（源码实证）

### 3.1 微信：带条件 + 带缓存的 `FindAllBuildCache`

`native/core/shell/wechat_source.cpp:669-690`：

```cpp
winrt::com_ptr<IUIAutomationCondition> cells;
winrt::com_ptr<IUIAutomationCacheRequest> cache;
VARIANT v{}; v.vt = VT_BSTR;
v.bstrVal = SysAllocString(L"mmui::ChatSessionCell");          // 只找这一种类名
u->CreatePropertyCondition(UIA_ClassNamePropertyId, v, cells.put());
CreateRawCache(u, {UIA_AutomationIdPropertyId, UIA_NamePropertyId, UIA_ValueValuePropertyId,
                   UIA_HelpTextPropertyId, UIA_ItemStatusPropertyId}, cache, true);
```

`native/core/shell/wechat_source.cpp:353-362`：

```cpp
if (FAILED(uia->ElementFromHandle(h, root.put())) || !root ||
    FAILED(root->FindAllBuildCache(TreeScope_Descendants, cells, cache, all.put())) || !all)
    return false;
```

`native/core/shell/uia_client.h:222-238`：

```cpp
cache->AddProperty(property);
cache->put_TreeScope(TreeScope_Element);
cache->put_AutomationElementMode(AutomationElementMode_None);   // 只读缓存，不持有活元素
```

客户端创建（`uia_client.h:249-251`）：先 `CUIAutomation8`，失败回退 `CUIAutomation`。

### 3.2 微信窗口的挑选：**不看可见性**

`wechat_source.cpp:195-214` 的 `ShouldReadWeChatWindow` 只判：同 pid、无 owner、非 `WS_EX_TOOLWINDOW`、`IsWindowEnabled`、类名含 `QWindowIcon`、`!IsHungAppWindow`。注释原文：

> `// WeChat's top-level Qt main windows (shown, minimised, or hidden in the tray).`

即**托盘态的窗口照样读** —— 这是"收进托盘仍能拿到内容"的真因；像素方案做不到。

### 3.3 托盘态续读：HeldRow + BuildUpdatedCache

`wechat_source.cpp:392-410`：首次读到的每个 cell 存成 `HeldRow { element, failures }`；窗口藏起来后对 held 元素调 `BuildUpdatedCache(cache, &fresh)` 取一份新缓存，`UIA_E_ELEMENTNOTAVAILABLE` 或连续 3 次失败才丢弃该行。→ 窗口不可见时仍能刷新到新消息。

### 3.4 行文本解析

`ReadRow`（`wechat_source.cpp:300-350`）读缓存属性：`CachedName` 是**多行文本**——第 1 行会话名、`[N条]` 未读数、摘要、时间、`消息免打扰` 混在行内；`CachedValue`/`CachedHelpText` 作兜底；`CachedItemStatus` 含 `免打扰`/`mute` 视为免打扰（是单元格状态，不是消息正文）。`ParseWeChatRow` 负责拆行，`ParseUnreadPrefix` 支持 `[有人@我][3条]` 这种双前缀。

### 3.5 为什么"切换列表"不会误报：WeChatBusyState

`wechat_source.cpp:156-193` 的 `QueryWeChatBusyState` 返回四态：

| 状态 | 判定 | Atrium 的处置 |
|---|---|---|
| `Dialog` | 有 `#32770` 模态框 / owner 被禁用 / `WS_EX_DLGMODALFRAME` | 不读、不报 |
| `ForegroundShown` | 前台窗口就是微信主窗口 | **静默同步**摘要，抑制所有提醒 |
| `Foreground` | 前台是微信的其他窗口 | 抑制 |
| `None` | 都不满足 | 正常判定新消息 |

`UpdateUnread(...)`（`wechat_source.cpp:660-666`）只在**未读数上升**时发卡；`ForegroundShown` 下走 `syncOnly` 分支。

### 3.6 飞书：同一套 UIA 缓存手法读弹窗

`feishu_source.cpp`：`Chrome_WidgetWin_1`、**无标题**、可见、非最小化、宽 160–520 DIP、高 40–260 DIP、**离工作区右边缘 ≤48 DIP 且离上下边 ≤48 DIP**；取 `UIA_TextControlTypeId` 后代（最多 16 段）的 `Name`，第 1 段=会话/发件人、其余拼正文；`hwnd → 文本` 去重；新弹窗先做一次 200 ms 的 settling 补读；对账 5 s。

> 注意：`feishu_source.cpp` 里**没有任何"关闭横幅"分支** —— 关掉横幅后 Atrium 也只监测到"有新消息"，拿不到内容。这与用户描述一致。

---

## 4. 探针（已写好，等目标在线）

工具：`E:\Project\Tauriisland\Temp\uia-probe-atrium.ps1`（纯 ASCII，PS 5.1 可直接跑）

```powershell
# 微信：枚举所有 QWindowIcon 窗口（含托盘态）→ 带条件+缓存查 ChatSessionCell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File Temp\uia-probe-atrium.ps1 -App wechat
# 飞书：抓当前角落弹窗（Atrium 的几何条件）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File Temp\uia-probe-atrium.ps1 -App feishu
# 技术验证用：飞书主窗口（cached find 与 plain find 对比、raw 子节点数）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File Temp\uia-probe-atrium.ps1 -App feishu-main
```

脚本做的事（与 Atrium 对齐）：

1. `EnumWindows` 收集**全部**顶层窗口（不过滤可见性），带 pid / 类名 / 尺寸 / owner；
2. `CacheRequest`：`Name`、`ClassName`、`AutomationId`、`HelpText`、`ItemStatus`，`TreeScope = Element`，`AutomationElementMode = None`；
3. `PropertyCondition(ClassNameProperty, "mmui::ChatSessionCell")` → `FindAll(Descendants, cond, cache)`（.NET 这个重载即 `FindAllBuildCache`）；
4. 同时做一次 `ControlType == Text` 的缓存查询（飞书弹窗用）与 raw 一级子节点计数作对照。

**当前运行结果（2026-11-28 12:15）**：微信进程 0 个、飞书主窗口已关到托盘（只剩 0×0 的 `Chrome_WidgetWin_0`）→ 无目标可测，输出 `Weixin not running` / `main candidates: 0`。

**取证清单（下次目标在线时逐条记录）**：

- [ ] 微信主窗口可见时：`ChatSessionCell count` 是否 > 0；任取 3 行打印 `id/status/name`
- [ ] 微信关到托盘后：同样查询是否仍 > 0（验证 3.2）
- [ ] 微信窗口最小化时：同上
- [ ] 飞书真消息弹窗出现时：`Text count` 与各段文本（验证 3.6）
- [ ] 对照组：同一 window 用旧的 `FindAll(TrueCondition)` 再查一次，把两次结果一起记下来，作为"为什么之前误判"的书面证据

---

## 5. 落地计划（UIA 版，待探针通过后开工）

### 5.1 依赖

`src-tauri/Cargo.toml` 的 `windows` crate 当前 feature 集（`Media_Control`、`Media`、`Foundation`、`Foundation_Collections`、`Storage_Streams`、`Win32_Foundation`、`Win32_System_Com`、`Win32_System_Threading`、`Win32_Security`、`Win32_UI_Shell`、`Win32_UI_WindowsAndMessaging`、`Win32_Graphics_Dwm`、`Win32_Graphics_Gdi`、`Win32_UI_Input_KeyboardAndMouse`、`implement`）需要再加：

- `UI_UIAutomation`（`IUIAutomation` / `IUIAutomation8`、`IUIAutomationCacheRequest`、`IUIAutomationCondition`、`TreeScope_*`、`AutomationElementMode_None`）
- `UI_UIAutomationClient`（`CUIAutomation8` / `CUIAutomation` 的 CLSID）
- `Win32_System_Com`（已有）

> 具体 feature 名以 `cargo check` 报错为准；`windows` 0.58 里 UIA 接口在 `windows::UI::UIAutomation`，`UIA_*PropertyId` 常量在 `windows::Win32::UI::Accessibility`。

### 5.2 模块

```
src-tauri/src/chat/
├─ mod.rs          spawn_all / set_enabled（沿用现有命令名 set_chat_watch）
├─ uia.rs          CUIAutomation8 → 回退 CUIAutomation；CreateRawCache(5 属性, Element, None)
├─ wechat.rs       ShouldReadWeChatWindow + WeChatWindows + FindAllBuildCache(ChatSessionCell)
│                  + ParseWeChatRow + UpdateUnread（未读数上升才发）+ HeldRow/BuildUpdatedCache
│                  + QueryWeChatBusyState（Dialog/ForegroundShown/Foreground/None）
└─ feishu.rs       角落弹窗几何过滤 + FindAllBuildCache(Text) + hwnd→文本去重 + settling 补读
```

线程模型：每个 reader 独占一个 `std::thread`，各自 `CoInitializeEx(COINIT_MULTITHREADED)`；跨进程 UIA 调用只在自己的线程里跑；**不要**在 Tauri 主线程或 `spawn_blocking` 里做树遍历（可能阻塞几百毫秒）。

### 5.3 推送

复用现有 `http_bridge::push_external(app, id_base, item, ttl)`（`src-tauri/src/http_bridge.rs`）：

- 微信 `id_base = -(1i64 << 40)`，飞书 `-(2i64 << 40)`（`notifications.rs` 的 id 空间表已定义）
- `item`: `app_id = "wechat" / "feishu"`、`app_name = "微信" / "飞书"`、`kind = "chat"`、`source = "wechat" / "feishu"`、`icon = icons::wechat()/feishu()`
- 图标素材（256×256 PNG）上一版已从 `D:\Program Files\Feishu\icon.ico` 与 `Weixin.exe` 提取，产物在 `git stash@{0}` 的 `src/assets/chat/`，可用 `git show stash@{0}:src/assets/chat/wechat.png` 取回，或按 `Temp\extract-icon.ps1`（`PrivateExtractIcons` + `Icon::FromHandle`）重新生成。

### 5.4 判定规则（照抄 Atrium，不要自创）

1. **首次读只建基线**，不发卡；
2. 只有 `unread` 从 `prev → prev+n`（n>0）才发卡；`[99+]` 之类靠摘要变化兜底；
3. `WeChatBusyState != None` 时抑制提醒（但照常更新基线）；
4. 免打扰行（`ItemStatus` 含 `免打扰`/`mute`）不发卡；
5. 折叠行（`折叠的群聊`/`折叠置顶聊天`）跳过；
6. 公众号行可选屏蔽（Atrium 有 `wechatBlockOfficial`）。

### 5.5 设置与前端（上一版已验证可用，可原样重做）

- `Settings.notifyFeishu` / `notifyWeChat`（**各自独立**，用户硬要求），默认 `true`；
- `src/App.tsx` 的 `useChatWatchSync()`：`settingsReady.then(apply)` + `useSettings.subscribe(apply)`，`invoke("set_chat_watch", { kind, enabled })`；
- 设置页「通知 → 聊天应用（飞书 / 微信）」两个开关 + 说明文案。

---

## 6. 验收矩阵

| # | 场景 | 期望 |
|---|---|---|
| 1 | 微信窗口可见，同事发消息 | 岛内弹带微信图标的卡，昵称/正文与真实一致，**无乱码** |
| 2 | 微信关到托盘后再来消息 | 仍能弹卡（HeldRow + BuildUpdatedCache） |
| 3 | 微信窗口最小化 | 仍能弹卡 |
| 4 | 在微信里切换会话 / 滚动列表 | **不弹**任何卡 |
| 5 | 消息不点开，等 30 分钟 | 不重复提醒 |
| 6 | 飞书开横幅，同事发消息 | 弹卡：昵称 + 正文（含 `[图片]` 之类占位） |
| 7 | 飞书关横幅，同事发消息 | 只报"有新消息"，不报内容（与 Atrium 同等下限） |
| 8 | 鼠标悬停飞书托盘图标 / 状态栏弹出 | **不弹** |
| 9 | 托盘右键 → 设置 | 设置窗口正常打开（已有功能，回归测） |

---

## 7. 已知风险 / 未验证

1. **本机微信 4.2.0.53 是否真的暴露 `mmui::ChatSessionCell`** —— 全靠第 4 节的探针取证；若探针拿到 0 行，等于本机这条路也不通，需要换招（例如让用户改用 Atrium 自身的 IPC，或接受 OCR + 只报"有新消息"）。
2. **飞书弹窗 UIA 文本**同理：之前 plain find 拿到 1 个节点，cached find 是否拿到 Text 段，待弹窗出现时验证。
3. `AutomationElementMode_None` 下所有属性必须走 `Cached`，一旦误用 `Current` 会抛异常/性能暴跌。
4. 微信重启后 `HeldRow` 全部失效，需要重新 `FindAll` 建基线（Atrium 用 `UIA_E_ELEMENTNOTAVAILABLE` + 3 次失败阈值处理）。
5. `QWindowIcon` 窗口在托盘态可能被销毁（不是隐藏）：若 `EnumWindows` 不再列出它，`HeldRow` 是唯一数据源，且无法感知"关窗期间"的新消息。

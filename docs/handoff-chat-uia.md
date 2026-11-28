# 交接：微信 / 飞书消息接入 —— 从 OCR 退回 UIA（Atrium 式）

> 状态：**探针已取证通过（2026-11-28 实测，见第 8 节）——机制成立，代码仍未开工**。
> 仓库 `E:\Project\Tauriisland`；最近一次改动见 `git log -- docs/handoff-chat-uia.md`（提交信息形如「docs(chat): UIA 取证通过…」）。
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

## 4. 探针（已写好；2026-11-28 已取证，见第 8 节）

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

## 5. 落地计划（UIA 版；按第 8 节的实测修订执行）

### 5.1 依赖

`src-tauri/Cargo.toml` 的 `windows` crate 当前 feature 集（`Media_Control`、`Media`、`Foundation`、`Foundation_Collections`、`Storage_Streams`、`Win32_Foundation`、`Win32_System_Com`、`Win32_System_Threading`、`Win32_Security`、`Win32_UI_Shell`、`Win32_UI_WindowsAndMessaging`、`Win32_Graphics_Dwm`、`Win32_Graphics_Gdi`、`Win32_UI_Input_KeyboardAndMouse`、`implement`）需要再加：

- `Win32_UI_Accessibility`（**唯一需要新增的 feature**）：UIA 的 COM 接口全在 `windows::Win32::UI::Accessibility` —— `CUIAutomation` / `CUIAutomation8`（CLSID）、`IUIAutomation`、`IUIAutomationElement`、`IUIAutomationCacheRequest`、`IUIAutomationCondition`、`TreeScope_*`、`AutomationElementMode_None`、`UIA_*PropertyId`
- ~~`UI_UIAutomationClient`~~ —— **该 feature 在 `windows` 0.58 里不存在**（`UI_UIAutomation` 是 WinRT 的 `Windows.UI.UIAutomation`，也不要加）
- `Win32_System_Com`（已有）

> **已实测核对（2026-11-28）**：正确 feature 是 `Win32_UI_Accessibility`，已加进 `src-tauri/Cargo.toml`；setter 是 `SetTreeScope` / `SetAutomationElementMode`（不是 `put_*`），`IUIAutomationElementArray::Length()` 是 `unsafe`。详见第 8 节。

### 5.2 模块

```
src-tauri/src/chat/
├─ mod.rs          spawn_all / set_enabled（沿用现有命令名 set_chat_watch）
├─ uia.rs          CUIAutomation8 → 回退 CUIAutomation；CreateRawCache(2 属性 {Name,AutomationId}, Element, None)
├─ wechat.rs       ShouldReadWeChatWindow + WeChatWindows + FindAllBuildCache(ChatSessionCell)
│                  + ParseWeChatRow + UpdateUnread（未读数上升才发）+ HeldRow/BuildUpdatedCache
│                  + QueryWeChatBusyState（Dialog/ForegroundShown/Foreground/None）
└─ feishu.rs       角落弹窗几何过滤 + FindAllBuildCache(Text) + hwnd→文本去重 + settling 补读
```

线程模型：每个 reader 独占一个 `std::thread`，各自 `CoInitializeEx(COINIT_MULTITHREADED)`；跨进程 UIA 调用只在自己的线程里跑；**不要**在 Tauri 主线程或 `spawn_blocking` 里做树遍历（可能阻塞几百毫秒）。

### 5.3 推送

`http_bridge::push_external(app, id_base, item, ttl)` —— **注意：`src-tauri/src/http_bridge.rs` 当前没有这个函数**，它只在 `git stash@{0}` 里（`http_bridge.rs +39` 行）。开工先 `git stash show -p "stash@{0}" -- src-tauri/src/http_bridge.rs` 取回或重写：

- 微信 `id_base = -(1i64 << 40)`，飞书 `-(2i64 << 40)`（`notifications.rs` 的 id 空间表已定义）
- `item`: `app_id = "wechat" / "feishu"`、`app_name = "微信" / "飞书"`、`kind = "chat"`、`source = "wechat" / "feishu"`、`icon = icons::wechat()/feishu()`
- 图标素材（256×256 PNG）上一版已从 `D:\Program Files\Feishu\icon.ico` 与 `Weixin.exe` 提取，产物在 `git stash@{0}` 的 `src/assets/chat/`，可用 `git show stash@{0}:src/assets/chat/wechat.png` 取回，或按 `Temp\extract-icon.ps1`（`PrivateExtractIcons` + `Icon::FromHandle`）重新生成。

### 5.4 判定规则（照抄 Atrium，不要自创）

1. **首次读只建基线**，不发卡；
2. 只有 `unread` 从 `prev → prev+n`（n>0）才发卡；`[99+]` 之类靠摘要变化兜底；
3. `WeChatBusyState != None` 时抑制提醒（但照常更新基线）；
4. 免打扰行不发卡 —— **实测：token 是 `Name` 末尾的 `消息免打扰`，`ItemStatus` 恒为空**（见第 8 节）；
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

1. ~~本机微信 4.2.0.53 是否真的暴露 `mmui::ChatSessionCell`~~ —— **已实测消除（11 行，见第 8 节）**。原记为：若探针拿到 0 行，等于本机这条路也不通，需要换招（例如让用户改用 Atrium 自身的 IPC，或接受 OCR + 只报"有新消息"）。
2. **飞书弹窗 UIA 文本**仍未验证（当前没有弹窗实例在线）；但主窗口树已确认可读（285 节点 / 88 段 Text，见第 8 节），可作兜底路径。
3. `AutomationElementMode_None` 下所有属性必须走 `Cached`，一旦误用 `Current` 会抛异常/性能暴跌。
4. 微信重启后 `HeldRow` 全部失效，需要重新 `FindAll` 建基线（Atrium 用 `UIA_E_ELEMENTNOTAVAILABLE` + 3 次失败阈值处理）。
5. `QWindowIcon` 窗口在托盘态可能被销毁（不是隐藏）：若 `EnumWindows` 不再列出它，`HeldRow` 是唯一数据源，且无法感知"关窗期间"的新消息。

---

## 8. 本机实测（2026-11-28）与规格修订

> 结论：**机制成立，第 7 节风险 1 消除**。以下数字全部来自本机实测，不是推测。

### 8.1 取证方法（含一个必须记住的坑）

探针：`Temp\uia-spike\`（独立最小 crate，`windows = "0.58"`，源码 `src\main.rs`，产物 `target\debug\uia_probe.exe`）。
用法：无参 = 自动找「标题含微信的 QWindowIcon 窗口」+「标题为飞书的 Chrome_WidgetWin_1」并 dump；`--all` = 只列窗口清单；`0x20B80` = 指定 hwnd。

**必须在普通终端里跑，不能在 DSH 沙箱里跑。** 实测对照：

| 运行环境 | 微信 `FindAll(Descendants)` | 桌面 root descendants |
|---|---|---|
| DSH 沙箱（Low 完整性） | **0** | 0 |
| DSH 沙箱强提 danger-full-access（Medium） | **0** | 0 |
| 用户普通终端（Medium，无沙箱） | **175** | **1218** |

原因是 UIPI：**低完整性客户端只能看到 HWND 代理层，看不到 provider 树**；沙箱即便提到 Medium 也另行掐断了 UIA 的跨进程树遍历。
→ 由此解释掉历史上所有"UIA 走不通"的结论：第 2 节那 2 个节点、以及"飞书只有 6 层容器壳"（`WM_GETOBJECT` 返回 0），**都是低完整性伪影**。
→ 落地实现里不要再受此影响（Tauriisland 是 Medium 普通应用，没有这层限制）；但**任何后续 UIA 调试验证都必须放到应用进程内或普通终端**。

### 8.2 微信：`mmui::ChatSessionCell` 取数成立

窗口：`hwnd=134016`、`pid=23788`、`Qt51514QWindowIcon`、`1007x679`、标题「微信」，微信版本 **4.2.0.53**（`C:\Program Files\Programs\Tencent\Weixin`）。

| 指标 | 实测 |
|---|---|
| `FindAll(Descendants, TrueCondition)` | **175** 节点 / 13 ms |
| 缓存 census | 175 |
| `mmui::ChatSessionCell`（带条件 + 缓存） | **11 行 / 11 ms** |
| 校验 `ZZZNoSuchClassAtAll`（必须为 0） | **0** ✓ |
| 备选类名 `ChatSessionCell` / `mmui::SessionCell` / `ChatSession` | 0 / 0 / 0（只用 `mmui::ChatSessionCell`） |

11 行原文（保留空格，`autoid` 是 `session_item_<会话名>`）：

```
[0] autoid=[session_item_文件传输助手]        name=[文件传输助手 已置顶 [文件] 孙.docx 星期三 ]
[1] autoid=[session_item_B240120班级群]        name=[B240120班级群 ᥫᩣ是曼曼呀～（班长 王静茹）: 这个表格下午15:30结束，符合条件的同学及时填写 12:38 ]
[2] autoid=[session_item_公众号]              name=[公众号 [12条] 次元小镇: 兄弟萌，周六快乐！！！来点个赞证明你没上班(课)！ 12:04 ]
[3] autoid=[session_item_资源汇交流群1⃣️5]     name=[资源汇交流群1⃣️5 [4条] 清喜官网：sucaizy.com: [图片]  12:03 消息免打扰 ]
[4] autoid=[session_item_小c羊毛通知群16]       name=[小c羊毛通知群16 小c⁶: 6.9霸王茶姬 黔野山月亮 mp://OzZcXH1MgDIAY0o —— 不用自动退，可囤 11:33 消息免打扰 ]
[5] autoid=[session_item_steam精英工作室]      name=[steam精英工作室 「霸王龙徐亚南」: [动画表情]  10:43 消息免打扰 ]
[6] autoid=[session_item_铭一 3楼旭宁自选菜🧧]  name=[铭一 3楼旭宁自选菜🧧 旭宁自选菜唐姐: [视频]  10:18 ]
[7] autoid=[session_item_智慧洛理]             name=[智慧洛理 【消息】洛理小助: 认证动态验证码:246717 昨天 22:27 消息免打扰 ]
[8] autoid=[session_item_ᥫᩣ是曼曼呀～（班长 王静茹）] name=[ᥫᩣ是曼曼呀～（班长 王静茹） ok 昨天 22:20 ]
[9] autoid=[session_item_服务号]              name=[服务号 招商银行信用卡: 招行信用卡4重服务权益，用卡体验丝滑升级 昨天 11:41 ]
[10] autoid=[session_item_2024级材料类、焊接家长群洛阳理] name=[2024级材料类、焊接家长群洛阳理 吉凯鹏妈妈: 我是吉凯鹏B24011526的妈妈，已知晓… 昨天 11:39 ]
```

`ItemStatus` / `Value` / `HelpText` **11 行全空** —— 所有信号都在 `Name` 里。

### 8.3 飞书：主窗口的树其实是完整的（推翻旧结论）

窗口：`hwnd=658868`、`pid=30816`、`Chrome_WidgetWin_1`、`1061x751`，飞书版本 **8.9.4**（`D:\Program Files\Feishu`）。

| 指标 | 实测 |
|---|---|
| `FindAll(Descendants, TrueCondition)` | **285** 节点 / 35 ms |
| `Text` 后代 | **88 段**（会话名、正文、时间都在） |
| 类名样本 | `SideBar`、`SearchButton`、`AvatarButton`、`GroupTabButton`、`CreationButton`、`RootView`、`MultiWebView`、`ScrollView::Viewport`、以及 **`NewMessageContextMenuTrigger … message-section-chat` × 15**（消息气泡） |

→ 旧结论「飞书主窗口只有 6 层容器壳、可访问性树未生成」**是低完整性伪影**。
→ 飞书因此有两条路：**主窗口（可立刻验证、数据最全）** 与 **角落弹窗（更符合"不打扰"，但当前没有弹窗实例在线，仍未验证）**。实施时主窗口做主力、弹窗做增量。
→ 主窗口 285 节点遍历 35 ms，按 1 s 轮询完全够用；但需节流（见 8.5）。

### 8.4 规格修订（照原文写会出错的地方）

| # | 原文 | 实测结论 |
|---|---|---|
| 1 | §5.1 `UI_UIAutomation` / `UI_UIAutomationClient` | 应为 **`Win32_UI_Accessibility`**（UIA COM 接口在 `windows::Win32::UI::Accessibility`）。`UI_UIAutomationClient` 在 0.58 不存在。已加进 `Cargo.toml` |
| 2 | §5.3 复用现有 `push_external` | `http_bridge.rs` **当前没有**该函数，只在 `git stash@{0}` 里（+39 行） |
| 3 | §3.1/§5.2 缓存 5 个属性 | 实际只需要 **`{UIA_NamePropertyId, UIA_AutomationIdPropertyId}`** 两个；`ItemStatus`/`Value`/`HelpText` 恒空 |
| 4 | §5.4-4 免打扰看 `ItemStatus` | 免打扰是 `Name` **末尾**的 `消息免打扰` 字面 token |
| 5 | §3.4 行文本只有「会话名/未读/摘要/时间」 | 还有 **`已置顶`** token（`文件传输助手 已置顶 …`），位置在会话名之后、未读之前 |
| 6 | — | 时间 token 至少三种：`12:38`、`昨天 22:27`、`星期三`；摘要里会出现 `[图片]`/`[视频]`/`[动画表情]` 占位符 |
| 7 | — | `公众号`/`服务号` 是聚合体，未读会出现 `[12条]` 这种大数 → **"首读只建基线"不是优化，是首读不误报的唯一保障** |

`ParseWeChatRow` 的实现约束（由 3/4/5/6 得出）：**不要按空格切分**——会话名和摘要里都有空格、emoji、全角标点。用「已知 token 锚点」解析：
1. 尾部剥 `消息免打扰`（若有）；
2. 尾部匹配时间正则 `/(\d{1,2}:\d{2}|昨天 \d{1,2}:\d{2}|星期[一二三四五六日天]|\d{1,2}月\d{1,2}日|\d{4}\/\d{1,2}\/\d{1,2})$/`，剥掉；
3. 会话名之后若紧跟 `已置顶`，剥掉并置 `pinned=true`；
4. 会话名之后若匹配 `\[(\d+条|有人@我|99\+)\]`（可重复），解析为未读，余下即摘要；
5. 会话名取「`session_item_` 之后的 autoid」作为权威值（emoji/空格都不会丢），`Name` 里的名字只作展示校验 —— 注意 autoid 可能被截断（`[10]` 的 autoid 就比 name 短了一截），所以**两者都要留，autoid 优先、name 兜底**。

### 8.5 修订后的实施顺序

**Phase 1 · UIA 层（半天）**
- `chat/uia.rs`：每 reader 独占 `std::thread` + `CoInitializeEx(COINIT_MULTITHREADED)`；`CUIAutomation8` → `CUIAutomation` 回退
- `CreateCacheRequest` 只取 `{Name, AutomationId}`，`SetTreeScope(TreeScope_Element)`，`SetAutomationElementMode(AutomationElementMode_None)`，`FindAllBuildCache(TreeScope_Descendants, …)`
- 窗口枚举一律 `EnumWindows`；元素一律 `ElementFromHandle`；**禁止 `GetRootElement().FindAll(…）`**（实测 9552 ms）
- `ElementFromHandle` 拿到的元素 `CurrentClassName` 会失败（实测两窗口都是 `<err>`）→ 类名/标题只信 `EnumWindows` 的结果
- 把探针能力保留为 app 内 debug 命令（`chat_probe`），后续现场取证不再依赖 Temp 里的独立 crate

**Phase 2 · 微信（1 天）** `chat/wechat.rs`
`ShouldReadWeChatWindow`（不看可见性）→ `FindAllBuildCache(mmui::ChatSessionCell)` → `ParseWeChatRow`（按 8.4 的五步）→ `UpdateUnread`（仅上升发卡）→ `HeldRow` 续读 → `QueryWeChatBusyState` 四态。

**Phase 3 · 飞书（1 天）** `chat/feishu.rs`
先做主窗口路径：定位 `message-section-chat` 消息气泡 → 取 `Text` 段 → 与上次快照对比得增量；稳定后再补角落弹窗路径（几何判据照 §3.6，等出现弹窗实例再验）。

**Phase 4 · 接入（半天）**
`push_external`（从 stash 取回）、id 空间、`set_chat_watch`、设置项、前端 `useChatWatchSync`。

**轮询节奏（用户 2026-11-28 定）**：**1 s / 次**，对通知提醒足够。
实测成本：微信一次 `FindAllBuildCache` 11 ms、飞书主窗口一次遍历 35 ms → 1 s 轮询下 CPU 占用可忽略；两次遍历之间加 ≥200 ms 间隔，且同一 reader 串行（不要并发遍历同一窗口）。

### 8.6 风险更新

| # | 原风险 | 现状 |
|---|---|---|
| 1 | 微信不暴露 `ChatSessionCell` | **消除**（11 行实测） |
| 2 | 飞书弹窗文本拿不到 | 部分：主窗口已可读，弹窗仍待实例 |
| 3 | `AutomationElementMode_None` 下误用 `Current` | 不变，仍需纪律 |
| 4 | 微信重启后 `HeldRow` 失效 | 不变（`UIA_E_ELEMENTNOTAVAILABLE` + 3 次失败阈值） |
| 5 | 托盘态窗口被销毁 | 不变 |
| 6 | **新增**：解析按空格切分导致昵称/摘要错位 | 已用「token 锚点 + 尾部时间正则」规避，需按 11 条真实样本写单测 |
| 7 | **新增**：在沙箱内跑 UIA 调试会得到全 0 的假阴性 | 已记录于 8.1，后续一律在应用进程内或普通终端验证 |

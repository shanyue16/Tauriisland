//! UIA（Windows UI Automation）客户端 —— 微信 / 飞书读取的底座。
//!
//! 这里用的是 **原始 COM 接口**（`IUIAutomation`），不是 `System.Windows.Automation`
//! 那层托管封装：实测托管封装在 `AutomationElementMode_None` 下「条件 + 缓存」的组合
//! 会给出无意义的计数（任何类名都返回 1，连不可能存在的类名也是 1），结果是假证据。
//!
//! 三条硬规矩（都是实测踩出来的，别再犯）：
//!
//! 1. **每个 reader 独占一个 `std::thread` + `CoInitializeEx(COINIT_MULTITHREADED)`**。
//!    跨进程 UIA 树遍历一次要 10~40 ms，放主线程或 `spawn_blocking` 里会把 UI 拖住。
//! 2. **禁止 `GetRootElement().FindAll(...)`** —— 实测 1218 个后代要 9552 ms。
//!    窗口一律 `EnumWindows` 找，元素一律 `ElementFromHandle` 拿，遍历只遍历该窗口子树。
//! 3. **类名 / 标题只信 `EnumWindows` 的结果**：`ElementFromHandle` 返回的元素
//!    `CurrentClassName()` 会失败（微信和飞书实测都拿到 `<err>`），别拿它做判断。
//! 4. **UIA 客户端进程内串行**：两个线程同时初始化客户端会拿到
//!    `E_FAIL (0x80004005)`（"未指定的错误"），一律走 `on_uia_thread`（内部有全局锁）。
//!
//! 还有一条与代码无关、但会让人误判的：**低完整性（Low IL）进程只看得到 HWND 代理层**，
//! 在这种进程里对微信做 `FindAll(Descendants)` 只返回 2 个节点，看起来像"UIA 不通"。
//! 本应用是正常用户态进程（Medium），不受影响；但独立探针一定要在普通终端里跑。

use std::cell::RefCell;
use std::sync::Mutex;
use std::time::Instant;

use windows::core::VARIANT;
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT, TRUE};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    AutomationElementMode_None, CUIAutomation, CUIAutomation8, IUIAutomation,
    IUIAutomationCacheRequest, IUIAutomationCondition, IUIAutomationElement, TreeScope_Descendants,
    TreeScope_Element, UIA_AutomationIdPropertyId, UIA_ClassNamePropertyId,
    UIA_ControlTypePropertyId, UIA_E_ELEMENTNOTAVAILABLE, UIA_HelpTextPropertyId,
    UIA_ItemStatusPropertyId, UIA_NamePropertyId, UIA_PROPERTY_ID, UIA_TextControlTypeId,
    UIA_ValueValuePropertyId,
};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetWindow, GetWindowLongW, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsHungAppWindow, IsIconic, IsWindowVisible, GWL_EXSTYLE, GW_OWNER,
    WS_EX_TOOLWINDOW,
};

// ── 窗口枚举 ────────────────────────────────────────────────

/// 一个顶层窗口的静态信息（全部来自 `EnumWindows`，不经过 UIA）。
#[derive(Clone, Debug, serde::Serialize)]
pub struct WindowInfo {
    pub hwnd: i64,
    pub pid: u32,
    pub class_name: String,
    pub title: String,
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
    pub visible: bool,
    pub minimized: bool,
    pub enabled: bool,
    /// `WS_EX_TOOLWINDOW`：托盘浮窗、隐形工具窗都是这个，Atrium 用它排除干扰窗口。
    pub tool_window: bool,
    /// 有 owner 的窗口（对话框、弹出面板）——Atrium 要求微信窗口没有 owner。
    pub owned: bool,
    /// `IsHungAppWindow`：卡死的窗口不要读，会阻塞。
    pub hung: bool,
}

impl WindowInfo {
    pub fn width(&self) -> i32 {
        self.right - self.left
    }

    pub fn height(&self) -> i32 {
        self.bottom - self.top
    }

    pub fn hwnd(&self) -> HWND {
        HWND(self.hwnd as *mut core::ffi::c_void)
    }
}

thread_local! {
    /// `EnumWindows` 的回调没法捕获环境，只能走线程局部的累加器。
    /// 用线程局部而不是全局 `Mutex`：枚举永远发生在调用者线程上，不需要跨线程同步。
    static ENUM_ACC: RefCell<Vec<WindowInfo>> = const { RefCell::new(Vec::new()) };
}

unsafe extern "system" fn enum_proc(h: HWND, _l: LPARAM) -> BOOL {
    let mut buf = [0u16; 256];
    let n = GetClassNameW(h, &mut buf);
    let class_name = String::from_utf16_lossy(&buf[..n.max(0) as usize]);

    let mut tbuf = [0u16; 512];
    let tn = GetWindowTextW(h, &mut tbuf);
    let title = String::from_utf16_lossy(&tbuf[..tn.max(0) as usize]);

    let mut r = RECT::default();
    let _ = GetWindowRect(h, &mut r);

    let mut pid = 0u32;
    GetWindowThreadProcessId(h, Some(&mut pid));

    let ex = GetWindowLongW(h, GWL_EXSTYLE);

    let info = WindowInfo {
        hwnd: h.0 as i64,
        pid,
        class_name,
        title,
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        visible: IsWindowVisible(h).as_bool(),
        minimized: IsIconic(h).as_bool(),
        enabled: IsWindowEnabled(h).as_bool(),
        tool_window: (ex & WS_EX_TOOLWINDOW.0 as i32) != 0,
        // GetWindow(GW_OWNER) 在没有 owner 时会返回 null，windows crate 把它转成 Err，
        // 所以「有 owner」= 调用成功。
        owned: GetWindow(h, GW_OWNER).is_ok(),
        hung: IsHungAppWindow(h).as_bool(),
    };

    ENUM_ACC.with(|acc| acc.borrow_mut().push(info));
    TRUE
}

/// 枚举**所有**顶层窗口（不看可见性、不看最小化 —— 微信收进托盘时照样要能读到）。
pub fn enum_windows() -> Vec<WindowInfo> {
    ENUM_ACC.with(|acc| acc.borrow_mut().clear());
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(0));
    }
    ENUM_ACC.with(|acc| acc.borrow().clone())
}

/// 按类名子串 + 可选标题子串过滤，按面积从大到小排。
#[allow(dead_code)] // Phase 2/3 的 reader 用它挑窗口（微信不看可见性，飞书看几何）
pub fn find_windows(class_needle: &str, title_needle: Option<&str>) -> Vec<WindowInfo> {
    let mut v: Vec<WindowInfo> = enum_windows()
        .into_iter()
        .filter(|w| w.class_name.contains(class_needle))
        .filter(|w| match title_needle {
            Some(t) => w.title.contains(t),
            None => true,
        })
        .collect();
    v.sort_by_key(|w| -((w.width() as i64) * (w.height() as i64)));
    v
}

// ── COM 会话（每 reader 一个线程） ──────────────────────────

/// `CoInitializeEx` 的配对守卫：只有真的初始化成功（含 S_FALSE）才 `CoUninitialize`。
struct ComGuard {
    initialized: bool,
}

impl ComGuard {
    fn new() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        Self {
            initialized: hr.is_ok(),
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.initialized {
            unsafe { CoUninitialize() };
        }
    }
}

/// 创建 UIA 客户端：优先 `CUIAutomation8`，失败回退 `CUIAutomation`。
pub fn create_automation() -> Result<IUIAutomation, String> {
    unsafe {
        CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
            .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))
            .map_err(|e| format!("CoCreateInstance(CUIAutomation8/CUIAutomation) 失败: {e}"))
    }
}

/// 进程内串行化 UIA 客户端。
///
/// **为什么必须串行**：`IUIAutomation` 的首次初始化不是可重入的 —— 两个线程同时
/// `CoCreateInstance` / `CreateTrueCondition`，后到的那个会拿到
/// `E_FAIL (0x80004005)`，报错信息还只是「未指定的错误」。
/// 实测：`cargo test` 默认多线程跑 6 个用例时，第一个 UIA 用例通过、并发的三个全挂；
/// 加 `--test-threads=1` 就全过。
///
/// 生产上 Phase 4 会有微信、飞书两个 reader 各自起线程，同样会撞上，所以在客户端
/// 这一层收口，而不是靠调用方自觉。单次遍历 11~35 ms，串行成本可以忽略。
static UIA_LOCK: Mutex<()> = Mutex::new(());

/// 在**独立线程**上跑一段 UIA 作业：该线程负责 COM 初始化与反初始化。
///
/// 调用方拿到的闭包参数是已建好的 `IUIAutomation`。闭包里可以反复查询多个窗口，
/// 但**不要**并发遍历同一个窗口（UIA 内部会串行化，并发只会互相拖慢）。
///
/// 进程内是串行的（见 [`UIA_LOCK`]）：前一个作业返回之前，下一个不会开始。
pub fn on_uia_thread<T, F>(job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&IUIAutomation) -> Result<T, String> + Send + 'static,
{
    let _serial = UIA_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

    let handle = std::thread::Builder::new()
        .name(String::from("uia-reader"))
        .spawn(move || {
            let _com = ComGuard::new();
            let automation = create_automation()?;
            job(&automation)
        })
        .map_err(|e| format!("创建 UIA 线程失败: {e}"))?;

    handle
        .join()
        .map_err(|_| String::from("UIA 线程 panic"))?
}

// ── 条件与缓存 ──────────────────────────────────────────────

/// 读行要用的缓存请求：`TreeScope_Element` + `AutomationElementMode_None`。
///
/// `None` 模式下**所有属性必须走 `GetCachedPropertyValue`**，误用 `Current*`
/// 会抛异常或退化成每次跨进程往返。判行只用得到 `Name` 与 `AutomationId`；
/// `ClassName` 额外缓存一份，给 `chat_probe` 做直方图用。
/// 建缓存请求。
///
/// `keep_live == false`（默认）：`AutomationElementMode_None`，元素不带活引用，
/// 只能读缓存过的属性 —— 用于一次性枚举（`chat_probe` 那类）。
///
/// `keep_live == true`：**不**设 `AutomationElementMode_None`，元素保留活引用，
/// 之后可以对它 `BuildUpdatedCache` 续读。这是 Atrium 读微信托盘态的写法
/// （`uia_client.h:222-238` 的 `keepLiveElements` 分支；`wechat_source.cpp:683` 传的正是 `true`）。
/// 反过来用 mode None 的元素去 `BuildUpdatedCache` 会拿到
/// `E_FAIL (0x80004005)`「仅有的有效调用是 GetCachedParent 和 GetCachedChildren」。
pub fn new_cache_request(
    uia: &IUIAutomation,
    keep_live: bool,
) -> Result<IUIAutomationCacheRequest, String> {
    unsafe {
        let cache = uia
            .CreateCacheRequest()
            .map_err(|e| format!("CreateCacheRequest 失败: {e}"))?;
        // 属性清单对齐 Atrium（`wechat_source.cpp:683`）：`BuildUpdatedCache` 只能刷新
        // **缓存请求里声明过**的属性，少一个就少一个字段。
        for prop in [
            UIA_NamePropertyId,
            UIA_AutomationIdPropertyId,
            UIA_ClassNamePropertyId,
            UIA_ValueValuePropertyId,
            UIA_HelpTextPropertyId,
            UIA_ItemStatusPropertyId,
        ] {
            cache
                .AddProperty(prop)
                .map_err(|e| format!("CacheRequest.AddProperty({}) 失败: {e}", prop.0))?;
        }
        cache
            .SetTreeScope(TreeScope_Element)
            .map_err(|e| format!("CacheRequest.SetTreeScope 失败: {e}"))?;
        // 视图过滤对齐 Atrium：缓存请求一律走 raw view。
        let raw = uia
            .RawViewCondition()
            .map_err(|e| format!("RawViewCondition 失败: {e}"))?;
        cache
            .SetTreeFilter(&raw)
            .map_err(|e| format!("CacheRequest.SetTreeFilter 失败: {e}"))?;
        if !keep_live {
            cache
                .SetAutomationElementMode(AutomationElementMode_None)
                .map_err(|e| format!("CacheRequest.SetAutomationElementMode 失败: {e}"))?;
        }
        Ok(cache)
    }
}

pub fn class_condition(
    uia: &IUIAutomation,
    class_name: &str,
) -> Result<IUIAutomationCondition, String> {
    let v = VARIANT::from(class_name);
    unsafe { uia.CreatePropertyCondition(UIA_ClassNamePropertyId, &v) }
        .map_err(|e| format!("CreatePropertyCondition(ClassName={class_name}) 失败: {e}"))
}

/// 飞书弹窗的判据：`ControlType == Text`。
pub fn text_condition(uia: &IUIAutomation) -> Result<IUIAutomationCondition, String> {
    let v = VARIANT::from(UIA_TextControlTypeId.0);
    unsafe { uia.CreatePropertyCondition(UIA_ControlTypePropertyId, &v) }
        .map_err(|e| format!("CreatePropertyCondition(ControlType=Text) 失败: {e}"))
}

pub fn true_condition(uia: &IUIAutomation) -> Result<IUIAutomationCondition, String> {
    unsafe { uia.CreateTrueCondition() }.map_err(|e| format!("CreateTrueCondition 失败: {e}"))
}

// ── 查询 ────────────────────────────────────────────────────

/// 一行（微信的会话单元 / 飞书的一段文本）。
#[derive(Clone, Debug, serde::Serialize)]
pub struct Row {
    /// 已扁平化的 Name（换行压成空格），打印与日志用。
    pub name: String,
    /// 原始 Name，**保留换行** —— 微信会话单元的标题/摘要/时间是分行给的，
    /// 压平之后就分不清标题和摘要了。
    pub raw_name: String,
    pub automation_id: String,
    pub class_name: String,
    pub control_type: i32,
}

/// 一次查询的结果：命中的 `total` 条，取回了前 `rows.len()` 条。
#[derive(Clone, Debug, serde::Serialize)]
pub struct QueryResult {
    pub total: usize,
    pub elapsed_ms: u128,
    pub rows: Vec<Row>,
}

fn cached_string(element: &IUIAutomationElement, prop: UIA_PROPERTY_ID) -> String {
    unsafe {
        match element.GetCachedPropertyValue(prop) {
            Ok(v) => v.to_string().replace('\r', " ").replace('\n', " "),
            Err(_) => String::new(),
        }
    }
}

/// 读缓存属性但**保留换行**：`\r\n` / `\r` 统一成 `\n`，去掉每行尾部空白与空行。
fn cached_raw_string(element: &IUIAutomationElement, prop: UIA_PROPERTY_ID) -> String {
    let raw = unsafe {
        match element.GetCachedPropertyValue(prop) {
            Ok(v) => v.to_string(),
            Err(_) => String::new(),
        }
    };
    let unified = raw.replace("\r\n", "\n").replace('\r', "\n");
    unified
        .lines()
        .map(|line| line.trim_end())
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn cached_i32(element: &IUIAutomationElement, prop: UIA_PROPERTY_ID) -> i32 {
    cached_string(element, prop).trim().parse().unwrap_or(0)
}

/// 把一个已带缓存的元素读成一行。
fn row_of(element: &IUIAutomationElement) -> Row {
    Row {
        name: cached_string(element, UIA_NamePropertyId),
        raw_name: cached_raw_string(element, UIA_NamePropertyId),
        automation_id: cached_string(element, UIA_AutomationIdPropertyId),
        class_name: cached_string(element, UIA_ClassNamePropertyId),
        control_type: cached_i32(element, UIA_ControlTypePropertyId),
    }
}

/// 在窗口 `win` 的后代里跑一次条件查询（带缓存，`Element` 作用域）。
///
/// `limit` 只限制取回多少行，不影响 `total` —— 计数永远是全量。
pub fn query(
    uia: &IUIAutomation,
    win: &WindowInfo,
    condition: &IUIAutomationCondition,
    limit: usize,
) -> Result<QueryResult, String> {
    let cache = new_cache_request(uia, false)?;
    let root = unsafe { uia.ElementFromHandle(win.hwnd()) }
        .map_err(|e| format!("ElementFromHandle(hwnd={}) 失败: {e}", win.hwnd))?;

    let started = Instant::now();
    let array = unsafe { root.FindAllBuildCache(TreeScope_Descendants, condition, &cache) }
        .map_err(|e| format!("FindAllBuildCache(hwnd={}) 失败: {e}", win.hwnd))?;
    let total = unsafe { array.Length() }.unwrap_or(-1).max(0) as usize;

    let take = total.min(limit);
    let mut rows = Vec::with_capacity(take);
    for index in 0..take {
        if let Ok(element) = unsafe { array.GetElement(index as i32) } {
            rows.push(row_of(&element));
        }
    }

    Ok(QueryResult {
        total,
        elapsed_ms: started.elapsed().as_millis(),
        rows,
    })
}

// ── 保留元素引用（Atrium 的托盘读法）────────────────────────

/// 一个被「扣住」的 UIA 元素。
///
/// 这是微信关到托盘后仍能读到消息的全部原因：**元素对象的 COM 引用让提供者端的
/// 可访问性对象活着**。窗口隐藏、树被微信拆掉之后，`ElementFromHandle` + `FindAll`
/// 会返回 0 条，但这些元素还能用 `BuildUpdatedCache` 逐个刷新缓存属性，
/// 从而重新拿到 Name。对应 Atrium `wechat_source.cpp:26-29 / 391-406`。
/// 一个可跨轮次复用的缓存请求。
///
/// Atrium 全程只建一个 `IUIAutomationCacheRequest`，`FindAllBuildCache` 和
/// `BuildUpdatedCache` 都用它；我们之前每次刷新都新建一个，实测会拿到
/// `E_FAIL (0x80004005)`「AutomationElement 不是必需的，仅有的有效调用是
/// GetCachedParent 和 GetCachedChildren」。
pub struct CacheHandle(IUIAutomationCacheRequest);

// 同 `HeldRow`：只在 `on_uia_thread` 的 UIA_LOCK 串行区内使用。
unsafe impl Send for CacheHandle {}

impl CacheHandle {
    /// 保留活引用的缓存请求（可以之后 `BuildUpdatedCache`）。
    pub fn new_live(uia: &IUIAutomation) -> Result<Self, String> {
        Ok(Self(new_cache_request(uia, true)?))
    }

    /// 拿一份引用（`AddRef`），方便在 `&mut self` 里同时用别的字段。
    pub fn clone_request(&self) -> IUIAutomationCacheRequest {
        self.0.clone()
    }
}

pub struct HeldRow {
    element: IUIAutomationElement,
    failures: u32,
}

// windows 0.58 把所有 COM 接口标成 !Send（保守默认，防跨套间误用）。
// 这里显式放行：所有 UIA 访问都在 UIA_LOCK 串行下、且都在 MTA 线程上，
// 而 UIA 元素在 MTA 里是敏捷对象（Atrium 同样把这些元素存在跨轮次的结构里）。
unsafe impl Send for HeldRow {}

/// 实时查询的结果，外加这次命中的元素引用（供之后窗口藏起来时续读）。
pub struct LiveRows {
    pub total: usize,
    pub rows: Vec<Row>,
    pub held: Vec<HeldRow>,
}

/// 实时查询：`query` 的「顺便扣住元素」版本。
///
/// `total == 0` 时 `held` 为空 —— 调用方必须**保留自己原来的那份**，不要用空集覆盖，
/// 否则一次「窗口正好被藏起来」就把续读能力弄丢了（Atrium 同样只在 `n > 0` 时覆盖）。
pub fn query_live(
    uia: &IUIAutomation,
    win: &WindowInfo,
    condition: &IUIAutomationCondition,
    limit: usize,
    cache: &IUIAutomationCacheRequest,
) -> Result<LiveRows, String> {
    let root = unsafe { uia.ElementFromHandle(win.hwnd()) }
        .map_err(|e| format!("ElementFromHandle(hwnd={}) 失败: {e}", win.hwnd))?;

    let array = unsafe { root.FindAllBuildCache(TreeScope_Descendants, condition, cache) }
        .map_err(|e| format!("FindAllBuildCache(hwnd={}) 失败: {e}", win.hwnd))?;
    let total = unsafe { array.Length() }.unwrap_or(-1).max(0) as usize;

    let take = total.min(limit);
    let mut rows = Vec::with_capacity(take);
    let mut held = Vec::with_capacity(take);
    for index in 0..take {
        if let Ok(element) = unsafe { array.GetElement(index as i32) } {
            rows.push(row_of(&element));
            held.push(HeldRow {
                element,
                failures: 0,
            });
        }
    }

    Ok(LiveRows { total, rows, held })
}

/// 用保留的元素引用刷新一遍数据（窗口不在时用）。
///
/// 失败处理照 Atrium：`UIA_E_ELEMENTNOTAVAILABLE` 或连续 3 次失败就丢掉这个元素
/// （微信重启、列表重建后旧元素确实会彻底失效）。
pub fn refresh_held(held: &mut Vec<HeldRow>, cache: &IUIAutomationCacheRequest) -> Vec<Row> {
    let mut rows = Vec::with_capacity(held.len());
    let mut index = 0;
    // 每次刷新最多打一条失败日志（托盘态下每秒都会走这条路，全打会刷屏）。
    let mut reported = false;
    while index < held.len() {
        match unsafe { held[index].element.BuildUpdatedCache(cache) } {
            Ok(fresh) => {
                rows.push(row_of(&fresh));
                held[index].failures = 0;
                index += 1;
            }
            Err(error) => {
                if !reported {
                    reported = true;
                    eprintln!(
                        "[uia] BuildUpdatedCache 失败: {error} (0x{:08X})",
                        error.code().0 as u32
                    );
                }
                held[index].failures += 1;
                let gone = error.code().0 as u32 == UIA_E_ELEMENTNOTAVAILABLE;
                if gone || held[index].failures >= 3 {
                    held.remove(index);
                } else {
                    index += 1;
                }
            }
        }
    }
    rows
}

/// 旧法对照：`FindAll(Descendants, TrueCondition)`，不带缓存。
///
/// 只给 `chat_probe` 用。它正是当年「微信只有 2 个节点」那类假阴性的来源：
/// 同一个窗口，普通终端里 175 个节点、低完整性进程里 2 个。现场取证时两个数一起看，
/// 才能判断到底是"窗口没内容"还是"当前进程看得不够"。
pub fn plain_descendant_count(
    uia: &IUIAutomation,
    win: &WindowInfo,
) -> Result<(usize, u128), String> {
    let truth = true_condition(uia)?;
    let root = unsafe { uia.ElementFromHandle(win.hwnd()) }
        .map_err(|e| format!("ElementFromHandle(hwnd={}) 失败: {e}", win.hwnd))?;

    let started = Instant::now();
    let array = unsafe { root.FindAll(TreeScope_Descendants, &truth) }
        .map_err(|e| format!("FindAll(hwnd={}) 失败: {e}", win.hwnd))?;
    let total = unsafe { array.Length() }.unwrap_or(-1).max(0) as usize;
    Ok((total, started.elapsed().as_millis()))
}

// ── 自测 ────────────────────────────────────────────────────
//
// 前三条在任何环境都能跑（窗口枚举不受 UIA 完整性限制）；
// 「不可能类名必须为 0」在沙箱里也成立 —— 只是沙箱里**所有**计数都是 0，
// 所以真正要证明"能读到微信"的那条标了 `ignore`，用
// `cargo test --lib -- --ignored` 在普通终端里跑。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enum_windows_sees_top_level_windows() {
        let windows = enum_windows();
        assert!(!windows.is_empty(), "EnumWindows 一个窗口都没枚举到");
        assert!(windows.iter().any(|w| w.pid > 0), "窗口的 pid 全是 0");
    }

    #[test]
    fn wechat_window_is_listed_regardless_of_visibility() {
        let windows = find_windows("QWindowIcon", Some("微信"));
        if windows.is_empty() {
            // 微信没开不算失败：这条测试的用途是「开着的时候必须找得到」。
            eprintln!("跳过：当前没有标题含「微信」的 QWindowIcon 窗口");
            return;
        }
        let win = &windows[0];
        assert!(win.width() > 0 && win.height() > 0, "微信窗口尺寸异常: {:?}", win);
    }

    #[test]
    fn impossible_class_condition_returns_zero() {
        let Some(win) = find_windows("QWindowIcon", Some("微信")).into_iter().next() else {
            eprintln!("跳过：当前没有微信窗口");
            return;
        };
        let total = on_uia_thread(move |automation| {
            let condition = class_condition(automation, "ZZZNoSuchClassAtAll")?;
            Ok(query(automation, &win, &condition, 0)?.total)
        })
        .expect("UIA 线程失败");
        assert_eq!(total, 0, "不可能存在的类名竟命中，说明条件没生效，其它计数全部作废");
    }

    #[test]
    #[ignore = "需要普通终端（Medium 完整性）：沙箱里 UIA 跨进程树遍历被阻断，计数恒为 0"]
    fn wechat_session_cells_are_readable() {
        let Some(win) = find_windows("QWindowIcon", Some("微信")).into_iter().next() else {
            panic!("没有微信窗口");
        };
        let (total, first) = on_uia_thread(move |automation| {
            let condition = class_condition(automation, "mmui::ChatSessionCell")?;
            let result = query(automation, &win, &condition, 3)?;
            let first = result.rows.first().map(|r| r.name.clone()).unwrap_or_default();
            Ok((result.total, first))
        })
        .expect("UIA 线程失败");
        assert!(total > 0, "微信没有暴露 mmui::ChatSessionCell（或当前进程完整性不足）");
        eprintln!("会话单元 {total} 行，第一条: {first}");
    }
}
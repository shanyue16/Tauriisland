//! Windows SMTC (System Media Transport Controls) 采集模块。
//!
//! 直接调用 WinRT GlobalSystemMediaTransportControlsSessionManager。
//! 参考: eIsland SmtcSessionMonitor.cs / SmtcController.cs
//!
//! ⚠️ 关键架构：SMTC 的 IAsyncOperation 完成回调只会投递到调用线程所在的 STA
//! 消息队列，因此必须跑在**常驻 STA 线程 + 消息泵**上（与 eIsland 的 C# STA 线程
//! 同一思路）。在无消息泵的线程（MTA 或裸 STA）上 RequestAsync 永不完成。

use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use windows::Foundation::{AsyncStatus, IAsyncAction, IAsyncOperation};
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession,
    GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionMediaProperties,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus,
};
use windows::Storage::Streams::DataReader;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, PeekMessageW, TranslateMessage, MSG, PM_REMOVE,
};

/// 封面读取状态（诊断用）
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub enum CoverStatus {
    #[default]
    Ok,
    /// 源根本没发布 Thumbnail（PotPlayer 典型）
    NoThumbnail,
    /// OpenReadAsync 失败
    OpenFailed,
    /// DataReader 读流失败
    ReadFailed,
    /// 超 8MB 上限
    TooLarge,
}

impl CoverStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::NoThumbnail => "no-thumbnail",
            Self::OpenFailed => "open-failed",
            Self::ReadFailed => "read-failed",
            Self::TooLarge => "too-large",
        }
    }
}

/// 采集中间结果
#[derive(Debug, Clone, Serialize, Default)]
pub struct MusicInfo {
    pub active: bool,
    pub app_name: Option<String>,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub cover_url: Option<String>,
    pub cover_status: Option<String>,
    pub playing: bool,
    /// SMTC 原始播放状态（`playing` / `paused` / `stopped` / `closed` / …）。
    ///
    /// 为什么要单独给字符串：`playing: bool` 把「暂停」「停止」「未知」压成同一个
    /// false，前端没法用；而酷狗这类不上报时间线的播放器，前端过去只能拿
    /// 「有会话就当在播」兜底 —— 结果暂停后进度条还在走。有了原始状态，
    /// 无时间线的播放器也能分辨「真的在放」和「暂停了」。
    pub status: Option<String>,
    /// 秒
    pub position: f64,
    /// 秒
    pub duration: f64,
    /// 秒，SMTC 五字段
    pub min_seek: Option<f64>,
    pub max_seek: Option<f64>,
    /// Unix ms
    pub timeline_lut: Option<i64>,
    pub timestamp: i64,
    /// 诊断信息：SMTC 不可用时给出原因，供 UI 提示
    pub diag: Option<String>,
    /// 会话枚举诊断（仅排查用，UI 不渲染）：
    /// 形如 `sessions=2; current=none; #0(cloudmusic.exe)|t=歌名|a=歌手|img=1; picked #0 via=title`
    pub sessions_diag: Option<String>,
}

/// sameTrack 兜底缓存
#[derive(Debug, Clone, Default)]
struct LastMusic {
    title: Option<String>,
    artist: Option<String>,
    position: f64,
    duration: f64,
    cover_url: Option<String>,
    app_name: Option<String>,
    /// 上一次**真的读到会话**的时刻。会话被播放器摘掉后，靠它算宽限还剩多久。
    seen: Option<Instant>,
}

/// 会话消失后还留多久的「暂停画面」。暂停时有的播放器会直接把 SMTC 会话摘掉，
/// 岛这边就只剩一个 active:false，音乐模块整个消失 —— 看起来像「暂停后不显示」。
/// 30 s 足够覆盖「暂停、切个窗口、再回来继续」，又不会让一首老歌赖着不走。
const MUSIC_GRACE: Duration = Duration::from_secs(30);

static LAST_MUSIC: OnceLock<Mutex<Option<LastMusic>>> = OnceLock::new();
fn last_music_lock() -> &'static Mutex<Option<LastMusic>> {
    LAST_MUSIC.get_or_init(|| Mutex::new(None))
}

/// 封面缓存: (title, artist, data_url)
static COVER_CACHE: OnceLock<Mutex<Option<(String, String, String)>>> = OnceLock::new();
fn cover_cache_lock() -> &'static Mutex<Option<(String, String, String)>> {
    COVER_CACHE.get_or_init(|| Mutex::new(None))
}

/// 同一 track 封面读取失败时的重试计数器（10 次 ≈ 5s 后放弃）
static COVER_RETRY: OnceLock<Mutex<std::collections::HashMap<(String, String), u32>>> = OnceLock::new();
fn cover_retry_lock() -> &'static Mutex<std::collections::HashMap<(String, String), u32>> {
    COVER_RETRY.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

/// 变更计数器
static CHANGE_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
fn increment_change_counter() {
    CHANGE_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
}

// ============ WinRT 辅助 ============

fn rt_to_string(s: windows::core::HSTRING) -> Option<String> {
    let v = s.to_string();
    if v.is_empty() { None } else { Some(v) }
}

fn timespan_to_seconds(ts: windows::Foundation::TimeSpan) -> f64 {
    ts.Duration as f64 / 10_000_000.0
}

fn playback_status_to_bool(status: GlobalSystemMediaTransportControlsSessionPlaybackStatus) -> bool {
    matches!(
        status,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing
    )
}

/// 原始播放状态的字符串形式，给前端判定「暂停」用（见 `MusicInfo::status`）。
fn playback_status_label(status: GlobalSystemMediaTransportControlsSessionPlaybackStatus) -> &'static str {
    use GlobalSystemMediaTransportControlsSessionPlaybackStatus as S;
    match status {
        S::Closed => "closed",
        S::Opened => "opened",
        S::Changing => "changing",
        S::Stopped => "stopped",
        S::Playing => "playing",
        S::Paused => "paused",
        _ => "unknown",
    }
}

/// 在当前线程执行 CoInitializeEx(STA)：SMTC 的 WinRT 完成回调经消息泵送达。
fn com_init_current_thread() {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }
}

/// 抽干并派发本线程消息队列 —— STA 线程上 WinRT 异步完成靠它送达。
fn pump_messages() {
    unsafe {
        let mut msg = MSG::default();
        while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

fn timeout_error(what: &str) -> windows::core::Error {
    windows::core::Error::new(
        windows::core::HRESULT(0x800705B4u32 as i32), // WAIT_TIMEOUT
        format!("WinRT {} timeout", what),
    )
}

/// 同步等待 IAsyncOperation<T>：边抽消息边查状态（STA 消息泵模式）。
fn wait_async<T: windows::core::RuntimeType>(
    op: &IAsyncOperation<T>,
    timeout_ms: u64,
) -> windows::core::Result<T> {
    let start = std::time::Instant::now();
    loop {
        pump_messages();
        match op.Status()? {
            AsyncStatus::Completed => return op.GetResults(),
            AsyncStatus::Error => {
                let hr = op.ErrorCode().unwrap_or_default();
                return Err(windows::core::Error::from(hr));
            }
            AsyncStatus::Canceled => {
                return Err(windows::core::Error::new(
                    windows::core::HRESULT(0x80004004u32 as i32), // E_ABORT
                    "WinRT operation canceled",
                ))
            }
            _ => {
                if start.elapsed().as_millis() > timeout_ms as u128 {
                    return Err(timeout_error("operation"));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

/// 同步等待 IAsyncAction（如 DataReader.LoadAsync）—— 同上，边抽消息边等。
fn wait_async_action(op: &IAsyncAction, timeout_ms: u64) -> windows::core::Result<()> {
    let start = std::time::Instant::now();
    loop {
        pump_messages();
        match op.Status()? {
            AsyncStatus::Completed => return Ok(()),
            AsyncStatus::Error => {
                let hr = op.ErrorCode().unwrap_or_default();
                return Err(windows::core::Error::from(hr));
            }
            AsyncStatus::Canceled => {
                return Err(windows::core::Error::new(
                    windows::core::HRESULT(0x80004004u32 as i32),
                    "WinRT action canceled",
                ))
            }
            _ => {
                if start.elapsed().as_millis() > timeout_ms as u128 {
                    return Err(timeout_error("action"));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

// ============ thumbnail 读取（按规格重写） ============
// 参考 eIsland SmtcController.cs:190-212 — 8MB 上限，兼容多种流

const MAX_COVER_BYTES: usize = 8 * 1024 * 1024; // 8MB

/// 从 IRandomAccessStreamWithContentType 读封面，返回 (data_url, CoverStatus)
fn read_thumbnail_base64(
    stream: windows::Storage::Streams::IRandomAccessStreamWithContentType,
) -> (Option<String>, CoverStatus) {
    // 1. Size：有些播放器的流不报长度（返回 0），此时按上限试探读，读到多少算多少
    let reported = stream.Size().ok().unwrap_or(0) as usize;
    if reported > MAX_COVER_BYTES {
        return (None, CoverStatus::TooLarge);
    }
    let want = if reported > 0 { reported } else { MAX_COVER_BYTES };

    // 2. 用 GetInputStreamAt(0) 拿 IInputStream — 比直接喂 IRandomAccessStream 兼容性好
    let input = match stream.GetInputStreamAt(0).ok() {
        Some(i) => i,
        None => return (None, CoverStatus::OpenFailed),
    };

    // 3. DataReader 读入
    let reader = match DataReader::CreateDataReader(&input).ok() {
        Some(r) => r,
        None => return (None, CoverStatus::ReadFailed),
    };

    let load_op = match reader.LoadAsync(want as u32).ok() {
        Some(op) => op,
        None => return (None, CoverStatus::ReadFailed),
    };

    // 等 LoadAsync（Completed 回调 + 超时）
    use windows::core::Interface;
    let load_action: IAsyncAction = match load_op.cast() {
        Ok(a) => a,
        Err(_) => return (None, CoverStatus::ReadFailed),
    };
    if wait_async_action(&load_action, 3000).is_err() {
        return (None, CoverStatus::ReadFailed);
    }

    // 实际可读字节数：流报长度时按上报值，未报长度时以 LoadAsync 载入量为准
    let size = if reported > 0 {
        reported
    } else {
        reader.UnconsumedBufferLength().unwrap_or(0) as usize
    };
    if size == 0 {
        let _ = reader.DetachStream();
        return (None, CoverStatus::NoThumbnail);
    }

    let mut buffer = vec![0u8; size];
    if reader.ReadBytes(&mut buffer).is_err() {
        return (None, CoverStatus::ReadFailed);
    }

    // DetachStream 释放 reader
    let _ = reader.DetachStream();

    // 4. magic-byte 嗅探
    let mime = if buffer.len() >= 8 && &buffer[0..8] == b"\x89PNG\r\n\x1a\n" {
        "image/png"
    } else if buffer.len() >= 3 && &buffer[0..3] == b"\xff\xd8\xff" {
        "image/jpeg"
    } else if buffer.len() >= 12 && &buffer[0..4] == b"RIFF" && &buffer[8..12] == b"WEBP" {
        "image/webp"
    } else if buffer.len() >= 6 && &buffer[0..6] == b"GIF89a" {
        "image/gif"
    } else {
        "image/png"
    };

    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&buffer);
    (Some(format!("data:{};base64,{}", mime, b64)), CoverStatus::Ok)
}

// ============ SMTC 熔断退避 ============
// 系统媒体服务（SMTC）无响应时（RequestAsync 永不完成），逐轮询重复调用只会
// 白白阻塞。失败后进入退避窗口，窗口内直接返回诊断信息，窗口结束自动重试。

const SMTC_BACKOFF: Duration = Duration::from_secs(5);

static SMTC_FAILED_AT: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();

fn smtc_failed_at() -> &'static Mutex<Option<std::time::Instant>> {
    SMTC_FAILED_AT.get_or_init(|| Mutex::new(None))
}

fn smtc_backoff_remaining() -> Option<Duration> {
    let guard = smtc_failed_at().lock().unwrap();
    let at = (*guard)?;
    let elapsed = at.elapsed();
    if elapsed < SMTC_BACKOFF {
        Some(SMTC_BACKOFF - elapsed)
    } else {
        None
    }
}

fn mark_smtc_failure() {
    *smtc_failed_at().lock().unwrap() = Some(std::time::Instant::now());
}

fn clear_smtc_failure() {
    *smtc_failed_at().lock().unwrap() = None;
    SMTC_FAIL_COUNT.store(0, std::sync::atomic::Ordering::Relaxed);
}

// ============ 会话管理器常驻复用 ============
// 每 500ms 轮询都调一次 RequestAsync 会持续冲击系统媒体服务（也更容易把它拖入
// 无响应状态）。这里只请求一次并长期复用管理器对象（eIsland 的常驻监控同款设计），
// 只有调用出错时才丢弃并重新请求。

static MANAGER: OnceLock<Mutex<Option<GlobalSystemMediaTransportControlsSessionManager>>> = OnceLock::new();
static SMTC_FAIL_COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
/// 连续失败达到该次数才提示"媒体服务无响应"，避免偶发慢响应误报
const SMTC_DIAG_AFTER_FAILURES: u32 = 3;

fn manager_slot() -> &'static Mutex<Option<GlobalSystemMediaTransportControlsSessionManager>> {
    MANAGER.get_or_init(|| Mutex::new(None))
}

/// 丢弃缓存的管理器（下次调用重新 RequestAsync）
fn drop_manager() {
    *manager_slot().lock().unwrap() = None;
}

/// 连续「会话还活着但读不到任何标题」的轮数。到阈值就重建一次 manager：
/// 系统媒体宿主重启、播放器重建会话之后，旧 manager 手里的会话对象会一直读空，
/// 表现为「第一首正常，切歌后再也不显示」。重建限频 10s，避免把它当灵丹妙药死循环。
static EMPTY_TITLE_STREAK: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

static LAST_MANAGER_DROP: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();

fn last_manager_drop() -> &'static Mutex<Option<std::time::Instant>> {
    LAST_MANAGER_DROP.get_or_init(|| Mutex::new(None))
}

fn note_title_state(has_title: bool) {
    use std::sync::atomic::Ordering;
    if has_title {
        EMPTY_TITLE_STREAK.store(0, Ordering::Relaxed);
        return;
    }
    let n = EMPTY_TITLE_STREAK.fetch_add(1, Ordering::Relaxed) + 1;
    if n < 4 {
        return;
    }
    EMPTY_TITLE_STREAK.store(0, Ordering::Relaxed);
    let mut slot = last_manager_drop().lock().unwrap();
    if slot.map(|at| at.elapsed() > Duration::from_secs(10)).unwrap_or(true) {
        *slot = Some(std::time::Instant::now());
        drop(slot);
        drop_manager();
    }
}

/// 取（并缓存）会话管理器 —— 只在 STA 工作线程上调用。
fn acquire_manager() -> Result<GlobalSystemMediaTransportControlsSessionManager, String> {
    if let Some(m) = manager_slot().lock().unwrap().as_ref() {
        return Ok(m.clone());
    }
    let op = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
        .map_err(|e| format!("RequestAsync: {}", e))?;
    // 首次/重建请求给足时间（媒体栈冷启动可能较慢），成功后长期复用
    let manager = wait_async(&op, 3000).map_err(|e| format!("manager: {}", e))?;
    *manager_slot().lock().unwrap() = Some(manager.clone());
    Ok(manager)
}

fn note_smtc_failure(info: &mut MusicInfo, msg: String) {
    mark_smtc_failure();
    let n = SMTC_FAIL_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    // 前两次静默（当作"暂无音乐"），连续失败才提示，避免偶发抖动吓人
    if n >= SMTC_DIAG_AFTER_FAILURES {
        info.diag = Some(msg);
    }
}

// ============ 会话选取（多会话兜底） ============
// 只用 GetCurrentSession() 会漏掉"会话存在但不是系统 current session"的播放器
// （网易云 cloudmusic.exe 实测如此）。策略：current 快路径（有标题或歌手就用它），
// 否则全量枚举 GetSessions()，按「正在播放 > 有标题 > 有歌手 > 第一个」挑选。

/// 会话的 SourceAppUserModelId（拿不到给占位）
fn session_app_id(session: &GlobalSystemMediaTransportControlsSession) -> String {
    session
        .SourceAppUserModelId()
        .map(|h| h.to_string())
        .unwrap_or_else(|_| "<unknown>".into())
}

fn session_is_playing(session: &GlobalSystemMediaTransportControlsSession) -> bool {
    session
        .GetPlaybackInfo()
        .ok()
        .and_then(|p| p.PlaybackStatus().ok())
        .map(playback_status_to_bool)
        .unwrap_or(false)
}

/// 读一次 media properties（短超时）。**这是每拍唯一允许发起的那一次请求** ——
/// 见 select_session 的注释：重复发同一个会话的 TryGetMediaPropertiesAsync 会让
/// 迟迟不回的请求堵死 STA 线程的消息泵（foobar2000 这类只在一部分时刻才应答的
/// 播放器尤其明显：第一首能读，之后每拍都超时，信息就再也不出现了）。
/// 上次读 media properties 超时的时刻 —— 超时后 2s 内不再发新请求。
///
/// 为什么需要：`IAsyncOperation` 一旦挂起就取消不掉，它会一直占着 STA 消息泵。
/// 如果每拍都补一个新的超时请求，队列只会越排越长，最后**所有**请求都超时，
/// 表现就是「切歌后歌曲信息再也不出来」。
static PROPS_TIMEOUT_AT: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();

fn props_timeout_at() -> &'static Mutex<Option<std::time::Instant>> {
    PROPS_TIMEOUT_AT.get_or_init(|| Mutex::new(None))
}

const PROPS_BACKOFF: Duration = Duration::from_secs(2);

fn read_media_props(
    session: &GlobalSystemMediaTransportControlsSession,
    timeout_ms: u64,
) -> Option<GlobalSystemMediaTransportControlsSessionMediaProperties> {
    if let Some(at) = *props_timeout_at().lock().unwrap() {
        if at.elapsed() < PROPS_BACKOFF {
            return None; // 退避窗口内：本拍不发请求，交给下一拍
        }
    }
    let op = session.TryGetMediaPropertiesAsync().ok()?;
    match wait_async(&op, timeout_ms) {
        Ok(props) => {
            *props_timeout_at().lock().unwrap() = None;
            Some(props)
        }
        Err(_) => {
            *props_timeout_at().lock().unwrap() = Some(std::time::Instant::now());
            None
        }
    }
}

/// 从 properties 里摘出 (title, artist, 有无封面)，只给挑选/诊断用。
fn summarize_props(
    props: &Option<GlobalSystemMediaTransportControlsSessionMediaProperties>,
) -> (Option<String>, Option<String>, bool) {
    match props {
        Some(mp) => (
            mp.Title().ok().and_then(rt_to_string),
            mp.Artist().ok().and_then(rt_to_string),
            mp.Thumbnail().is_ok(),
        ),
        None => (None, None, false),
    }
}

/// 枚举全部会话（GetSessions 需要 windows 的 Foundation_Collections feature）
fn enumerate_sessions(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    diag: &mut Vec<String>,
) -> Vec<GlobalSystemMediaTransportControlsSession> {
    let mut all = Vec::new();
    match manager.GetSessions() {
        Ok(list) => {
            let n = list.Size().unwrap_or(0);
            for i in 0..n {
                if let Ok(s) = list.GetAt(i) {
                    all.push(s);
                }
            }
        }
        Err(e) => diag.push(format!("GetSessions failed: {e}")),
    }
    diag.push(format!("sessions={}", all.len()));
    all
}

/// 会话的应用标识是否命中白名单（大小写不敏感的子串包含，与前端同口径）。
fn app_matches_whitelist(app_id: &str, whitelist: &[String]) -> bool {
    if app_id.is_empty() || whitelist.is_empty() {
        return false;
    }
    let app = app_id.to_lowercase();
    whitelist.iter().any(|entry| {
        let needle = entry.trim().to_lowercase();
        !needle.is_empty() && app.contains(&needle)
    })
}

/// 采集用选取：白名单会话优先 → current（有标题/歌手）→ 正在播放 → 有标题 → 有歌手 → 第一个。
///
/// 白名单非空时**只在白名单会话里挑**（`current` 属于白名单时与旧逻辑等价）。
/// 这样浏览器（不在白名单）抢走系统 current session 时，音乐播放器的会话仍会被选中，
/// 音乐页不会因为「当前是浏览器视频」而显示无音乐。
///
/// 返回值里带着**已经读到的 properties**，调用方直接复用，不要再读第二次：
/// 每个会话每拍只发一次 `TryGetMediaPropertiesAsync`。重复发会让不回应的请求在
/// STA 线程上越积越多，最终整条采集链瘫痪（表现为「切歌后再也读不到歌曲信息」）。
#[allow(clippy::type_complexity)]
fn select_session(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    diag: &mut Vec<String>,
    whitelist: &[String],
) -> Option<(
    GlobalSystemMediaTransportControlsSession,
    Option<GlobalSystemMediaTransportControlsSessionMediaProperties>,
)> {
    let current = manager.GetCurrentSession().ok();
    let all = enumerate_sessions(manager, diag);

    // ── 白名单优先 ────────────────────────────────────────
    // 注意这里**不先读 current 的属性**：多数情况下 current 就是那个白名单外的
    // 浏览器，读它等于白花这一拍唯一的一次属性请求。
    let matched: Vec<(usize, &GlobalSystemMediaTransportControlsSession)> = if whitelist.is_empty() {
        Vec::new()
    } else {
        all.iter()
            .enumerate()
            .filter(|(_, s)| app_matches_whitelist(&session_app_id(s), whitelist))
            .collect()
    };

    if !matched.is_empty() {
        diag.push(format!(
            "whitelist={} matched={}",
            whitelist.len(),
            matched.len()
        ));

        // 1) 正在播放的白名单会话：不读属性，属性留给采集主函数只读一次
        for (i, s) in &matched {
            if session_is_playing(s) {
                diag.push(format!("picked #{} via=whitelist_playing", i));
                return Some(((*s).clone(), None));
            }
        }

        // 2) 都不在播放 → 最多探测 2 个白名单会话，找有标题/歌手的（暂停中的也要显示）
        let mut first_with_artist: Option<(
            GlobalSystemMediaTransportControlsSession,
            Option<GlobalSystemMediaTransportControlsSessionMediaProperties>,
            usize,
        )> = None;
        for (i, s) in matched.iter().take(2) {
            let props = read_media_props(s, 300);
            let (t, a, img) = summarize_props(&props);
            diag.push(format!(
                "#{}({})|t={}|a={}|img={}",
                i,
                session_app_id(s),
                t.as_deref().unwrap_or("-"),
                a.as_deref().unwrap_or("-"),
                if img { 1 } else { 0 }
            ));
            if t.is_some() {
                diag.push(format!("picked #{} via=whitelist_title", i));
                return Some(((*s).clone(), props));
            }
            if a.is_some() && first_with_artist.is_none() {
                first_with_artist = Some(((*s).clone(), props, *i));
            }
        }
        if let Some((session, props, i)) = first_with_artist {
            diag.push(format!("picked #{} via=whitelist_artist", i));
            return Some((session, props));
        }

        // 3) 白名单会话存在但读不到属性：仍用它（前端按白名单放行）
        let (i, s) = matched[0];
        diag.push(format!("picked #{} via=whitelist_first", i));
        return Some((s.clone(), None));
    }

    // ── 旧逻辑：白名单为空，或本拍没有任何白名单会话 ──────
    if let Some(cur) = current.as_ref() {
        // 350 ms：这个等待直接叠在每拍的延迟上（前端 500 ms 一拉）。
        // 原来 800 ms 意味着一次不回应就吃掉近两拍，切歌/暂停看起来「慢半秒以上」。
        let props = read_media_props(cur, 350);
        let (t, a, img) = summarize_props(&props);
        diag.push(format!(
            "current={}|t={}|a={}|img={}",
            session_app_id(cur),
            t.as_deref().unwrap_or("-"),
            a.as_deref().unwrap_or("-"),
            if img { 1 } else { 0 }
        ));
        if t.is_some() || a.is_some() {
            return Some((cur.clone(), props));
        }
        diag.push("current empty -> enumerate".into());
    } else {
        diag.push("current=none".into());
    }

    if all.is_empty() {
        return current.map(|c| (c, None)); // 枚举不到就维持原行为
    }

    // 1) 正在播放的优先（不额外读属性，最快）
    for (i, s) in all.iter().enumerate() {
        if session_is_playing(s) {
            diag.push(format!("picked #{} via=playing", i));
            return Some((s.clone(), None));
        }
    }

    // 2) 都不在播放 → 最多探测 2 个会话，找有标题/歌手的
    //    （3 个 × 600 ms = 最坏 1.8 s，正好是「切歌后要等一会儿」的主因之一）
    let mut first_with_artist: Option<(
        GlobalSystemMediaTransportControlsSession,
        Option<GlobalSystemMediaTransportControlsSessionMediaProperties>,
    )> = None;
    let mut first_with_artist_idx = 0usize;
    for (i, s) in all.iter().enumerate().take(2) {
        let props = read_media_props(s, 300);
        let (t, a, img) = summarize_props(&props);
        diag.push(format!(
            "#{}({})|t={}|a={}|img={}",
            i,
            session_app_id(s),
            t.as_deref().unwrap_or("-"),
            a.as_deref().unwrap_or("-"),
            if img { 1 } else { 0 }
        ));
        if t.is_some() {
            diag.push(format!("picked #{} via=title", i));
            return Some((s.clone(), props));
        }
        if a.is_some() && first_with_artist.is_none() {
            first_with_artist = Some((s.clone(), props));
            first_with_artist_idx = i;
        }
    }
    if let Some(picked) = first_with_artist {
        diag.push(format!("picked #{} via=artist", first_with_artist_idx));
        return Some(picked);
    }
    diag.push("picked #0 via=first".into());
    Some((all[0].clone(), None))
}

/// 播放控制 / seek 用：白名单会话优先 → current → 正在播放 → 第一个（不做属性探测，保持快速）
fn select_session_for_control(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    whitelist: &[String],
) -> Option<GlobalSystemMediaTransportControlsSession> {
    // 控制必须跟着「页面上显示的那首」走，否则会出现「显示酷狗、按暂停却暂停了浏览器」。
    if !whitelist.is_empty() {
        if let Ok(list) = manager.GetSessions() {
            let n = list.Size().unwrap_or(0);
            let mut first: Option<GlobalSystemMediaTransportControlsSession> = None;
            for i in 0..n {
                if let Ok(s) = list.GetAt(i) {
                    if !app_matches_whitelist(&session_app_id(&s), whitelist) {
                        continue;
                    }
                    if session_is_playing(&s) {
                        return Some(s);
                    }
                    if first.is_none() {
                        first = Some(s);
                    }
                }
            }
            if let Some(s) = first {
                return Some(s);
            }
        }
    }
    if let Ok(cur) = manager.GetCurrentSession() {
        return Some(cur);
    }
    if let Ok(list) = manager.GetSessions() {
        let n = list.Size().unwrap_or(0);
        let mut first: Option<GlobalSystemMediaTransportControlsSession> = None;
        for i in 0..n {
            if let Ok(s) = list.GetAt(i) {
                if session_is_playing(&s) {
                    return Some(s);
                }
                if first.is_none() {
                    first = Some(s);
                }
            }
        }
        return first;
    }
    None
}

/// 诊断串拼接 + 截断（按字符切，避免切断 UTF-8）
fn truncate_diag(parts: &[String]) -> String {
    let joined = parts.join("; ");
    if joined.chars().count() <= 300 {
        joined
    } else {
        let mut s: String = joined.chars().take(297).collect();
        s.push_str("...");
        s
    }
}

// ============ 采集主函数 ============

pub fn get_music_info_blocking(whitelist: &[String]) -> Result<MusicInfo, String> {
    com_init_current_thread();

    let mut info = MusicInfo {
        active: false,
        timestamp: chrono_now_ms(),
        ..Default::default()
    };

    // 熔断退避：窗口内直接返回，避免每次轮询都白等
    if let Some(left) = smtc_backoff_remaining() {
        info.diag = Some(format!(
            "媒体服务无响应，{}s 后自动重试",
            left.as_secs() + 1
        ));
        return Ok(info);
    }

    let manager = match acquire_manager() {
        Ok(m) => {
            clear_smtc_failure();
            m
        }
        Err(e) => {
            drop_manager();
            note_smtc_failure(&mut info, format!("媒体服务无响应：{}", e));
            return Ok(info);
        }
    };

    // ========== 会话选取 ==========
    // current 快路径优先；current 缺失或标题/歌手皆空时全量枚举挑选
    // （网易云 cloudmusic.exe 的会话不是系统 "current session"）
    let mut diag_parts: Vec<String> = Vec::new();
    let picked = select_session(&manager, &mut diag_parts, whitelist);
    info.sessions_diag = Some(truncate_diag(&diag_parts));

    let Some((session, preloaded_props)) = picked else {
        // 一个会话都没有：可能真是没在放歌，也可能是暂停后播放器把会话摘掉了。
        // 后者在 30 s 内沿用上一首的信息、标成暂停，让岛里的音乐模块留住；
        // 超过宽限就当作真的结束了，清空并让前端把模块收起来。
        let mut last = last_music_lock().lock().unwrap();
        if let Some(prev) = last.as_ref() {
            let fresh = prev.seen.map(|s| s.elapsed() <= MUSIC_GRACE).unwrap_or(false);
            if fresh {
                info.active = true;
                info.playing = false;
                info.status = Some("paused".into());
                info.title = prev.title.clone();
                info.artist = prev.artist.clone();
                info.position = prev.position;
                info.duration = prev.duration;
                info.cover_url = prev.cover_url.clone();
                info.app_name = prev.app_name.clone();
                info.diag = Some("会话已消失，按暂停保留".into());
                return Ok(info);
            }
        }
        let had_last = last.is_some();
        *last = None;
        let mut cover = cover_cache_lock().lock().unwrap();
        *cover = None;
        let mut retry = cover_retry_lock().lock().unwrap();
        retry.clear();
        if had_last {
            increment_change_counter();
        }
        return Ok(info);
    };

    info.active = true;

    // app_name
    if let Ok(id) = session.SourceAppUserModelId() {
        info.app_name = rt_to_string(id);
    }

    // media properties —— 挑选阶段已经读过就直接复用，**整拍只发这一次请求**
    let media_props_opt = match preloaded_props {
        Some(p) => Some(p),
        None => read_media_props(&session, 700),
    };

    if let Some(media_props) = media_props_opt.as_ref() {
        if let Ok(v) = media_props.Title() { info.title = rt_to_string(v); }
        if let Ok(v) = media_props.Artist() { info.artist = rt_to_string(v); }
        if let Ok(v) = media_props.AlbumTitle() { info.album = rt_to_string(v); }
    }

    let track_key = (
        info.title.clone().unwrap_or_default(),
        info.artist.clone().unwrap_or_default(),
    );

    // 会话选到了却读不到标题：连续几拍就重建 manager（失效会话的兜底）
    note_title_state(!track_key.0.trim().is_empty());

    // ========== 封面: 缓存 + 延迟重试 ==========
    {
        let cache = cover_cache_lock().lock().unwrap();
        let cache_hit = cache
            .as_ref()
            .map(|(t, a, _)| t == &track_key.0 && a == &track_key.1)
            .unwrap_or(false);

        if cache_hit {
            // 同一首歌 → 直接用缓存
            if let Some((_, _, url)) = cache.as_ref() {
                info.cover_url = Some(url.clone());
                info.cover_status = Some("ok".into());
            }
        } else {
            // 换歌或首次 → 尝试读 thumbnail（带延迟重试计数）
            drop(cache);

            let mut retry = cover_retry_lock().lock().unwrap();
            let count = retry.entry(track_key.clone()).or_insert(0);
            let skip = *count > 10; // 10 次 ≈ 5s 后放弃

            if !skip {
                let (cover_result, status) = 'thumb: {
                    let props = match media_props_opt.as_ref() {
                        Some(p) => p,
                        None => break 'thumb (None, CoverStatus::OpenFailed),
                    };
                    let thumb = match props.Thumbnail().ok() {
                        Some(t) => t,
                        None => break 'thumb (None, CoverStatus::NoThumbnail),
                    };
                    let open_op = match thumb.OpenReadAsync().ok() {
                        Some(op) => op,
                        None => break 'thumb (None, CoverStatus::OpenFailed),
                    };
                    let stream = match wait_async(&open_op, 2000).ok() {
                        Some(s) => s,
                        None => break 'thumb (None, CoverStatus::OpenFailed),
                    };
                    read_thumbnail_base64(stream)
                };

                match cover_result {
                    Some(url) => {
                        info.cover_url = Some(url.clone());
                        info.cover_status = Some("ok".into());
                        let mut c = cover_cache_lock().lock().unwrap();
                        *c = Some((track_key.0.clone(), track_key.1.clone(), url));
                        retry.remove(&track_key); // 成功清零
                    }
                    None => {
                        info.cover_status = Some(status.as_str().into());
                        if status != CoverStatus::NoThumbnail {
                            *count += 1; // 可重试失败 +1
                        } else {
                            retry.remove(&track_key); // NoThumbnail = 源没发布，不需要重试
                        }
                    }
                }
            } else {
                info.cover_status = Some("no-thumbnail".into());
            }
        }
    }

    // playback status
    if let Ok(playback) = session.GetPlaybackInfo() {
        if let Ok(status) = playback.PlaybackStatus() {
            info.playing = playback_status_to_bool(status);
            info.status = Some(playback_status_label(status).into());
        }
    }

    // timeline — 五字段全读
    let mut raw_pos = 0.0_f64;
    let mut raw_dur = 0.0_f64;
    let mut timeline_valid = false;

    if let Ok(timeline) = session.GetTimelineProperties() {
        if let Ok(v) = timeline.Position() { raw_pos = timespan_to_seconds(v); }
        if let Ok(end) = timeline.EndTime() {
            if let Ok(start) = timeline.StartTime() {
                raw_dur = timespan_to_seconds(end) - timespan_to_seconds(start);
            } else {
                raw_dur = timespan_to_seconds(end);
            }
        }

        // MinSeek / MaxSeek — duration 兜底 (eIsland SmtcSessionMonitor.cs:509-513)
        if let Ok(min) = timeline.MinSeekTime() {
            info.min_seek = Some(timespan_to_seconds(min));
        }
        if let Ok(max) = timeline.MaxSeekTime() {
            info.max_seek = Some(timespan_to_seconds(max));
        }
        // 如果 EndTime-StartTime 不可信，退到 MaxSeek-MinSeek
        if raw_dur <= 0.0 {
            if let (Some(min_s), Some(max_s)) = (info.min_seek, info.max_seek) {
                let d = max_s - min_s;
                if d > 0.0 { raw_dur = d; }
            }
        }

        timeline_valid = raw_dur > 0.0 || raw_pos > 0.0;

        if let Ok(lut) = timeline.LastUpdatedTime() {
            let lut_ms = (lut.UniversalTime - 116444736000000000) / 10_000;
            info.timeline_lut = Some(lut_ms);
        }
    }

    // ========== sameTrack 兜底 ==========
    let same_track = {
        let last = last_music_lock().lock().unwrap();
        last.as_ref().map(|l| {
            l.title.as_deref() == info.title.as_deref()
                && l.artist.as_deref() == info.artist.as_deref()
        }).unwrap_or(false)
    };

    if same_track {
        let last = last_music_lock().lock().unwrap();
        if let Some(prev) = last.as_ref() {
            if !timeline_valid {
                info.position = prev.position;
                info.duration = prev.duration;
                if info.cover_url.is_none() {
                    info.cover_url = prev.cover_url.clone();
                }
            } else {
                info.position = raw_pos;
                info.duration = raw_dur;
            }
        }
    } else {
        info.position = raw_pos;
        info.duration = raw_dur;
    }

    // ========== 变化检测 ==========
    if info.active {
        let changed = {
            let last = last_music_lock().lock().unwrap();
            match last.as_ref() {
                None => true,
                Some(prev) => {
                    prev.title.as_deref() != info.title.as_deref()
                        || prev.artist.as_deref() != info.artist.as_deref()
                        || (prev.duration - info.duration).abs() > 0.5
                }
            }
        };
        if changed { increment_change_counter(); }

        let mut last = last_music_lock().lock().unwrap();
        *last = Some(LastMusic {
            title: info.title.clone(),
            artist: info.artist.clone(),
            position: info.position,
            duration: info.duration,
            cover_url: info.cover_url.clone(),
            app_name: info.app_name.clone(),
            seen: Some(Instant::now()),
        });
    }

    Ok(info)
}

// ============ 播放控制 ============

pub fn control_music_blocking(action: &str, whitelist: &[String]) -> Result<(), String> {
    com_init_current_thread();

    let manager = acquire_manager()?;

    // current 缺失时也走枚举兜底（网易云等）；白名单非空时优先白名单会话，
    // 保证「岛里显示的是酷狗、暂停键暂停的也是酷狗」。
    let session = select_session_for_control(&manager, whitelist)
        .ok_or_else(|| "no active session".to_string())?;

    let result_op = match action {
        "play" => session.TryPlayAsync(),
        "pause" => session.TryPauseAsync(),
        "toggle" => {
            let is_playing = session.GetPlaybackInfo().ok()
                .and_then(|p| p.PlaybackStatus().ok())
                .map(playback_status_to_bool)
                .unwrap_or(false);
            if is_playing { session.TryPauseAsync() } else { session.TryPlayAsync() }
        }
        "stop" => session.TryStopAsync(),
        "next" => session.TrySkipNextAsync(),
        "prev" | "previous" => session.TrySkipPreviousAsync(),
        other => return Err(format!("unknown action: {}", other)),
    };

    let op = result_op.map_err(|e| format!("control op: {}", e))?;
    // **不要等播放器把异步操作跑完**：酷狗这类播放器的 TryPlay/TryPause 异步
    // 经常永远不 Complete，原来等 5s 会让岛里的按钮「点了没反应」—— 用户看到
    // 的就是「暂停键有延迟」。请求已经发出去了就算成功，下一拍轮询会反映真实状态。
    let _ = wait_async(&op, 600);
    Ok(())
}

fn seek_music_blocking(position_sec: f64, whitelist: &[String]) -> Result<(), String> {
    com_init_current_thread();

    let manager = acquire_manager()?;

    // current 缺失时也走枚举兜底（网易云等）
    let session = select_session_for_control(&manager, whitelist)
        .ok_or_else(|| "no active session".to_string())?;

    let ticks = (position_sec * 10_000_000.0) as i64;
    let op = session.TryChangePlaybackPositionAsync(ticks)
        .map_err(|e| format!("TryChangePlaybackPositionAsync: {}", e))?;
    wait_async(&op, 5000).map_err(|e| format!("await seek: {}", e))?;
    Ok(())
}

// ============ 常驻 STA 工作线程 ============
// SMTC 的 IAsyncOperation 完成回调只投递到调用线程的 STA 消息队列，因此所有
// WinRT 调用都必须跑在这条带消息泵的常驻 STA 线程上（eIsland 的 C# 同款架构）。

enum Job {
    Get(Vec<String>, Sender<Result<MusicInfo, String>>),
    Control(String, Vec<String>, Sender<Result<(), String>>),
    Seek(f64, Vec<String>, Sender<Result<(), String>>),
}

static WORKER_TX: OnceLock<Sender<Job>> = OnceLock::new();

fn worker_tx() -> &'static Sender<Job> {
    WORKER_TX.get_or_init(|| {
        let (tx, rx) = channel::<Job>();
        std::thread::Builder::new()
            .name("smtc-sta".into())
            .spawn(move || sta_thread_main(rx))
            .expect("failed to spawn smtc STA thread");
        tx
    })
}

fn sta_thread_main(rx: Receiver<Job>) {
    com_init_current_thread();
    loop {
        pump_messages();
        match rx.recv_timeout(Duration::from_millis(5)) {
            Ok(Job::Get(whitelist, reply)) => {
                let _ = reply.send(get_music_info_blocking(&whitelist));
            }
            Ok(Job::Control(action, whitelist, reply)) => {
                let _ = reply.send(control_music_blocking(&action, &whitelist));
            }
            Ok(Job::Seek(pos, whitelist, reply)) => {
                let _ = reply.send(seek_music_blocking(pos, &whitelist));
            }
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

const JOB_TIMEOUT: Duration = Duration::from_secs(15);

fn send_job<T: Send + 'static>(
    job: Job,
    rx: Receiver<Result<T, String>>,
    what: &str,
) -> Result<T, String> {
    worker_tx()
        .send(job)
        .map_err(|e| format!("smtc worker send ({}): {}", what, e))?;
    rx.recv_timeout(JOB_TIMEOUT)
        .map_err(|e| format!("smtc worker recv ({}): {}", what, e))?
}

// ============ 公共 API ============

pub async fn get_music_info(whitelist: Vec<String>) -> Result<MusicInfo, String> {
    let (tx, rx) = channel::<Result<MusicInfo, String>>();
    tauri::async_runtime::spawn_blocking(move || {
        send_job(Job::Get(whitelist, tx), rx, "get_music")
    })
    .await
    .map_err(|e| format!("spawn_blocking: {}", e))?
}

pub async fn control_music(action: String, whitelist: Vec<String>) -> Result<(), String> {
    let (tx, rx) = channel::<Result<(), String>>();
    tauri::async_runtime::spawn_blocking(move || {
        send_job(Job::Control(action, whitelist, tx), rx, "control")
    })
    .await
    .map_err(|e| format!("spawn_blocking: {}", e))?
}

/// sync 版本供 lib.rs 在 spawn_blocking 中调用
pub fn seek_music(position: f64, whitelist: Vec<String>) -> Result<(), String> {
    let (tx, rx) = channel::<Result<(), String>>();
    send_job(Job::Seek(position, whitelist, tx), rx, "seek")
}

// ============ helpers ============

fn chrono_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 冒烟测试：走与 App 完全相同的工作线程路径，打印完整 JSON 便于诊断。
    #[test]
    fn smoke_get_music_info() {
        let (tx, rx) = channel::<Result<MusicInfo, String>>();
        let info = send_job(Job::Get(Vec::new(), tx), rx, "smoke").expect("get_music_info_blocking failed");
        let json = serde_json::to_string_pretty(&info).unwrap();
        println!("=== SMTC snapshot ===\n{}", json);
        // 不做硬断言 — 此测试用于真机诊断；无会话时 active=false 也算通过
    }

    /// 白名单匹配：大小写不敏感子串，空项/空白名单一律不命中。
    #[test]
    fn whitelist_matching_is_case_insensitive_substring() {
        let wl = vec![
            "kugou".to_string(),
            "QQMusic.exe".to_string(),
            " Folia ".to_string(),
        ];
        assert!(app_matches_whitelist("KugouMusic.exe", &wl));
        assert!(app_matches_whitelist("qqmusic.exe", &wl));
        assert!(app_matches_whitelist("top.izuna.foliamajor_xxx!App", &wl));
        assert!(!app_matches_whitelist("chrome.exe", &wl));
        assert!(!app_matches_whitelist("", &wl));
        assert!(!app_matches_whitelist("kugou", &[]));
        let blanks = vec!["  ".to_string()];
        assert!(!app_matches_whitelist("kugou", &blanks));
    }

    /// 诊断探针：打印 CoInitializeEx 结果并逐秒观察 RequestAsync 状态，最长 20s。
    #[test]
    fn probe_request_async() {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        println!("CoInitializeEx(STA) -> 0x{:08X}", hr.0 as u32);

        let op = match GlobalSystemMediaTransportControlsSessionManager::RequestAsync() {
            Ok(op) => op,
            Err(e) => {
                println!("RequestAsync failed immediately: {}", e);
                return;
            }
        };

        let start = std::time::Instant::now();
        loop {
            pump_messages();
            match op.Status() {
                Ok(st) => {
                    println!("t={}ms status=0x{:08X}", start.elapsed().as_millis(), st.0 as u32);
                    if st == AsyncStatus::Completed {
                        match op.GetResults() {
                            Ok(m) => {
                                let cur = m.GetCurrentSession().ok();
                                let id = cur
                                    .as_ref()
                                    .and_then(|s| s.SourceAppUserModelId().ok())
                                    .map(|h| h.to_string())
                                    .unwrap_or_else(|| "<none>".into());
                                println!("MANAGER OK; current session app = {}", id);
                            }
                            Err(e) => println!("GetResults error: {}", e),
                        }
                        return;
                    }
                }
                Err(e) => {
                    println!("Status() error: {}", e);
                    return;
                }
            }
            if start.elapsed().as_millis() > 20_000 {
                println!("TIMEOUT: RequestAsync still not completed after 20s");
                return;
            }
            std::thread::sleep(Duration::from_millis(1000));
        }
    }
}

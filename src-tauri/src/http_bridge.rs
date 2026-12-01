use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH, Instant};
use tauri::Emitter;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{delete, get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use tower::ServiceBuilder;
use tower_http::limit::RequestBodyLimitLayer;
use uuid::Uuid;
use crate::notifications::NotificationItem;

const BODY_LIMIT: usize = 1024 * 1024; // 1MB
const RATE_LIMIT: f64 = 10.0; // requests per second
const RATE_BURST: f64 = 20.0; // burst size
const TTL_CLEANUP_INTERVAL_SECS: u64 = 5;
const HTTP_ID_BASE: i64 = -(3i64 << 40);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeStatus {
    pub running: bool,
    pub port: u16,
    pub endpoint: String,
    /// 完整 token。
    ///
    /// 只经本地 IPC 返回给设置页做掩码展示；不写日志。启动时**不再轮换**，
    /// 由 `%LOCALAPPDATA%\Tauriisland\bridge-token.txt` 持久化（见 `load_or_create_token`）。
    pub token: String,
    pub item_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateNotificationRequest {
    pub source: String,
    pub app_name: String,
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub ttl: Option<i64>,
    #[serde(default)]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub action_url: Option<String>,
    /// 可选图标：data URL（`data:image/png;base64,…` / jpeg / webp）。
    /// 只走请求体，不接受 URL —— 岛不做任何网络抓取。
    #[serde(default)]
    pub icon: Option<String>,
    /// 是否同时向 Windows 系统通知中心推送一条 toast（缺省 `true`）。
    ///
    /// 显式传 `false` 时只做岛内提醒（与「通知 → 发送通知」总开关同口径），
    /// 适合高频脚本/构建日志这类只希望出现在岛里的通知。
    /// 真正的发送由前端消费 `notifications://system-notify` 事件后调用
    /// `send_notification`，因此仍受设置页总开关约束。
    #[serde(default = "default_system_notification")]
    pub system_notification: bool,
}

/// `system_notification` 的缺省值：老调用方不带这个字段时保持「同时推送系统通知」。
fn default_system_notification() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
pub struct CreateNotificationResponse {
    pub id: i64,
    pub status: &'static str,
    /// 仅在检测到"文本只剩问号"时出现：说明调用方在发送前就把中文编码丢了
    /// （Windows PowerShell 5.1 的 `-Body <字符串>` 按 ISO-8859-1 编码就会这样）。
    /// 这类损失在服务端无法还原，只能在响应里点明原因。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct ErrorResponse {
    error: String,
}

#[derive(Debug, Clone)]
struct StoredItem {
    item: NotificationItem,
    expires_at: i64,
}

type IdempotencyMap = HashMap<(String, String), i64>;

#[derive(Debug, Clone)]
struct RateBucket {
    tokens: f64,
    last_refill: Instant,
}

impl RateBucket {
    fn new() -> Self {
        Self {
            tokens: RATE_BURST,
            last_refill: Instant::now(),
        }
    }

    fn allow(&mut self) -> bool {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_refill).as_secs_f64();
        self.tokens = (self.tokens + elapsed * RATE_LIMIT).min(RATE_BURST);
        self.last_refill = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

struct BridgeInner {
    items: HashMap<i64, StoredItem>,
    idempotency: IdempotencyMap,
    seq: AtomicI64,
    rate: HashMap<String, RateBucket>,
    token: String,
    port: u16,
}

impl BridgeInner {
    fn new(token: String, port: u16) -> Self {
        Self {
            items: HashMap::new(),
            idempotency: HashMap::new(),
            seq: AtomicI64::new(0),
            rate: HashMap::new(),
            token,
            port,
        }
    }

    fn all_items(&self) -> Vec<NotificationItem> {
        let mut v: Vec<NotificationItem> = self.items.values().map(|s| s.item.clone()).collect();
        v.sort_by_key(|item| std::cmp::Reverse(item.created_at));
        v
    }

    fn snapshot(&self, limit: usize) -> Vec<NotificationItem> {
        let mut v = self.all_items();
        v.truncate(limit);
        v
    }

    fn remove(&mut self, id: i64) -> bool {
        if let Some(stored) = self.items.remove(&id) {
            if let Some(ref ext_id) = stored.item.external_id {
                self.idempotency.remove(&(stored.item.source.clone(), ext_id.clone()));
            }
            true
        } else {
            false
        }
    }

    fn expire(&mut self, now: i64) -> Vec<i64> {
        let expired: Vec<i64> = self
            .items
            .iter()
            .filter(|(_, s)| s.expires_at <= now)
            .map(|(&id, _)| id)
            .collect();
        for id in &expired {
            self.remove(*id);
        }
        expired
    }
}

pub struct BridgeState {
    inner: Arc<Mutex<BridgeInner>>,
    app: tauri::AppHandle,
}

#[derive(Default)]
struct BridgeRuntime {
    running: bool,
    port: u16,
    /// 这次启动时用的**首选**端口（实际端口可能因占用而 +N）。
    /// 只用来判断「设置没变、不必重启」——重启会清空内存里的桥接通知。
    preferred: u16,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<bool>>,
}

// 四个字段的默认值都是 `bool`/`u16`/`Option` 的零值，直接派生。

static RUNTIME: LazyLock<Mutex<BridgeRuntime>> = LazyLock::new(|| Mutex::new(BridgeRuntime::default()));
static INNER: LazyLock<Arc<Mutex<BridgeInner>>> =
    LazyLock::new(|| Arc::new(Mutex::new(BridgeInner::new(String::new(), 0))));

type AppState = Arc<BridgeState>;

/// 校验可选图标。
///
/// 只接受 data URL（PNG / JPEG / WebP 的 base64），**不接受 http(s) URL**：
/// 一是岛不该因为一条通知去访问网络，二是远程图标会让通知渲染依赖外部可用性。
/// 上限 64_000 字符（≈48 KB 二进制），足够 128×128 的图标，也避免事件体过大。
fn validate_icon(raw: &str) -> Result<Option<String>, (StatusCode, Json<ErrorResponse>)> {
    const ALLOWED: [&str; 3] = [
        "data:image/png;base64,",
        "data:image/jpeg;base64,",
        "data:image/webp;base64,",
    ];
    const MAX_CHARS: usize = 64_000;

    let value = raw.trim();
    if value.is_empty() {
        // 空串等价于"没有图标"，不算错误（方便调用方把字段常驻在模板里）。
        return Ok(None);
    }
    if value.len() > MAX_CHARS {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: format!(
                    "icon 过长（{} 字符，上限 {}），请先缩到 128×128 左右再 base64",
                    value.len(),
                    MAX_CHARS
                ),
            }),
        ));
    }
    if !ALLOWED.iter().any(|prefix| value.starts_with(prefix)) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: "icon 只接受 data:image/png|jpeg|webp;base64,… 形式（不支持 http(s) URL）"
                    .into(),
            }),
        ));
    }
    let payload = value.split_once("base64,").map(|(_, rest)| rest).unwrap_or("");
    if payload.is_empty() || !payload.len().is_multiple_of(4) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: "icon 的 base64 负载不完整（长度必须是 4 的倍数）".into(),
            }),
        ));
    }
    Ok(Some(value.to_string()))
}

fn validate_request(req: &CreateNotificationRequest, now: i64) -> Result<NotificationItem, (StatusCode, Json<ErrorResponse>)> {
    // 长度一律按**字符**算。按字节算会让中文吃亏：一个汉字 3 字节，
    // 卡 40 字节等于只允许 13 个汉字的应用名，正常应用名会被误判成 400。
    let source_chars = req.source.chars().count();
    if source_chars == 0 || source_chars > 64 {
        return Err((StatusCode::BAD_REQUEST, Json(ErrorResponse { error: "source 长度须 1–64".into() })));
    }
    if !req.source.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
        return Err((StatusCode::BAD_REQUEST, Json(ErrorResponse { error: "source 只允许 [A-Za-z0-9._-]".into() })));
    }
    if req.app_name.trim().is_empty() || req.app_name.chars().count() > 40 {
        return Err((StatusCode::BAD_REQUEST, Json(ErrorResponse { error: "appName 长度须 1–40".into() })));
    }
    if req.title.trim().is_empty() || req.title.chars().count() > 200 {
        return Err((StatusCode::BAD_REQUEST, Json(ErrorResponse { error: "title 长度须 1–200".into() })));
    }
    // 超长正文按字符截断。旧写法 `req.body[..2000]` 是按**字节**切，
    // 中文正文切在字符中间会直接 panic（整个请求线程炸掉）——必须走 char 边界。
    let body: String = if req.body.chars().count() > 2000 {
        req.body.chars().take(2000).collect()
    } else {
        req.body.clone()
    };
    let created_at = match req.created_at {
        Some(t) => t.clamp(now - 86400, now + 300),
        None => now,
    };
    if let Some(ref url) = req.action_url {
        if !url.starts_with("https://") {
            return Err((StatusCode::BAD_REQUEST, Json(ErrorResponse { error: "actionUrl 只允许 https://".into() })));
        }
    }
    if let Some(ref k) = req.idempotency_key {
        if k.chars().count() > 128 {
            return Err((StatusCode::BAD_REQUEST, Json(ErrorResponse { error: "idempotencyKey 长度须 ≤128".into() })));
        }
    }

    let title = req.title.replace(['\n', '\r'], " ");

    let icon = match req.icon.as_deref() {
        Some(raw) => validate_icon(raw)?,
        None => None,
    };

    Ok(NotificationItem {
        id: 0,
        app_id: format!("ipc:{}", req.source),
        app_name: req.app_name.clone(),
        title,
        body,
        created_at,
        kind: "ipc".into(),
        source: "ipc".into(),
        external_id: req.idempotency_key.clone(),
        icon,
    })
}

fn validate_host(headers: &HeaderMap, expected_port: u16) -> Result<(), (StatusCode, Json<ErrorResponse>)> {
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let ok = host == format!("127.0.0.1:{}", expected_port)
        || host == format!("localhost:{}", expected_port);
    if ok {
        Ok(())
    } else {
        Err((StatusCode::BAD_REQUEST, Json(ErrorResponse { error: "bad host".into() })))
    }
}

fn validate_token(headers: &HeaderMap, expected: &str) -> Result<(), (StatusCode, Json<ErrorResponse>)> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if auth == format!("Bearer {}", expected) {
        Ok(())
    } else {
        Err((StatusCode::UNAUTHORIZED, Json(ErrorResponse { error: "unauthorized".into() })))
    }
}

async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "ok": true, "version": 1 }))
}

/// 判断一段文本是否"只剩问号"。
///
/// 典型来源：Windows PowerShell 5.1 的 `Invoke-RestMethod -Body <字符串>` 会把请求体
/// 按 ISO-8859-1 编码，任何非 ASCII 字符在**离开客户端之前**就已经变成 `?`（0x3F）。
/// 服务端拿到的就是问号本身，没有任何信息可以还原 —— 所以只能识别出来并提示调用方。
fn looks_lossy(value: &str) -> bool {
    let trimmed = value.trim();
    let mut count = 0usize;
    for ch in trimmed.chars() {
        if ch != '?' {
            return false;
        }
        count += 1;
        if count >= 2 {
            return true;
        }
    }
    false
}

async fn create_notification(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateNotificationRequest>,
) -> Result<(StatusCode, Json<CreateNotificationResponse>), (StatusCode, Json<ErrorResponse>)> {
    let (port, token) = {
        let inner = state.inner.lock().unwrap();
        (inner.port, inner.token.clone())
    };

    validate_host(&headers, port)?;
    validate_token(&headers, &token)?;

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;

    let mut item = validate_request(&req, now)?;

    let ttl = req.ttl.unwrap_or(3600).clamp(1, 86400);

    // 编码丢失检测：只在真的"全是问号"时提示，不拦请求（用户可能就想发问号）。
    let lossy: Vec<&str> = [
        ("app_name", item.app_name.as_str()),
        ("title", item.title.as_str()),
        ("body", item.body.as_str()),
    ]
    .iter()
    .filter(|(_, value)| looks_lossy(value))
    .map(|(name, _)| *name)
    .collect();
    let warning = if lossy.is_empty() {
        None
    } else {
        Some(format!(
            "{} 只剩下 '?': 请求体里的中文很可能在客户端就被编码丢了（Windows PowerShell 5.1 的 \
             `Invoke-RestMethod -Body <字符串>` 按 ISO-8859-1 发送，非 ASCII 字符会变成 '?'）。\
             请改发 UTF-8 字节: `-Body ([System.Text.Encoding]::UTF8.GetBytes($json))`，\
             或用仓库里的 scripts/push-notification.ps1（5.1 / 7 都能用）。",
            lossy.join(" / ")
        ))
    };

    let mut inner = state.inner.lock().unwrap();

    let bucket = inner.rate.entry(req.source.clone()).or_insert_with(RateBucket::new);
    if !bucket.allow() {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            Json(ErrorResponse { error: "rate limit".into() }),
        ));
    }

    if let Some(ref key) = req.idempotency_key {
        if let Some(&existing_id) = inner.idempotency.get(&(req.source.clone(), key.clone())) {
            let expires_at = now + ttl;
            item.id = existing_id;
            inner.items.insert(
                existing_id,
                StoredItem {
                    item: item.clone(),
                    expires_at,
                },
            );
            let app = state.app.clone();
            drop(inner);
            let _ = app.emit("notifications://updated", &item);
            return Ok((
                StatusCode::CREATED,
                Json(CreateNotificationResponse {
                    id: existing_id,
                    status: "updated",
                    warning: warning.clone(),
                }),
            ));
        }
    }

    let seq = inner.seq.fetch_add(1, Ordering::Relaxed);
    let id = HTTP_ID_BASE - seq;
    item.id = id;

    let expires_at = now + ttl;
    inner.items.insert(id, StoredItem { item: item.clone(), expires_at });

    if let Some(ref key) = req.idempotency_key {
        inner.idempotency.insert((req.source.clone(), key.clone()), id);
    }

    let app = state.app.clone();
    drop(inner);

    let _ = app.emit("notifications://incoming", &item);

    // 系统通知（Windows toast）交给前端发：`send_notification` 命令在 Rust 侧，
    // 但「通知 → 发送通知」总开关只存在于前端设置里，由前端消费事件时一并判断。
    // 幂等覆盖（updated）不重复弹系统通知，避免同一 key 反复刷屏。
    if req.system_notification {
        let _ = app.emit(
            "notifications://system-notify",
            serde_json::json!({
                "id": id,
                "appName": item.app_name,
                "title": item.title,
                "body": item.body,
            }),
        );
    }

    Ok((
        StatusCode::CREATED,
        Json(CreateNotificationResponse { id, status: "created", warning }),
    ))
}

async fn delete_notification(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<StatusCode, (StatusCode, Json<ErrorResponse>)> {
    let (port, token) = {
        let inner = state.inner.lock().unwrap();
        (inner.port, inner.token.clone())
    };

    validate_host(&headers, port)?;
    validate_token(&headers, &token)?;

    let removed = {
        let mut inner = state.inner.lock().unwrap();
        inner.remove(id)
    };

    if removed {
        let app = state.app.clone();
        let _ = app.emit("notifications://withdrawn", serde_json::json!({"id": id}));
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err((
            StatusCode::NOT_FOUND,
            Json(ErrorResponse { error: "not found".into() }),
        ))
    }
}

async fn list_notifications(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<NotificationItem>>, (StatusCode, Json<ErrorResponse>)> {
    let (port, token) = {
        let inner = state.inner.lock().unwrap();
        (inner.port, inner.token.clone())
    };

    validate_host(&headers, port)?;
    validate_token(&headers, &token)?;

    let items = {
        let inner = state.inner.lock().unwrap();
        inner.all_items()
    };
    Ok(Json(items))
}

fn bridge_json_path() -> Option<std::path::PathBuf> {
    std::env::var("LOCALAPPDATA")
        .ok()
        .map(|d| std::path::Path::new(&d).join("Tauriisland").join("bridge.json"))
}

/// token 单独存一个文件：`shutdown()` 会删 `bridge.json`（关桥 = 不再对外公布端口），
/// 但 token 必须活过重启 —— 否则「启动应用不刷新 Token」这条永远做不到。
fn bridge_token_path() -> Option<std::path::PathBuf> {
    std::env::var("LOCALAPPDATA")
        .ok()
        .map(|d| std::path::Path::new(&d).join("Tauriisland").join("bridge-token.txt"))
}

fn valid_token(value: &str) -> Option<String> {
    let token = value.trim();
    if (8..=128).contains(&token.len()) && !token.chars().any(|c| c.is_whitespace()) {
        Some(token.to_string())
    } else {
        None
    }
}

fn read_token_file() -> Option<String> {
    let path = bridge_token_path()?;
    valid_token(&std::fs::read_to_string(path).ok()?)
}

fn save_token_file(token: &str) -> Result<(), String> {
    let path = bridge_token_path().ok_or("LOCALAPPDATA 未设置")?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {}", e))?;
    }
    let tmp = path.with_extension("txt.tmp");
    std::fs::write(&tmp, token.as_bytes()).map_err(|e| format!("写临时文件失败: {}", e))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("rename 失败: {}", e))?;
    Ok(())
}

/// 老版本只把 token 写在 `bridge.json` 里。升级后第一次启动读它兜底，
/// 之后一律以 `bridge-token.txt` 为准。
fn read_token_from_bridge_json() -> Option<String> {
    let raw = std::fs::read_to_string(bridge_json_path()?).ok()?;
    let parsed: BridgeJson = serde_json::from_str(&raw).ok()?;
    if parsed.version != 1 {
        return None;
    }
    valid_token(&parsed.token)
}

/// 读已保存的 token；没有才生成一次并落盘。
///
/// 这是「启动应用不刷新 Token」的实现：只有第一次运行（或文件被删）才会生成新值。
fn load_or_create_token() -> Result<String, String> {
    if let Some(token) = read_token_file() {
        return Ok(token);
    }
    if let Some(token) = read_token_from_bridge_json() {
        // 顺手迁移到新文件，避免下次还要读旧结构
        let _ = save_token_file(&token);
        return Ok(token);
    }
    let token = Uuid::new_v4().to_string();
    save_token_file(&token)?;
    Ok(token)
}

#[derive(Serialize, Deserialize)]
struct BridgeJson {
    version: u8,
    port: u16,
    token: String,
    endpoint: String,
}

fn write_bridge_json(port: u16, token: &str) -> Result<(), String> {
    let path = bridge_json_path().ok_or("LOCALAPPDATA 未设置")?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {}", e))?;
    }
    let data = BridgeJson {
        version: 1,
        port,
        token: token.to_string(),
        endpoint: format!("http://127.0.0.1:{}", port),
    };
    let json = serde_json::to_string_pretty(&data).map_err(|e| format!("序列化失败: {}", e))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json.as_bytes()).map_err(|e| format!("写临时文件失败: {}", e))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("rename 失败: {}", e))?;
    Ok(())
}

fn remove_bridge_json() {
    if let Some(path) = bridge_json_path() {
        let _ = std::fs::remove_file(&path);
    }
}

pub async fn set_http_bridge(
    app: tauri::AppHandle,
    enabled: bool,
    port: Option<u16>,
) -> Result<BridgeStatus, String> {
    if !enabled {
        shutdown().await?;
        return Ok(status());
    }

    // 幂等：已经按同一个首选端口跑着就直接返回状态。
    // 为什么必须先判一次：桥接通知只活在 BridgeInner（内存）里，重启服务等于全部清空；
    // 而 set_http_bridge 会被「设置变一下」「设置卡挂载」多次调用，不能每次都重启。
    let preferred = port.unwrap_or(32110);
    let already_running = {
        let rt = RUNTIME.lock().unwrap();
        rt.running && rt.preferred == preferred
    };
    if already_running {
        return Ok(status());
    }

    // 配置真的变了（或端口变了）→ 先关再按新参数起
    let need_shutdown = {
        let rt = RUNTIME.lock().unwrap();
        rt.running
    };
    if need_shutdown {
        shutdown().await?;
    }

    let dir = std::env::var("LOCALAPPDATA").map_err(|_| "LOCALAPPDATA 未设置")?;
    let base_dir = std::path::Path::new(&dir).join("Tauriisland");
    std::fs::create_dir_all(&base_dir).map_err(|e| format!("创建目录失败: {}", e))?;

    let (std_listener, actual_port) = try_bind_ports(preferred)?;
    std_listener.set_nonblocking(true).map_err(|e| format!("set_nonblocking: {}", e))?;
    let listener = tokio::net::TcpListener::from_std(std_listener)
        .map_err(|e| format!("into tokio listener: {}", e))?;

    // 不再每次启动都换：读 `bridge-token.txt`，没有才生成。
    let token = load_or_create_token()?;

    write_bridge_json(actual_port, &token)?;

    {
        let mut inner = INNER.lock().unwrap();
        *inner = BridgeInner::new(token.clone(), actual_port);
    }

    let state = Arc::new(BridgeState {
        inner: INNER.clone(),
        app: app.clone(),
    });

    let protected = Router::new()
        .route("/v1/notifications", post(create_notification))
        .route("/v1/notifications", get(list_notifications))
        // 外部链接页展示的正式入口。`/v1/notifications` 保留（已有脚本在用），
        // 两条路径等价，都指向同一个 `create_notification`。
        .route("/tauriisland/notify", post(create_notification))
        // axum 0.7 的路径参数语法是 `:id`（0.8 才改成 `{id}`）。
        // 写成 `{id}` 只会被当成字面量段，DELETE 永远 404。
        .route("/v1/notifications/:id", delete(delete_notification))
        .layer(ServiceBuilder::new().layer(RequestBodyLimitLayer::new(BODY_LIMIT)));

    let router = Router::new()
        .route("/health", get(health))
        .merge(protected)
        .with_state(state.clone());

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<bool>();

    tokio::spawn(async move {
        axum::serve(listener, router.into_make_service())
            .with_graceful_shutdown(async {
                let _ = shutdown_rx.await;
            })
            .await
            .ok();
    });

    {
        let mut rt = RUNTIME.lock().unwrap();
        rt.running = true;
        rt.port = actual_port;
        rt.preferred = preferred;
        rt.shutdown_tx = Some(shutdown_tx);
    }

    start_ttl_cleanup(app.clone());

    let _ = app.emit("notifications://bridge-status", status());

    Ok(status())
}

fn try_bind_ports(preferred: u16) -> Result<(std::net::TcpListener, u16), String> {
    for offset in 0..10 {
        let port = preferred.saturating_add(offset);
        match std::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))) {
            Ok(l) => return Ok((l, port)),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => continue,
            Err(e) => return Err(format!("绑定端口 {} 失败: {}", port, e)),
        }
    }
    Err(format!(
        "端口 {}–{} 全部被占用",
        preferred,
        preferred + 9
    ))
}

pub async fn shutdown() -> Result<(), String> {
    let tx = {
        let mut rt = RUNTIME.lock().unwrap();
        if !rt.running {
            return Ok(());
        }
        rt.running = false;
        // 清掉首选端口，否则「关掉再开」会命中幂等分支，永远起不来
        rt.preferred = 0;
        rt.shutdown_tx.take()
    };
    if let Some(tx) = tx {
        let _ = tx.send(true);
    }
    // 只删端口发现文件；`bridge-token.txt` 必须留着，否则下次启动 token 就轮换了
    remove_bridge_json();
    {
        let mut inner = INNER.lock().unwrap();
        inner.items.clear();
        inner.idempotency.clear();
        inner.rate.clear();
    }
    Ok(())
}

/// 重新生成 token：只更新内存里的 `INNER.token` + 落盘，**不重启监听**。
///
/// 为什么不能重启：桥接通知只活在 `BridgeInner` 里，重启会把内存里所有桥接通知清空
/// （见 `set_http_bridge` 的幂等注释）。token 是每次请求从 `INNER` 现读的，
/// 改完立刻生效：旧 token 下一次请求就 401，新 token 马上可用。
pub fn regenerate_token() -> Result<BridgeStatus, String> {
    let running = {
        let rt = RUNTIME.lock().unwrap();
        rt.running
    };
    if !running {
        return Err("HTTP 回环桥未启动".into());
    }

    let token = Uuid::new_v4().to_string();
    save_token_file(&token)?;

    let port = {
        let rt = RUNTIME.lock().unwrap();
        rt.port
    };
    {
        let mut inner = INNER.lock().unwrap_or_else(|e| e.into_inner());
        inner.token = token.clone();
    }
    // bridge.json 是给外部程序发现端口用的副本；写失败不影响本次轮换。
    let _ = write_bridge_json(port, &token);

    Ok(status())
}

pub fn status() -> BridgeStatus {
    let rt = RUNTIME.lock().unwrap();
    let inner = INNER.lock().unwrap();
    BridgeStatus {
        running: rt.running,
        port: rt.port,
        endpoint: if rt.running {
            format!("http://127.0.0.1:{}", rt.port)
        } else {
            String::new()
        },
        token: if rt.running {
            inner.token.clone()
        } else {
            String::new()
        },
        item_count: inner.items.len(),
    }
}

pub fn snapshot(limit: usize) -> Vec<NotificationItem> {
    let inner = INNER.lock().unwrap();
    inner.snapshot(limit)
}

/// 把一条「不是 HTTP 推来的」通知塞进同一个内存列表并广播出去。
///
/// 聊天来源（微信 / 飞书的 UIA 会话列表）走这里：列表合并、TTL 过期、撤回事件
/// 全部复用现成的一套，前端也只认 `notifications://incoming`。
///
/// `id_base` 决定 id 空间（微信 `-(1i64 << 40)`、飞书 `-(2i64 << 40)`），
/// 和 HTTP 的 `-(3i64 << 40)` 共享同一个 `seq` 计数器 —— id 仍然互不重叠。
pub(crate) fn push_external(
    app: &tauri::AppHandle,
    id_base: i64,
    mut item: NotificationItem,
    ttl_secs: i64,
) -> i64 {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let ttl = ttl_secs.clamp(1, 86_400 * 7);

    let id = {
        let mut inner = INNER.lock().unwrap_or_else(|e| e.into_inner());
        let seq = inner.seq.fetch_add(1, Ordering::Relaxed);
        let id = id_base - seq;
        item.id = id;
        inner.items.insert(
            id,
            StoredItem {
                item: item.clone(),
                expires_at: now + ttl,
            },
        );
        id
    };

    let _ = app.emit("notifications://incoming", &item);
    id
}

fn start_ttl_cleanup(app: tauri::AppHandle) {
    let inner = INNER.clone();

    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(TTL_CLEANUP_INTERVAL_SECS)).await;

            let running = {
                let rt = RUNTIME.lock().unwrap();
                rt.running
            };
            if !running {
                break;
            }

            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;

            let expired = {
                let mut inner = inner.lock().unwrap();
                inner.expire(now)
            };

            for id in expired {
                let _ = app.emit("notifications://withdrawn", serde_json::json!({"id": id}));
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn icon_accepts_png_data_url() {
        let value = "data:image/png;base64,iVBORw0KGgo=";
        assert_eq!(validate_icon(value).unwrap().as_deref(), Some(value));
    }

    #[test]
    fn icon_blank_means_no_icon() {
        assert!(validate_icon("   ").unwrap().is_none());
        assert!(validate_icon("").unwrap().is_none());
    }

    #[test]
    fn icon_rejects_remote_url() {
        // 岛不抓网络：http(s) URL 与别的 MIME 一律拒
        assert!(validate_icon("https://example.com/icon.png").is_err());
        assert!(validate_icon("data:text/html;base64,PGI+").is_err());
    }

    #[test]
    fn icon_rejects_broken_base64() {
        assert!(validate_icon("data:image/png;base64,abc").is_err());
        assert!(validate_icon("data:image/png;base64,").is_err());
    }

    #[test]
    fn token_validation_accepts_uuid() {
        let token = "550e8400-e29b-41d4-a716-446655440000";
        assert_eq!(valid_token(token).as_deref(), Some(token));
        assert_eq!(valid_token(&format!("  {token}\n")).as_deref(), Some(token));
    }

    #[test]
    fn token_validation_rejects_short_or_spaced() {
        assert!(valid_token("").is_none());
        assert!(valid_token("short").is_none());
        assert!(valid_token("has space inside").is_none());
    }

    #[test]
    fn icon_rejects_oversize() {
        let big = format!("data:image/png;base64,{}", "A".repeat(64_000));
        assert!(validate_icon(&big).is_err());
    }

    #[test]
    fn system_notification_defaults_to_true() {
        // 老调用方（不带这个字段）行为不变：仍会推送系统通知
        let req: CreateNotificationRequest =
            serde_json::from_str(r#"{"source":"test","app_name":"脚本","title":"hi"}"#).unwrap();
        assert!(req.system_notification);
    }

    #[test]
    fn system_notification_can_be_disabled() {
        let req: CreateNotificationRequest = serde_json::from_str(
            r#"{"source":"test","app_name":"脚本","title":"hi","system_notification":false}"#,
        )
        .unwrap();
        assert!(!req.system_notification);
    }
}

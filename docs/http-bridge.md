# HTTP 回环桥接入

启用后，外部应用可通过本地 HTTP 接口推送通知到岛。适用于构建脚本、监控工具、自动化任务等场景。

## 用仓库自带脚本推送（推荐）

`scripts\push-notification.ps1` 会自动读 `bridge.json` 里的端口和 Token，并用 **UTF-8 字节**发送正文。

这一步不是可选的：Windows PowerShell 5.1 会把**字符串** body 按 ISO-8859-1 编码，中文在离开本机之前就已经变成 `?`（0x3F），服务端无法还原。自带脚本绕开了这个坑，所以优先用它。

同一段 `Invoke-RestMethod` 代码、同一个服务端，只是解释器不同，`GET /v1/notifications` 读回的 `app_name` 实测：

| 解释器 | 读回值 | 码点 |
|---|---|---|
| `powershell.exe`（Windows PowerShell 5.1.26100） | `????` | 63,63,63,63 |
| `pwsh`（PowerShell 7.6） | `测试脚本` | 27979,35797,33050,26412 |

所以两条路任选：**用 `pwsh` 跑原代码**，或者 **在 5.1 里把 JSON 转成 UTF-8 字节**（只改一行）：

```powershell
$json  = @{ source="test"; app_name="测试脚本"; title="Hello"; body="这是一条测试通知"; ttl=60 } | ConvertTo-Json
$bytes = [System.Text.Encoding]::UTF8.GetBytes($json)   # ← 就这一行
Invoke-RestMethod -Method Post -Uri "$($cfg.endpoint)/v1/notifications" `
    -Headers @{ Authorization = "Bearer $($cfg.token)" } `
    -ContentType "application/json; charset=utf-8" -Body $bytes
```

注意 `ConvertTo-Json` **不会**把中文转义成 `\uXXXX`（5.1 也不转），所以"里面是转义字符、应该没事"是误解 —— 到达 `-Body` 的已经是裸中文字符串。

```powershell
# 前提：应用在运行，且设置里开过一次「启用 HTTP 回环桥」
powershell -ExecutionPolicy Bypass -File scripts\push-notification.ps1 `
    -AppName "构建机器人" -Title "构建完成" -Body "18 个测试通过，耗时 12 秒。"
# 可选：-Ttl 30（秒后自动撤回）、-IdempotencyKey build-42（同键复用同一条）、-DryRun（只看 endpoint/token）
```

PowerShell 7 同样可用：`pwsh -File scripts\push-notification.ps1 -Title "Hello"`。

## 启用方式

1. 打开设置 → 通知 → 本地通知接口
2. 开启「启用 HTTP 回环桥」
3. 记下端口（默认 32110）和 Token（每次启动轮换）

开启一次就会写进设置，**之后每次启动应用都会自动把桥拉起来**，不用再进设置页。上次用过的端口被占用时会自动往后顺延（最多 +10），以 `bridge.json` 里的 `port` 为准。

## 服务发现

桥接信息存储在 `%LOCALAPPDATA%\Tauriisland\bridge.json`：

```json
{
  "version": 1,
  "port": 32110,
  "token": "uuid-token-here",
  "endpoint": "http://127.0.0.1:32110"
}
```

## 接口规范

### 推送通知

```http
POST /v1/notifications
Authorization: Bearer <token>
Content-Type: application/json

{
  "source": "build-script",
  "app_name": "构建脚本",
  "title": "构建完成",
  "body": "项目 Tauriisland 构建成功，耗时 2m 30s",
  "ttl": 3600,
  "idempotency_key": "build-12345"
}
```

字段说明：
- `source`：来源标识（1-64 字符，仅允许 `[A-Za-z0-9._-]`）
- `app_name`：显示名称（1-40 字符）
- `title`：标题（1-200 字符，换行会被替换为空格）
- `body`：正文（≤2000 字符，超长自动截断）
- `ttl`：存活时间（秒，1-86400，默认 3600）
- `idempotency_key`：幂等键（≤128 字符，同 source 下重复提交会覆盖而非新增）
- `action_url`：点击后打开的 URL（仅允许 `https://`）
- `created_at`：创建时间（Unix 秒，默认当前时间）
- `icon`：**可选应用图标**，必须是 data URL（`data:image/png;base64,…`、`jpeg`、`webp`），
  ≤64000 字符；有图标时画在提醒里**蓝色竖线的左侧**（32×32）。**不接受 http(s) URL** ——
  岛不会为了一条通知去访问网络。空串等于没有图标。建议先把图缩到 128×128 再 base64。
  仓库脚本可以直接传文件：`-Icon .\assets\icon.png`（按扩展名自动定 MIME）。

成功返回 `201`：

```json
{ "id": -3298534883328, "status": "created" }
```

带 `idempotency_key` 且命中同一条时 `status` 变成 `"updated"`（复用同一个 `id`）。

如果服务端发现 `app_name` / `title` / `body` 里**有字段只剩下 `?`**，会额外返回一个 `warning` 字段，直接把原因和改法写清楚：

```json
{
  "id": -3298534883328,
  "status": "created",
  "warning": "app_name / body 只剩下 '?': 请求体里的中文很可能在客户端就被编码丢了……"
}
```

看到这个 `warning` 就说明中文在**发送端**已经变成问号（服务端无法还原），按提示改成发送 UTF-8 字节即可，见上文「用仓库自带脚本推送」。

### 撤回通知

```http
DELETE /v1/notifications/-3298534883328
Authorization: Bearer <token>
```

`{id}` 就是 POST 返回的那个 `id`（桥接通知都是负数，别漏掉前面的减号）。撤回成功返回 `204`，条目不存在返回 `404`。

### 列出当前通知

```http
GET /v1/notifications
Authorization: Bearer <token>
```

返回一个**裸 JSON 数组**（不是 `{ "items": [...] }`），元素字段是 snake_case，与 POST 入参同名：

```json
[{ "id": -3298534883328, "app_id": "ipc:build-script", "app_name": "构建脚本",
   "title": "构建完成", "body": "…", "created_at": 1795783471,
   "kind": "ipc", "source": "ipc" }]
```

### 健康检查

```http
GET /health
```

返回 `{"ok": true, "version": 1}`，无需鉴权。

## 示例脚本

### PowerShell

```powershell
$cfg = Get-Content "$env:LOCALAPPDATA\Tauriisland\bridge.json" -Raw | ConvertFrom-Json
$headers = @{ Authorization = "Bearer $($cfg.token)" }

$body = @{
    source   = "test"
    app_name = "测试脚本"
    title    = "Hello from PowerShell"
    body     = "这是一条测试通知"
    ttl      = 60
} | ConvertTo-Json

# ⚠️ 中文必须显式转成 UTF-8 字节再发。
# Windows PowerShell 5.1 里 `-Body <字符串>` 会按 ISO-8859-1 发送，中文到服务端
# 会全部变成 "?"（标题/正文显示成问号就是这个原因，不是岛的问题）。
# PowerShell 7（pwsh）默认就是 UTF-8，这行加上也无害。
$bytes = [System.Text.Encoding]::UTF8.GetBytes($body)

Invoke-RestMethod -Method Post -Uri "$($cfg.endpoint)/v1/notifications" `
    -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bytes
```

### Python

```python
import json
import os
import urllib.request

bridge_path = os.path.expandvars(r"%LOCALAPPDATA%\Tauriisland\bridge.json")
with open(bridge_path) as f:
    cfg = json.load(f)

data = json.dumps({
    "source": "python-script",
    "app_name": "Python 脚本",
    "title": "任务完成",
    "body": "数据处理完毕",
    "ttl": 300
}).encode()

req = urllib.request.Request(
    f"{cfg['endpoint']}/v1/notifications",
    data=data,
    headers={
        "Authorization": f"Bearer {cfg['token']}",
        "Content-Type": "application/json"
    },
    method="POST"
)

with urllib.request.urlopen(req) as resp:
    print(resp.read().decode())
```

### curl

```bash
# 先读取配置
PORT=$(jq -r .port "%LOCALAPPDATA%\Tauriisland\bridge.json")
TOKEN=$(jq -r .token "%LOCALAPPDATA%\Tauriisland\bridge.json")

curl -X POST "http://127.0.0.1:$PORT/v1/notifications" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "source": "cli",
    "app_name": "命令行",
    "title": "通知标题",
    "body": "通知正文",
    "ttl": 120
  }'
```

## 安全说明

- 服务只绑定 `127.0.0.1`，不暴露到网络
- Token 每次启动轮换，关闭桥接后立即失效
- 请求必须携带正确的 `Authorization` 头：缺失或错误返回 `401`
- `Host` 头必须是 `127.0.0.1:<端口>` 或 `localhost:<端口>`（挡 DNS rebinding），否则返回 `400`
- 请求体上限 1 MiB；速率限制每个 source 10 请求/秒，突发上限 20，超出返回 `429`

---

返回 [README](../README.md) · [文档索引](README.md)

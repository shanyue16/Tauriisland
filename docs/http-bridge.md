# HTTP 回环桥接入

启用后，外部应用可通过本地 HTTP 接口推送通知到岛。适用于构建脚本、监控工具、自动化任务等场景。

## 用仓库自带脚本推送（推荐）

`scripts\push-notification.ps1` 会自动读 `bridge.json` 里的端口与 `bridge-token.txt` 里的 Token（旧版没有 Token 文件时回退到 `bridge.json`），并用 **UTF-8 字节**发送正文。

这一步不是可选的：Windows PowerShell 5.1 会把**字符串** body 按 ISO-8859-1 编码，中文在离开本机之前就已经变成 `?`（0x3F），服务端无法还原。自带脚本绕开了这个坑，所以优先用它。

同一段 `Invoke-RestMethod` 代码、同一个服务端，只是解释器不同，`GET /v1/notifications` 读回的 `app_name` 实测：

| 解释器 | 读回值 | 码点 |
|---|---|---|
| `powershell.exe`（Windows PowerShell 5.1.26100） | `????` | 63,63,63,63 |
| `pwsh`（PowerShell 7.6） | `测试脚本` | 27979,35797,33050,26412 |

所以两条路任选：**用 `pwsh` 跑原代码**，或者 **在 5.1 里把 JSON 转成 UTF-8 字节**（只改一行）：

```powershell
$dir   = Join-Path $env:LOCALAPPDATA "Tauriisland"
$cfg   = Get-Content "$dir\bridge.json" -Raw | ConvertFrom-Json
$token = (Get-Content "$dir\bridge-token.txt" -Raw).Trim()   # 旧版可回退 $cfg.token
$json  = @{ source="test"; app_name="测试脚本"; title="Hello"; body="这是一条测试通知"; ttl=60 } | ConvertTo-Json
$bytes = [System.Text.Encoding]::UTF8.GetBytes($json)   # ← 就这一行
Invoke-RestMethod -Method Post -Uri "$($cfg.endpoint)/tauriisland/notify" `
    -Headers @{ Authorization = "Bearer $token" } `
    -ContentType "application/json; charset=utf-8" -Body $bytes
```

注意 `ConvertTo-Json` **不会**把中文转义成 `\uXXXX`（5.1 也不转），所以"里面是转义字符、应该没事"是误解 —— 到达 `-Body` 的已经是裸中文字符串。

```powershell
# 前提：应用在运行，且设置里开过一次「启用 HTTP 回环桥」
powershell -ExecutionPolicy Bypass -File scripts\push-notification.ps1 `
    -AppName "构建机器人" -Title "构建完成" -Body "18 个测试通过，耗时 12 秒。"
# 可选：-Ttl 30（秒后自动撤回）、-IdempotencyKey build-42（同键复用同一条）、
#       -SystemNotification（额外弹 Windows 通知，不受岛内「发送通知」开关限制）、-DryRun（只看 endpoint/token）
```

PowerShell 7 同样可用：`pwsh -File scripts\push-notification.ps1 -Title "Hello"`。

## 启用方式

1. 打开设置 → 外部链接 → HTTP 回环桥
2. 开启「启用 HTTP 回环桥」
3. 记下接口地址（默认 `http://127.0.0.1:32110/tauriisland/notify`）；Token 可在卡片里复制

Token 第一次启用时生成，之后保存在 `%LOCALAPPDATA%\Tauriisland\bridge-token.txt`，**重启应用不会变化**。卡片上的「重新生成」会立刻换掉 Token：旧 Token 的下一次请求直接 401，正在监听的端口不变，内存里还没读走的桥接通知也不会丢。

开启一次就会写进设置，**之后每次启动应用都会自动把桥拉起来**，不用再进设置页。上次用过的端口被占用时会自动往后顺延（最多 +10），以 `bridge.json` 里的 `port` 为准。

## 服务发现

运行中的桥会把实际端口写到 `%LOCALAPPDATA%\Tauriisland\bridge.json`（关闭桥或退出应用时删除）：

```json
{
  "version": 1,
  "port": 32110,
  "endpoint": "http://127.0.0.1:32110",
  "token": "uuid-token-here"
}
```

这里的 `token` 只是副本；**权威值单独保存在 `bridge-token.txt`**（UTF-8 纯文本，一个 UUID）。脚本请优先读这个文件：

```powershell
$token = (Get-Content "$env:LOCALAPPDATA\Tauriisland\bridge-token.txt" -Raw).Trim()
```

两者同时存在时以 `bridge-token.txt` 为准 —— 重新生成 Token 时会同时更新两处，但 `bridge.json` 只在桥运行时存在。

## 接口规范

### 推送通知

```http
POST /tauriisland/notify
Authorization: Bearer <token>
Content-Type: application/json

{
  "source": "build-script",
  "app_name": "构建脚本",
  "title": "构建完成",
  "body": "项目 Tauriisland 构建成功，耗时 2m 30s",
  "ttl": 3600,
  "idempotency_key": "build-12345",
  "system_notification": true
}
```

`POST /v1/notifications` 是等价的旧路径（已有脚本继续可用），两条路径行为完全一致。

字段说明：
- `source`：来源标识（1-64 字符，仅允许 `[A-Za-z0-9._-]`）
- `app_name`：显示名称（1-40 字符）
- `title`：标题（1-200 字符，换行会被替换为空格）
- `body`：正文（≤2000 字符，超长自动截断）
- `ttl`：存活时间（秒，1-86400，默认 3600）
- `idempotency_key`：幂等键（≤128 字符，同 source 下重复提交会覆盖而非新增）
- `action_url`：点击后打开的 URL（仅允许 `https://`）
- `created_at`：创建时间（Unix 秒，默认当前时间）
- `system_notification`：**可选**，是否额外向 Windows 通知中心推送一条 toast，默认 `false`。
  不传或传 `false` 时这条通知只出现在岛内（适合高频脚本、构建日志）；传 `true` 时直接弹系统通知，
  **不受设置页「通知 → 发送通知」总开关限制**（请求显式点名要系统通知，与全局开关不是同一层语义）。
  幂等覆盖（`updated`）不会重复弹系统通知。
  弹出去的那条 toast 也**不会**再作为「Windows 通知」记录回流到岛内列表：本应用自己
  （AUMID `com.tauriisland.app`）产生的系统通知一律跳过，列表里只留 HTTP 这一条。
- `icon`：**可选应用图标**，必须是 data URL（`data:image/png;base64,…`、`jpeg`、`webp`），
  ≤64000 字符；有图标时画在提醒里**蓝色竖线的左侧**（32×32）。**不接受 http(s) URL** ——
  岛不会为了一条通知去访问网络。空串等于没有图标。建议先把图缩到 128×128 再 base64。
  仓库脚本可以直接传文件：`-Icon .\assets\icon.png`（按扩展名自动定 MIME），
  要同时弹系统通知则加 `-SystemNotification`。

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
$dir   = Join-Path $env:LOCALAPPDATA "Tauriisland"
$cfg   = Get-Content "$dir\bridge.json" -Raw | ConvertFrom-Json
$token = (Get-Content "$dir\bridge-token.txt" -Raw).Trim()
$headers = @{ Authorization = "Bearer $token" }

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

Invoke-RestMethod -Method Post -Uri "$($cfg.endpoint)/tauriisland/notify" `
    -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bytes
```

### Python

```python
import json
import os
import urllib.request

root = os.path.expandvars(r"%LOCALAPPDATA%\Tauriisland")
with open(os.path.join(root, "bridge.json")) as f:
    cfg = json.load(f)
with open(os.path.join(root, "bridge-token.txt")) as f:
    token = f.read().strip()

data = json.dumps({
    "source": "python-script",
    "app_name": "Python 脚本",
    "title": "任务完成",
    "body": "数据处理完毕",
    "ttl": 300
}).encode()

req = urllib.request.Request(
    f"{cfg['endpoint']}/tauriisland/notify",
    data=data,
    headers={
        "Authorization": f"Bearer {token}",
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
ROOT="%LOCALAPPDATA%/Tauriisland"
PORT=$(jq -r .port "$ROOT/bridge.json")
# Token 权威来源是 bridge-token.txt；旧版没有该文件时退回 bridge.json
TOKEN=$(cat "$ROOT/bridge-token.txt" 2>/dev/null || jq -r .token "$ROOT/bridge.json")

curl -X POST "http://127.0.0.1:$PORT/tauriisland/notify" \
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

### PowerShell

PowerShell 里手写 JSON 最容易踩的坑是**多加了反斜杠转义**：单引号字符串本来就能原样
包住 JSON，写成 `-d '{\"title\":\"…\"}'` 会让服务端收到带反斜杠的文本并报
`Failed to parse the request body as JSON: key must be a string`。另外 `curl` 在
Windows PowerShell 5.1 里是 `Invoke-WebRequest` 的别名，要显式写 `curl.exe`。

```powershell
$port  = (Get-Content "$env:LOCALAPPDATA\Tauriisland\bridge.json" -Raw | ConvertFrom-Json).port
$token = (Get-Content "$env:LOCALAPPDATA\Tauriisland\bridge-token.txt" -Raw).Trim()

# 单引号包住 JSON，不要加反斜杠
curl.exe -s -X POST "http://127.0.0.1:$port/tauriisland/notify" `
  -H "Authorization: Bearer $token" `
  -H "Content-Type: application/json" `
  -d '{"title":"通知标题","body":"通知正文"}'
```

更省事的是直接用仓库脚本：它自己读端口/Token，并把请求体按 UTF-8 字节发送
（避免 Windows PowerShell 5.1 把中文吞成 `?`）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\push-notification.ps1 -Title "通知标题" -Body "通知正文"
```

## 安全说明

- 服务只绑定 `127.0.0.1`，不暴露到网络
- Token 首次启用时生成并持久化，**重启应用不轮换**；只有删掉 `bridge-token.txt` 或点「重新生成」才换新值，旧 Token 下一次请求立即 401
- 关闭桥接后端口不再监听，Token 文件保留（下次启用继续用同一个）
- 请求必须携带正确的 `Authorization` 头：缺失或错误返回 `401`
- `Host` 头必须是 `127.0.0.1:<端口>` 或 `localhost:<端口>`（挡 DNS rebinding），否则返回 `400`
- 请求体上限 1 MiB；速率限制每个 source 10 请求/秒，突发上限 20，超出返回 `429`

---

返回 [README](../README.md) · [文档索引](README.md)

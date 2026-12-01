<#
.SYNOPSIS
  Push one notification to the running Tauriisland island over the local HTTP bridge.

.DESCRIPTION
  Reads the port from %LOCALAPPDATA%\Tauriisland\bridge.json (written by the app
  while the bridge is running) and the token from %LOCALAPPDATA%\Tauriisland\
  bridge-token.txt (persisted across restarts; falls back to bridge.json for an
  older app build), then POSTs to /tauriisland/notify.

  By default the pushed notification stays inside the island (request body omits
  system_notification, which defaults to false). Pass -SystemNotification to also
  show a Windows toast; that toast is sent regardless of the island's "System
  notifications" setting, because the request explicitly asks for it.

  Encoding is the whole point of this script: Windows PowerShell 5.1 encodes a
  *string* HTTP body as ISO-8859-1, so every non-ASCII character is already turned
  into '?' before it leaves the machine — the server cannot undo that. This script
  always converts the JSON to UTF-8 bytes first and declares charset=utf-8.

  The script source is intentionally pure ASCII so it parses identically under
  Windows PowerShell 5.1 (ANSI) and PowerShell 7 (UTF-8).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\push-notification.ps1 `
      -AppName "Build bot" -Title "Build finished" -Body "took 12s"

.EXAMPLE
  pwsh -File scripts\push-notification.ps1 -Title "Hello" -Body "second line" -Ttl 30

.EXAMPLE
  # With an app icon: the image is sent as a data URL and drawn left of the accent bar.
  powershell -ExecutionPolicy Bypass -File scripts\push-notification.ps1 `
      -AppName "Build bot" -Title "Build finished" -Icon .\assets\icon.png

.EXAMPLE
  # Also show a Windows toast (not affected by the island's System notifications setting).
  powershell -ExecutionPolicy Bypass -File scripts\push-notification.ps1 `
      -Title "Build finished" -SystemNotification

.EXAMPLE
  # Hand-written curl.exe equivalent (PowerShell). JSON goes inside SINGLE quotes
  # with NO backslash escapes: -d '{\"title\":...}' is invalid JSON and the server
  # answers "key must be a string". Use curl.exe, not curl (5.1 alias of Invoke-WebRequest).
  $port  = (Get-Content "$env:LOCALAPPDATA\Tauriisland\bridge.json" -Raw | ConvertFrom-Json).port
  $token = (Get-Content "$env:LOCALAPPDATA\Tauriisland\bridge-token.txt" -Raw).Trim()
  curl.exe -s -X POST "http://127.0.0.1:$port/tauriisland/notify" `
    -H "Authorization: Bearer $token" -H "Content-Type: application/json" `
    -d '{"title":"Hello","body":"from curl"}'
#>
[CmdletBinding()]
param(
  # Notification title (1-200 characters).
  [Parameter(Mandatory = $true, Position = 0)]
  [string]$Title,

  # Notification body (up to 2000 characters, newlines allowed).
  [string]$Body = "",

  # Application name shown in the alert header (1-40 characters).
  [string]$AppName = "PowerShell",

  # Source id used for rate limiting and idempotency (1-64 chars: [A-Za-z0-9._-]).
  [string]$App = "powershell",

  # Seconds until the notification is withdrawn automatically (1-86400).
  [int]$Ttl = 3600,

  # Optional dedupe key; re-posting the same key updates the existing item.
  [string]$IdempotencyKey = "",

  # Optional icon image (.png / .jpg / .jpeg / .webp). Sent inline as a data URL,
  # because the island never fetches remote images. Keep it small (<= ~128x128).
  [string]$Icon = "",

  # Also push this notification to the Windows notification center (request body
  # system_notification = true). Explicit opt-in: bypasses the island's own
  # "System notifications" setting. The island alert is sent either way.
  [switch]$SystemNotification,

  # Print the resolved endpoint and exit without sending anything.
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$bridgePath = Join-Path $env:LOCALAPPDATA "Tauriisland\bridge.json"
$tokenPath  = Join-Path $env:LOCALAPPDATA "Tauriisland\bridge-token.txt"
if (-not (Test-Path -LiteralPath $bridgePath)) {
  throw "bridge.json not found at $bridgePath - open the island settings, enable 'HTTP bridge', and make sure the app is running."
}

$bridge = Get-Content -LiteralPath $bridgePath -Raw | ConvertFrom-Json
$endpoint = if ($bridge.endpoint) { [string]$bridge.endpoint } else { "http://127.0.0.1:$($bridge.port)" }

# The token file is authoritative and survives restarts; bridge.json only carries a
# mirror while the bridge is running (and is deleted on shutdown).
$token = ""
if (Test-Path -LiteralPath $tokenPath) {
  $token = (Get-Content -LiteralPath $tokenPath -Raw).Trim()
}
if (-not $token) { $token = [string]$bridge.token }

$url = "$endpoint/tauriisland/notify"

if ($DryRun) {
  "endpoint : $endpoint"
  "token    : $token"
  "target   : $url"
  return
}

$payload = @{
  source   = $App
  app_name = $AppName
  title    = $Title
  body     = $Body
  ttl      = $Ttl
}
if ($IdempotencyKey) { $payload["idempotency_key"] = $IdempotencyKey }
if ($SystemNotification) { $payload["system_notification"] = $true }

# Optional icon: read the file and inline it as a data URL. The bridge only accepts
# data: URLs (it never fetches the network), so base64 is the only way in.
if ($Icon) {
  $iconPath = (Resolve-Path -LiteralPath $Icon).ProviderPath
  $ext = [System.IO.Path]::GetExtension($iconPath).ToLowerInvariant()
  $mime = switch ($ext) {
    ".png" { "image/png" }
    ".jpg" { "image/jpeg" }
    ".jpeg" { "image/jpeg" }
    ".webp" { "image/webp" }
    default { throw "unsupported icon type '$ext' (use .png, .jpg, .jpeg or .webp)" }
  }
  $base64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($iconPath))
  $payload["icon"] = "data:$mime;base64,$base64"
}

# -Compress keeps the JSON on one line; ConvertTo-Json escapes nothing exotic here.
$json = $payload | ConvertTo-Json -Compress
$bytes = [System.Text.Encoding]::UTF8.GetBytes($json)

$headers = @{ Authorization = "Bearer $token" }

try {
  $resp = Invoke-RestMethod -Uri $url -Method Post -Headers $headers `
    -ContentType "application/json; charset=utf-8" -Body $bytes
  "{0} (id {1})" -f $resp.status, $resp.id
}
catch {
  # Surface the server's own JSON error instead of a bare "remote server returned".
  $ex = $_.Exception
  $detail = ""
  if ($ex.PSObject.Properties.Match("Response").Count -and $ex.Response) {
    try {
      $stream = $ex.Response.GetResponseStream()
      if ($stream) {
        $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
        $detail = $reader.ReadToEnd()
      }
    }
    catch { }
  }
  $suffix = if ($detail) { " -> $detail" } else { "" }
  throw "POST $url failed: $($ex.Message)$suffix"
}

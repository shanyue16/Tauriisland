<#
.SYNOPSIS
  Push one notification to the running Tauriisland island over the local HTTP bridge.

.DESCRIPTION
  Reads port + token from %LOCALAPPDATA%\Tauriisland\bridge.json (written by the app
  on every launch while the bridge is enabled), then POSTs to /v1/notifications.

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

  # Print the resolved endpoint and exit without sending anything.
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$bridgePath = Join-Path $env:LOCALAPPDATA "Tauriisland\bridge.json"
if (-not (Test-Path -LiteralPath $bridgePath)) {
  throw "bridge.json not found at $bridgePath - open the island settings, enable 'HTTP bridge', and make sure the app is running."
}

$bridge = Get-Content -LiteralPath $bridgePath -Raw | ConvertFrom-Json
$endpoint = if ($bridge.endpoint) { [string]$bridge.endpoint } else { "http://127.0.0.1:$($bridge.port)" }
$url = "$endpoint/v1/notifications"

if ($DryRun) {
  "endpoint : $endpoint"
  "token    : $($bridge.token)"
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

# -Compress keeps the JSON on one line; ConvertTo-Json escapes nothing exotic here.
$json = $payload | ConvertTo-Json -Compress
$bytes = [System.Text.Encoding]::UTF8.GetBytes($json)

$headers = @{ Authorization = "Bearer $($bridge.token)" }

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

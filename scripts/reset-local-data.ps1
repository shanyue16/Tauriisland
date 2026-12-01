<#
.SYNOPSIS
    把本机的 Tauriisland 测试数据挪走，让下一次启动等价于「全新安装」。

.DESCRIPTION
    发版前最容易被忘掉的一件事：开发机上的设置、白名单、日程、历史通知、
    WebView2 缓存都还在 %APPDATA% / %LOCALAPPDATA% 里。安装包装出来的正式版
    不会自带这些（tauri.conf.json 的 bundle 没有 resources），但只要在同一台机器
    上跑过，它们就会被新版本原样接上 —— 验证时看到的就不是「用户第一次打开」的样子。

    本脚本只做「移动」，不删除：所有目录整套挪到备份目录，随时可以搬回去。

    默认是 dry-run，只打印将要做什么；确认无误后加 -Apply 才真的移动。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\reset-local-data.ps1
    powershell -ExecutionPolicy Bypass -File scripts\reset-local-data.ps1 -Apply
    powershell -ExecutionPolicy Bypass -File scripts\reset-local-data.ps1 -Apply -KeepLogs
#>
[CmdletBinding()]
param(
    # 真的移动。不加就只打印。
    [switch]$Apply,
    # 保留 %LOCALAPPDATA%\Tauriisland\logs（排查问题时想留着旧日志）
    [switch]$KeepLogs,
    # 备份根目录，默认 %TEMP%\tauriisland-reset-<时间戳>
    [string]$BackupRoot
)

$ErrorActionPreference = 'Stop'

function Resolve-DataTargets {
    $targets = @(
        @{ Name = 'settings';    Path = (Join-Path $env:APPDATA 'com.tauriisland.app') },
        @{ Name = 'webview';     Path = (Join-Path $env:LOCALAPPDATA 'com.tauriisland.app') },
        @{ Name = 'appdata-old'; Path = (Join-Path $env:APPDATA 'Tauriisland') }
    )
    if (-not $KeepLogs) {
        $targets += @{ Name = 'localdata'; Path = (Join-Path $env:LOCALAPPDATA 'Tauriisland') }
    } else {
        # 只搬 bridge.json / bin + logs 以外的东西？简单点：整个搬走，再把 logs 拿回来
        $targets += @{ Name = 'localdata'; Path = (Join-Path $env:LOCALAPPDATA 'Tauriisland') }
    }
    $targets | Where-Object { Test-Path -LiteralPath $_.Path }
}

$running = Get-Process -Name 'tauriisland' -ErrorAction SilentlyContinue
if ($running) {
    Write-Host "Tauriisland 正在运行（PID $($running.Id -join ', ')），先退出再跑。" -ForegroundColor Yellow
    exit 1
}

$targets = @(Resolve-DataTargets)
if ($targets.Count -eq 0) {
    Write-Host '没有找到本机数据目录，已经是干净状态。' -ForegroundColor Green
    exit 0
}

if (-not $BackupRoot) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $BackupRoot = Join-Path $env:TEMP "tauriisland-reset-$stamp"
}

Write-Host "备份到：$BackupRoot"
foreach ($t in $targets) {
    $size = 0
    try {
        $size = (Get-ChildItem -LiteralPath $t.Path -Recurse -Force -ErrorAction SilentlyContinue |
            Measure-Object -Property Length -Sum).Sum
    } catch { }
    $sizeText = if ($size) { '{0:N1} MB' -f ($size / 1MB) } else { '—' }
    if ($Apply) {
        New-Item -ItemType Directory -Path $BackupRoot -Force | Out-Null
        $dest = Join-Path $BackupRoot $t.Name
        Move-Item -LiteralPath $t.Path -Destination $dest -Force
        Write-Host ("  已移动 {0,-12} {1}  ->  {2}" -f $t.Name, $t.Path, $dest) -ForegroundColor Green
    } else {
        Write-Host ("  将移动 {0,-12} {1}  ({2})" -f $t.Name, $t.Path, $sizeText)
    }
}

if (-not $Apply) {
    Write-Host ''
    Write-Host '这只是预演。确认后加 -Apply 执行。' -ForegroundColor Cyan
    exit 0
}

if ($KeepLogs) {
    # 把日志目录搬回来：-KeepLogs 的语义是「别动日志」
    $src = Join-Path $BackupRoot 'localdata\logs'
    $dstParent = Join-Path $env:LOCALAPPDATA 'Tauriisland'
    if (Test-Path -LiteralPath $src) {
        New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
        Move-Item -LiteralPath $src -Destination (Join-Path $dstParent 'logs') -Force
        Write-Host '  日志已放回原处（-KeepLogs）' -ForegroundColor Green
    }
}

Write-Host ''
Write-Host '完成。下一次启动就是默认设置。' -ForegroundColor Green

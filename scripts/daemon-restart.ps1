# 重启 shugu daemon（脱离当前 shell 的句柄）
#
# 为什么不用 node scripts/daemon-bg.mjs / Start-Process / cmd /c start：
#   在 Marvis 的 shell_executor 里，这三种方式都会让新进程继承 PowerShell 的 stdout 管道，
#   命令因此挂到调用方超时（600s），表现为"命令超时但 daemon 其实已经起来了"。
#   Win32_Process.Create 由 WMI Provider Host 创建进程，不继承当前 shell 的句柄，可立即返回。
#
# 用法：
#   powershell -NoProfile -File scripts\daemon-restart.ps1            # 仅在 7480 无监听时拉起 / 有监听则重启
#   powershell -NoProfile -File scripts\daemon-restart.ps1 -KillOnly  # 只停不起（配合手工调试）
param(
    [switch]$KillOnly,
    [int]$Port = 7480
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

# 1) 停掉占用端口的旧进程
$old = @()
try {
    $old = (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue).OwningProcess | Select-Object -Unique
} catch {
    $old = @()
}
foreach ($procId in $old) {
    if ($procId) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        Write-Output "stopped pid=$procId"
    }
}
if ($old) { Start-Sleep -Milliseconds 900 }

if ($KillOnly) {
    Write-Output 'kill-only done'
    return
}

# 2) 由 WMI 创建新进程（句柄与当前 shell 无关）
$entry = Join-Path $repo 'daemon\dist\index.js'
if (-not (Test-Path $entry)) {
    Write-Output "missing build: $entry （先跑 npx tsc -p tsconfig.daemon.json）"
    exit 1
}
$logFile = Join-Path $repo 'temp\daemon.out.log'
$errFile = Join-Path $repo 'temp\daemon.err.log'
New-Item -ItemType Directory -Force -Path (Join-Path $repo 'temp') | Out-Null

$cmdLine = 'cmd.exe /c ""' + (Get-Command node).Source + '" "' + $entry + '" 1>>"' + $logFile + '" 2>>"' + $errFile + '""'
$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine      = $cmdLine
    CurrentDirectory = $repo
}
if ($res.ReturnValue -ne 0) {
    Write-Output "spawn failed: ReturnValue=$($res.ReturnValue)"
    exit 1
}
Write-Output "spawned pid=$($res.ProcessId) log=$logFile"

# 3) 轻量探活（最多等 6s，不阻塞调用方太久）
for ($i = 0; $i -lt 12; $i++) {
    Start-Sleep -Milliseconds 500
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/healthz" -TimeoutSec 2
        Write-Output ("healthz pid=" + $h.pid + " data_root=" + $h.data_root)
        return
    } catch { }
}
Write-Output 'healthz 未在 6s 内就绪，请查看 temp\daemon.err.log'

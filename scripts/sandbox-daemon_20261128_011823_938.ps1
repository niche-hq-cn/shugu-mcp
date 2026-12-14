# Sandbox daemon for acceptance runs (isolated data root, separate port).
# WMI-created processes do not inherit PowerShell env vars, so env is baked into a temp .cmd.
# Note: no destructive cleanup here - pass a fresh -Sandbox name instead of wiping a used one.
param(
    [int]$Port = 7482,
    [switch]$KillOnly,
    [string]$Sandbox = 'sandbox-p7v2'
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

$old = @()
try {
    $old = (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue).OwningProcess | Select-Object -Unique
} catch { $old = @() }
foreach ($procId in $old) {
    if ($procId) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        Write-Output "stopped pid=$procId"
    }
}
if ($old) { Start-Sleep -Milliseconds 800 }
if ($KillOnly) { Write-Output 'kill-only done'; return }

$home_ = Join-Path $repo ('temp\' + $Sandbox)
New-Item -ItemType Directory -Force -Path $home_ | Out-Null
$entry = Join-Path $repo 'daemon\dist\index.js'
$logFile = Join-Path $repo ('temp\' + $Sandbox + '.out.log')
$errFile = Join-Path $repo ('temp\' + $Sandbox + '.err.log')
$launcher = Join-Path $repo ('temp\' + $Sandbox + '-start.cmd')

$lines = @(
    '@echo off',
    "set `"SHUGU_HOME=$home_`"",
    "set `"SHUGU_PORT=$Port`"",
    "`"$((Get-Command node).Source)`" `"$entry`" 1>>`"$logFile`" 2>>`"$errFile`""
)
Set-Content -Path $launcher -Value $lines -Encoding ASCII

$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine      = "cmd.exe /c `"`"$launcher`"`""
    CurrentDirectory = $repo
}
if ($res.ReturnValue -ne 0) { Write-Output "spawn failed: $($res.ReturnValue)"; exit 1 }
Write-Output "spawned pid=$($res.ProcessId) home=$home_"

for ($i = 0; $i -lt 16; $i++) {
    Start-Sleep -Milliseconds 500
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/healthz" -TimeoutSec 2
        Write-Output ("healthz pid=" + $h.pid + " data_root=" + $h.data_root)
        return
    } catch { }
}
Write-Output 'healthz not ready, check sandbox err log'

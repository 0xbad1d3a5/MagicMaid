<#
.SYNOPSIS
Starts Teto again from this PC after a crash, or when it is stuck.

.DESCRIPTION
Stops Teto completely if it is still running, which cuts off replies in progress, then starts it with
a new key. For updates use !restart in Discord instead: that keeps replies in progress.
#>
[CmdletBinding()]
param([string]$TaskName = "MagicMaid-HTTP")

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }

$old = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'MagicMaid[\\/]dist[\\/](http|acp-daemon)\.js' })
foreach ($p in $old) {
    Write-Host "Stopping PID $($p.ProcessId)..."
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
if ($old.Count -gt 0) { Start-Sleep -Seconds 2 }

if ($task) {
    Start-ScheduledTask -TaskName $TaskName
} else {
    & (Join-Path $PSScriptRoot "run-service.ps1")
}

for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 1
    try {
        $null = Invoke-RestMethod -Uri "http://127.0.0.1:3847/health" -TimeoutSec 2
        Write-Host "Teto is running." -ForegroundColor Green
        exit 0
    } catch {}
}
Write-Warning "Teto didn't answer within a minute. See .data\service.log and .data\http-stderr.log."
exit 1

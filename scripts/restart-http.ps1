<#
.SYNOPSIS
Safely restarts the shared DiscordMCP HTTP server without killing active turns.

.DESCRIPTION
Waits until http://127.0.0.1:3847/health reports copilot_bridge.busy == false and
queue_length == 0 (stable for 1.5s) before stopping the running dist\http.js process
and launching a fresh background instance via scripts\start-http.ps1.
Refuses to force-kill mid-turn unless -Force is explicitly supplied.

.PARAMETER WaitSeconds
Maximum seconds to wait for active turns to finish (default: 300).

.PARAMETER Force
Restart even if a turn is still active after WaitSeconds (stranded progress messages
will still be cleaned up automatically on startup).

.PARAMETER NoBuild
Pass -NoBuild to start-http.ps1 (default: true).
#>
[CmdletBinding()]
param(
    [int]$WaitSeconds = 300,
    [switch]$Force,
    [switch]$Build
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $projectRoot ".data"
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$logPath = Join-Path $dataDir "last-restart.log"

function Write-RestartLog([string]$Message) {
    $line = "$(Get-Date -Format o) $Message"
    Add-Content -LiteralPath $logPath -Value $line -Encoding utf8
}

"" | Set-Content -LiteralPath $logPath -Encoding utf8

$effectiveHost = if ($env:DISCORD_MCP_HOST) { $env:DISCORD_MCP_HOST } else { "127.0.0.1" }
$effectivePort = if ($env:DISCORD_MCP_PORT) { $env:DISCORD_MCP_PORT } else { "3847" }
$healthUrl = "http://${effectiveHost}:${effectivePort}/health"

$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'DiscordMCP[\\/]dist[\\/]http\.js' })

if ($procs.Count -gt 0) {
    $pids = ($procs | ForEach-Object { $_.ProcessId }) -join ", "
    Write-RestartLog "Waiting up to ${WaitSeconds}s for DiscordMCP (PID: $pids) to become idle..."

    $deadline = (Get-Date).AddSeconds([Math]::Max(0, $WaitSeconds))
    $idle = $false
    while ((Get-Date) -lt $deadline) {
        try {
            $h = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2
            if (-not $h.copilot_bridge.busy -and $h.copilot_bridge.queue_length -eq 0) {
                Start-Sleep -Milliseconds 1500
                $h2 = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2
                if (-not $h2.copilot_bridge.busy -and $h2.copilot_bridge.queue_length -eq 0) {
                    $idle = $true
                    break
                }
            }
        } catch {
            # Server unreachable or already exited
            $idle = $true
            break
        }
        Start-Sleep -Milliseconds 500
    }

    if (-not $idle -and -not $Force) {
        Write-RestartLog "Aborted restart: bridge remained busy after ${WaitSeconds}s (re-run with -Force to override)."
        exit 0
    }

    foreach ($p in $procs) {
        Write-RestartLog "Stopping DiscordMCP HTTP server (PID $($p.ProcessId))..."
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 2
}

$supervisor = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'DiscordMCP[\\/]scripts[\\/]run-service\.ps1' })

if ($supervisor.Count -gt 0) {
    $supPids = ($supervisor | ForEach-Object { $_.ProcessId }) -join ", "
    Write-RestartLog "Detected run-service.ps1 supervisor (PID: $supPids); waiting for automatic supervised restart..."
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $health = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2
            Write-RestartLog "HEALTH: $($health | ConvertTo-Json -Depth 5 -Compress)"
            $ready = $true
            break
        } catch {
            # Supervisor sleeps ~5s before relaunching
        }
    }
    if (-not $ready) {
        Write-RestartLog "HEALTH_ERR: Supervised server did not come back within 15s."
    }
    exit 0
}

# Reload latest Windows User environment variables (COPILOT_BRIDGE_* / DISCORD_*)
foreach ($entry in [Environment]::GetEnvironmentVariables("User").GetEnumerator()) {
    if ($entry.Key -match '^(COPILOT_BRIDGE_|DISCORD_)') {
        [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, "Process")
    }
}

$startScript = Join-Path $PSScriptRoot "start-http.ps1"
Write-RestartLog "Starting updated DiscordMCP HTTP server..."
if ($Build) {
    & $startScript -Background 2>&1 | Out-String | Add-Content -LiteralPath $logPath -Encoding utf8
} else {
    & $startScript -Background -NoBuild 2>&1 | Out-String | Add-Content -LiteralPath $logPath -Encoding utf8
}

try {
    $health = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 5
    Write-RestartLog "HEALTH: $($health | ConvertTo-Json -Depth 5 -Compress)"
} catch {
    Write-RestartLog "HEALTH_ERR: $($_.Exception.Message)"
}

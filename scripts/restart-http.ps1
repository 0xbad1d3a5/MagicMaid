<#
.SYNOPSIS
Safely restarts the shared MagicMaid HTTP server (and optionally the persistent ACP daemon).

.DESCRIPTION
When backed by the persistent ACP daemon (dist/acp-daemon.js), restarts dist/http.js cleanly
in ~2s via POST /admin/shutdown WITHOUT waiting for or cancelling other users' active Copilot turns!
Active turns keep running inside acp-daemon.js and their replies are delivered automatically as soon
as the restarted http.js reconnects.

Pass -IncludeAcpDaemon only when changing ACP protocol/daemon code (waits for idle unless -Force).
Pass -RestartSupervisor to reload scripts\run-service.ps1 itself via the existing MagicMaid-HTTP task.
#>
[CmdletBinding()]
param(
    [int]$WaitSeconds = 300,
    [switch]$Force,
    [switch]$Build,
    [switch]$IncludeAcpDaemon,
    [switch]$RestartSupervisor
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
$shutdownUrl = "http://${effectiveHost}:${effectivePort}/admin/shutdown"
$daemonHost = if ($env:COPILOT_BRIDGE_ACP_DAEMON_HOST) { $env:COPILOT_BRIDGE_ACP_DAEMON_HOST } else { "127.0.0.1" }
$daemonPort = if ($env:COPILOT_BRIDGE_ACP_DAEMON_PORT) { $env:COPILOT_BRIDGE_ACP_DAEMON_PORT } else { "3848" }
$daemonHealthUrl = "http://${daemonHost}:${daemonPort}/health"

$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'MagicMaid[\\/]dist[\\/]http\.js' })

$daemonAlive = $false
try {
    $null = Invoke-RestMethod -Uri $daemonHealthUrl -Method Get -TimeoutSec 2
    $daemonAlive = $true
} catch {
    $daemonAlive = $false
}

$httpUsesDaemon = $false
try {
    $initialHealth = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2
    if ($initialHealth.copilot_bridge.acp_daemon -and $initialHealth.copilot_bridge.acp_daemon.enabled -eq $true) {
        $httpUsesDaemon = $true
    }
} catch {
    $httpUsesDaemon = $false
}

$fastDetachRestart = $daemonAlive -and $httpUsesDaemon -and (-not $IncludeAcpDaemon) -and (-not $RestartSupervisor)

if ($procs.Count -gt 0) {
    $pids = ($procs | ForEach-Object { $_.ProcessId }) -join ", "
    if ($fastDetachRestart) {
        # Give any turn that just called restart-http.ps1 2s to finish posting its own reply,
        # then cleanly detach & reload http.js WITHOUT waiting on other users' long turns!
        Write-RestartLog "ACP daemon is active ($daemonHealthUrl) - fast zero-disruption http.js reload (PID: $pids)..."
        Start-Sleep -Seconds 2
    } else {
        Write-RestartLog "Waiting up to ${WaitSeconds}s for MagicMaid (PID: $pids) to become idle..."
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
                $idle = $true
                break
            }
            Start-Sleep -Milliseconds 500
        }

        if (-not $idle -and -not $Force) {
            Write-RestartLog "Aborted restart: bridge remained busy after ${WaitSeconds}s (re-run with -Force to override)."
            exit 0
        }
    }

    # Try graceful /admin/shutdown first so http.js detaches cleanly without aborting daemon turns
    $gracefulSent = $false
    try {
        $null = Invoke-RestMethod -Uri $shutdownUrl -Method Post -TimeoutSec 3
        $gracefulSent = $true
        Write-RestartLog "Sent graceful /admin/shutdown to MagicMaid HTTP server..."
    } catch {
        $gracefulSent = $false
    }

    if ($gracefulSent) {
        for ($i = 0; $i -lt 16; $i++) {
            Start-Sleep -Milliseconds 250
            $stillUp = @($procs | Where-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue })
            if ($stillUp.Count -eq 0) { break }
        }
    }

    foreach ($p in $procs) {
        if (Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue) {
            Write-RestartLog "Stopping MagicMaid HTTP server (PID $($p.ProcessId))..."
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
    Start-Sleep -Seconds 1
}

if ($IncludeAcpDaemon) {
    $daemonProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'MagicMaid[\\/]dist[\\/]acp-daemon\.js' })
    foreach ($dp in $daemonProcs) {
        Write-RestartLog "Stopping MagicMaid ACP daemon (PID $($dp.ProcessId))..."
        Stop-Process -Id $dp.ProcessId -Force -ErrorAction SilentlyContinue
    }
    if ($daemonProcs.Count -gt 0) {
        Start-Sleep -Seconds 1
    }
}

if ($RestartSupervisor) {
    $supervisor = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'MagicMaid[\\/]scripts[\\/]run-service\.ps1' })
    foreach ($sp in $supervisor) {
        Write-RestartLog "Stopping old run-service.ps1 supervisor (PID $($sp.ProcessId))..."
        Stop-Process -Id $sp.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 1
    try {
        Start-ScheduledTask -TaskName "MagicMaid-HTTP" -ErrorAction Stop
        Write-RestartLog "Started updated MagicMaid-HTTP scheduled task supervisor."
    } catch {
        Write-RestartLog "Failed to start MagicMaid-HTTP task ($($_.Exception.Message)); launching run-service.ps1 directly..."
        Start-Process -FilePath "powershell.exe" `
            -ArgumentList @("-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", "`"$PSScriptRoot\run-service.ps1`"") `
            -WorkingDirectory $projectRoot `
            -WindowStyle Hidden | Out-Null
    }
}

$supervisor = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'MagicMaid[\\/]scripts[\\/]run-service\.ps1' })

if ($supervisor.Count -gt 0) {
    $supPids = ($supervisor | ForEach-Object { $_.ProcessId }) -join ", "
    Write-RestartLog "Detected run-service.ps1 supervisor (PID: $supPids); waiting for automatic supervised restart..."
    $ready = $false
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $health = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2
            Write-RestartLog "HEALTH: $($health | ConvertTo-Json -Depth 5 -Compress)"
            $ready = $true
            break
        } catch {
            # Supervisor relaunches within ~2s
        }
    }
    if (-not $ready) {
        Write-RestartLog "HEALTH_ERR: Supervised server did not come back within 20s."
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
Write-RestartLog "Starting updated MagicMaid HTTP server..."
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

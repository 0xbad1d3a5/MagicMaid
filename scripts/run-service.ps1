<#
.SYNOPSIS
Supervised runner for MagicMaid's persistent ACP daemon (dist/acp-daemon.js) and HTTP server (dist/http.js).

.DESCRIPTION
Intended to be launched by Windows Task Scheduler (see scripts\install-startup-task.ps1).
Supervises both processes independently under the single existing scheduled task:
- dist\acp-daemon.js (127.0.0.1:3848) owns all copilot --acp child processes so active turns
  survive http.js restarts without interruption.
- dist\http.js (127.0.0.1:3847) owns Discord Gateway, MCP, commands, and Voice, and auto-restarts
  within ~1-2s whenever it exits without touching acp-daemon.js.
#>
[CmdletBinding()]
param(
    [int]$RestartDelaySeconds = 2
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Continue"
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
[Environment]::SetEnvironmentVariable("PYTHONUTF8", "1", "Process")

$projectRoot = Split-Path -Parent $PSScriptRoot
$daemonEntrypoint = Join-Path $projectRoot "dist\acp-daemon.js"
$httpEntrypoint = Join-Path $projectRoot "dist\http.js"
$dataDir = Join-Path $projectRoot ".data"
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

$serviceLog = Join-Path $dataDir "service.log"
$daemonStdoutLog = Join-Path $dataDir "acp-daemon-stdout.log"
$daemonStderrLog = Join-Path $dataDir "acp-daemon-stderr.log"
$stdoutLog = Join-Path $dataDir "http-stdout.log"
$stderrLog = Join-Path $dataDir "http-stderr.log"

function Write-ServiceLog([string]$Message) {
    $line = "$(Get-Date -Format o) [magic-maid-service] $Message"
    Add-Content -LiteralPath $serviceLog -Value $line -Encoding utf8
}

function Refresh-UserEnvironment {
    foreach ($entry in [Environment]::GetEnvironmentVariables("User").GetEnumerator()) {
        if ($entry.Key -match '^(COPILOT_BRIDGE_|DISCORD_|COPILOT_GITHUB_TOKEN$|GH_TOKEN$)') {
            [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, "Process")
        }
    }
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if ($userPath) {
        $combined = @($machinePath, $userPath) | Where-Object { $_ } | ForEach-Object { $_.TrimEnd(";") }
        [Environment]::SetEnvironmentVariable("Path", ($combined -join ";"), "Process")
    }
}

function Test-UrlHealthy([string]$Url) {
    try {
        $null = Invoke-RestMethod -Uri $Url -Method Get -TimeoutSec 2
        return $true
    } catch {
        return $false
    }
}

$nodeCmd = Get-Command node -ErrorAction Stop
$nodePath = $nodeCmd.Source

Write-ServiceLog "Service supervisor starting (PID $PID, user $([Security.Principal.WindowsIdentity]::GetCurrent().Name))."

$daemonProc = $null
$httpProc = $null
$nextDaemonStartAt = Get-Date
$nextHttpStartAt = Get-Date

while ($true) {
    $now = Get-Date

    # 1. Monitor / launch persistent ACP daemon (dist\acp-daemon.js)
    $daemonHost = if ($env:COPILOT_BRIDGE_ACP_DAEMON_HOST) { $env:COPILOT_BRIDGE_ACP_DAEMON_HOST } else { "127.0.0.1" }
    $daemonPort = if ($env:COPILOT_BRIDGE_ACP_DAEMON_PORT) { $env:COPILOT_BRIDGE_ACP_DAEMON_PORT } else { "3848" }
    $daemonUrl = "http://${daemonHost}:${daemonPort}"
    $daemonHealthUrl = "${daemonUrl}/health"

    if ($null -ne $daemonProc -and $daemonProc.HasExited) {
        Write-ServiceLog "ACP daemon exited (PID $($daemonProc.Id), code $($daemonProc.ExitCode)); restarting in ${RestartDelaySeconds}s..."
        $daemonProc = $null
        $nextDaemonStartAt = $now.AddSeconds($RestartDelaySeconds)
    }

    if ($null -eq $daemonProc -and $now -ge $nextDaemonStartAt -and (Test-Path -LiteralPath $daemonEntrypoint)) {
        if (-not (Test-UrlHealthy $daemonHealthUrl)) {
            Refresh-UserEnvironment
            Write-ServiceLog "Launching ACP daemon: $nodePath `"$daemonEntrypoint`""
            try {
                $daemonProc = Start-Process `
                    -FilePath $nodePath `
                    -ArgumentList @("`"$daemonEntrypoint`"") `
                    -WorkingDirectory $projectRoot `
                    -WindowStyle Hidden `
                    -RedirectStandardOutput $daemonStdoutLog `
                    -RedirectStandardError $daemonStderrLog `
                    -PassThru
                Write-ServiceLog "ACP daemon started (PID $($daemonProc.Id))."
                for ($i = 0; $i -lt 15; $i++) {
                    Start-Sleep -Milliseconds 300
                    if ($daemonProc.HasExited) { break }
                    if (Test-UrlHealthy $daemonHealthUrl) { break }
                }
            } catch {
                Write-ServiceLog "Failed to launch ACP daemon: $($_.Exception.Message); retrying in ${RestartDelaySeconds}s..."
                $daemonProc = $null
                $nextDaemonStartAt = (Get-Date).AddSeconds($RestartDelaySeconds)
            }
        }
    }

    # 2. Monitor / launch HTTP server (dist\http.js)
    if ($null -ne $httpProc -and $httpProc.HasExited) {
        Write-ServiceLog "HTTP server exited (PID $($httpProc.Id), code $($httpProc.ExitCode)); restarting in ${RestartDelaySeconds}s..."
        $httpProc = $null
        $nextHttpStartAt = $now.AddSeconds($RestartDelaySeconds)
    }

    if ($null -eq $httpProc -and $now -ge $nextHttpStartAt) {
        if (-not (Test-Path -LiteralPath $httpEntrypoint)) {
            Write-ServiceLog "ERROR: $httpEntrypoint not found. Retrying in ${RestartDelaySeconds}s..."
            $nextHttpStartAt = $now.AddSeconds($RestartDelaySeconds)
        } else {
            Refresh-UserEnvironment
            $configuredDaemon = [Environment]::GetEnvironmentVariable("COPILOT_BRIDGE_ACP_DAEMON_URL", "Process")
            if (-not $configuredDaemon -and (Test-UrlHealthy $daemonHealthUrl)) {
                [Environment]::SetEnvironmentVariable("COPILOT_BRIDGE_ACP_DAEMON_URL", $daemonUrl, "Process")
            }
            Write-ServiceLog "Launching HTTP server: $nodePath `"$httpEntrypoint`" (acp_daemon=$([Environment]::GetEnvironmentVariable('COPILOT_BRIDGE_ACP_DAEMON_URL', 'Process')))"
            try {
                $httpProc = Start-Process `
                    -FilePath $nodePath `
                    -ArgumentList @("`"$httpEntrypoint`"") `
                    -WorkingDirectory $projectRoot `
                    -WindowStyle Hidden `
                    -RedirectStandardOutput $stdoutLog `
                    -RedirectStandardError $stderrLog `
                    -PassThru
                Write-ServiceLog "HTTP server started (PID $($httpProc.Id))."
            } catch {
                Write-ServiceLog "Failed to launch HTTP server: $($_.Exception.Message); retrying in ${RestartDelaySeconds}s..."
                $httpProc = $null
                $nextHttpStartAt = (Get-Date).AddSeconds($RestartDelaySeconds)
            }
        }
    }

    Start-Sleep -Seconds 1
}

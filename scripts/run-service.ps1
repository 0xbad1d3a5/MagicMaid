<#
.SYNOPSIS
Supervised runner for the DiscordMCP HTTP server + headless WSL2 Docker keep-alive.

.DESCRIPTION
Intended to be launched by Windows Task Scheduler (see scripts\install-startup-task.ps1).
Loads Windows User environment variables, logs lifecycle events to .data\service.log,
and automatically restarts dist\http.js if it exits unexpectedly.
#>
[CmdletBinding()]
param(
    [int]$RestartDelaySeconds = 5
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Continue"
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
[Environment]::SetEnvironmentVariable("PYTHONUTF8", "1", "Process")

$projectRoot = Split-Path -Parent $PSScriptRoot
$entrypoint = Join-Path $projectRoot "dist\http.js"
$dataDir = Join-Path $projectRoot ".data"
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

$serviceLog = Join-Path $dataDir "service.log"
$stdoutLog = Join-Path $dataDir "http-stdout.log"
$stderrLog = Join-Path $dataDir "http-stderr.log"

function Write-ServiceLog([string]$Message) {
    $line = "$(Get-Date -Format o) [discord-mcp-service] $Message"
    Add-Content -LiteralPath $serviceLog -Value $line -Encoding utf8
}

$nodeCmd = Get-Command node -ErrorAction Stop
$nodePath = $nodeCmd.Source

Write-ServiceLog "Service supervisor starting (PID $PID, user $([Security.Principal.WindowsIdentity]::GetCurrent().Name))."

while ($true) {
    # Refresh Windows User env vars so updated COPILOT_BRIDGE_* / DISCORD_* settings apply on restart
    foreach ($entry in [Environment]::GetEnvironmentVariables("User").GetEnumerator()) {
        if ($entry.Key -match '^(COPILOT_BRIDGE_|DISCORD_|COPILOT_GITHUB_TOKEN$|GH_TOKEN$)') {
            [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, "Process")
        }
    }

    # Ensure User PATH entries (e.g. npm, python, gh) are appended under S4U boot sessions
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if ($userPath) {
        $combined = @($machinePath, $userPath) | Where-Object { $_ } | ForEach-Object { $_.TrimEnd(";") }
        [Environment]::SetEnvironmentVariable("Path", ($combined -join ";"), "Process")
    }

    if (-not (Test-Path -LiteralPath $entrypoint)) {
        Write-ServiceLog "ERROR: $entrypoint not found. Retrying in ${RestartDelaySeconds}s..."
        Start-Sleep -Seconds $RestartDelaySeconds
        continue
    }

    Write-ServiceLog "Launching $nodePath `"$entrypoint`""
    try {
        $proc = Start-Process `
            -FilePath $nodePath `
            -ArgumentList @("`"$entrypoint`"") `
            -WorkingDirectory $projectRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput $stdoutLog `
            -RedirectStandardError $stderrLog `
            -PassThru
        Write-ServiceLog "HTTP server started (PID $($proc.Id))."
        $proc.WaitForExit()
        Write-ServiceLog "HTTP server exited (code $($proc.ExitCode)); restarting in ${RestartDelaySeconds}s..."
    } catch {
        Write-ServiceLog "Failed to launch HTTP server: $($_.Exception.Message); retrying in ${RestartDelaySeconds}s..."
    }

    Start-Sleep -Seconds $RestartDelaySeconds
}

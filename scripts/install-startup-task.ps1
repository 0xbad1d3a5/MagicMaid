<#
.SYNOPSIS
Registers a Windows Task Scheduler task to run the shared DiscordMCP HTTP server automatically.

.DESCRIPTION
Creates or updates a Windows Scheduled Task that launches `scripts\run-service.ps1`, which
supervises `node.exe C:\DiscordMCP\dist\http.js` and keeps WSL2 `discord-sandbox-dockerd`
warm when `COPILOT_BRIDGE_SANDBOX_DOCKER_BACKEND=wsl`.
No Discord tokens are stored in Task Scheduler arguments — the server reads DISCORD_BOT_TOKEN
from C:\DiscordMCP\.env (gitignored) or your Windows User environment variables.

Supports two trigger modes:
  - Startup: runs unattended at Windows boot BEFORE logon (requires an elevated PowerShell).
             Uses LogonType Password ("Run whether user is logged on or not") by default so
             BOTH Windows Credential Manager (Copilot CLI login) and WSL2 Ubuntu + Docker
             work without logging in. Pass -UseS4U to skip storing a Windows password (only
             works if COPILOT_GITHUB_TOKEN is set in env vars).
  - Logon  : runs automatically when your Windows user signs in (no admin required).

.PARAMETER TaskName
Scheduled task name (default: DiscordMCP-HTTP).

.PARAMETER Trigger
When to launch the server: 'Logon' (default) or 'Startup'.

.PARAMETER Credential
Optional PSCredential for '-Trigger Startup' (avoids interactive prompt).

.PARAMETER UseS4U
Use S4U instead of LogonType Password with '-Trigger Startup' (cannot unlock Credential Manager).

.PARAMETER StartNow
Immediately start the scheduled task after registering and check /health.
#>
[CmdletBinding()]
param(
    [string]$TaskName = "DiscordMCP-HTTP",
    [ValidateSet("Logon", "Startup")]
    [string]$Trigger = "Logon",
    [System.Management.Automation.PSCredential]$Credential,
    [switch]$UseS4U,
    [switch]$StartNow
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$entrypoint = Join-Path $projectRoot "dist\http.js"
$runnerScript = Join-Path $PSScriptRoot "run-service.ps1"
$psCmd = Get-Command powershell.exe -ErrorAction Stop
$psPath = $psCmd.Source

if (-not (Test-Path -LiteralPath $entrypoint)) {
    Write-Host "dist\http.js not found; running npm run build..." -ForegroundColor Yellow
    Push-Location $projectRoot
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build failed with exit code $LASTEXITCODE."
        }
    } finally {
        Pop-Location
    }
}

$currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$currentPrincipal = New-Object Security.Principal.WindowsPrincipal($currentIdentity)
$isAdmin = $currentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$currentUser = $currentIdentity.Name

if ($Trigger -eq "Startup" -and -not $isAdmin) {
    throw "Unattended '-Trigger Startup' requires an elevated (Run as Administrator) PowerShell. Re-run elevated, or use the default '-Trigger Logon' without elevation."
}

$action = New-ScheduledTaskAction `
    -Execute $psPath `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runnerScript`"" `
    -WorkingDirectory $projectRoot

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

if ($Trigger -eq "Startup") {
    $taskTrigger = New-ScheduledTaskTrigger -AtStartup
    if ($UseS4U) {
        Write-Warning "Using S4U on an interactive desktop user account can trigger the Windows DPAPI Event 8198 bug (signing apps out after logon). Prefer default LogonType Password or a dedicated service account."
        $principal = New-ScheduledTaskPrincipal `
            -UserId $currentUser `
            -LogonType S4U `
            -RunLevel Highest
        Register-ScheduledTask `
            -TaskName $TaskName `
            -Action $action `
            -Trigger $taskTrigger `
            -Principal $principal `
            -Settings $settings `
            -Description "Shared local DiscordMCP Streamable HTTP MCP server with live Discord Gateway v10 listener and WSL2 Docker sandbox keep-alive" `
            -Force | Out-Null
    } else {
        if (-not $Credential) {
            Write-Host "Enter your Windows / Microsoft account password for $currentUser (NOT your Windows Hello PIN)." -ForegroundColor Cyan
            Write-Host "Stored encrypted by Windows Task Scheduler (LSA) so DPAPI, Credential Manager, and WSL2 Docker all work cleanly before logon." -ForegroundColor DarkGray
            $Credential = Get-Credential -UserName $currentUser -Message "Windows / Microsoft account password for unattended pre-logon DiscordMCP startup task"
        }
        $plainPassword = $Credential.GetNetworkCredential().Password
        Register-ScheduledTask `
            -TaskName $TaskName `
            -Action $action `
            -Trigger $taskTrigger `
            -User $Credential.UserName `
            -Password $plainPassword `
            -RunLevel Highest `
            -Settings $settings `
            -Description "Shared local DiscordMCP Streamable HTTP MCP server with live Discord Gateway v10 listener and WSL2 Docker sandbox keep-alive" `
            -Force | Out-Null
    }
} else {
    $taskTrigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
    $principal = New-ScheduledTaskPrincipal `
        -UserId $currentUser `
        -LogonType Interactive `
        -RunLevel Limited
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $taskTrigger `
        -Principal $principal `
        -Settings $settings `
        -Description "Shared local DiscordMCP Streamable HTTP MCP server with live Discord Gateway v10 listener and WSL2 Docker sandbox keep-alive" `
        -Force | Out-Null
}

Write-Host "Registered scheduled task '$TaskName' (Trigger: $Trigger, User: $currentUser)." -ForegroundColor Green
Write-Host "  Runner:  $runnerScript" -ForegroundColor DarkGray
Write-Host "  Secrets: Discord token read from $projectRoot\.env or Windows User env vars (never stored in task args)." -ForegroundColor DarkGray

if ($StartNow) {
    Start-ScheduledTask -TaskName $TaskName
    $healthUrl = "http://127.0.0.1:3847/health"
    $ready = $false
    for ($i = 0; $i -lt 16; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $health = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2
            Write-Host "Task started and healthy at $healthUrl (gateway: $($health.gateway.state))." -ForegroundColor Green
            $ready = $true
            break
        } catch {
            # Waiting for HTTP server
        }
    }
    if (-not $ready) {
        Write-Warning "Task '$TaskName' was started, but $healthUrl did not respond within 8s."
    }
}

<#
.SYNOPSIS
Starts the shared local DiscordMCP Streamable HTTP server (dist/http.js).

.DESCRIPTION
Runs the local Streamable HTTP MCP server bound to 127.0.0.1 (default port 3847)
with a single shared Discord Gateway v10 WebSocket listener.
Never passes secrets via command-line arguments; reads DISCORD_BOT_TOKEN from
environment variables or the gitignored .env file in the project root.

.PARAMETER Background
Start the server as a hidden background process, redirect logs to .data/, and
wait for /health to respond.

.PARAMETER HostAddress
Optional bind host override (sets DISCORD_MCP_HOST; defaults to 127.0.0.1).

.PARAMETER Port
Optional bind port override (sets DISCORD_MCP_PORT; defaults to 3847).

.PARAMETER NoBuild
Skip automatic `npm run build` check when dist/http.js is missing.
#>
[CmdletBinding()]
param(
    [switch]$Background,
    [string]$HostAddress,
    [int]$Port,
    [switch]$NoBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$entrypoint = Join-Path $projectRoot "dist\http.js"
$nodeCmd = Get-Command node -ErrorAction Stop
$nodePath = $nodeCmd.Source

if (-not (Test-Path -LiteralPath $entrypoint)) {
    if ($NoBuild) {
        throw "Built entrypoint not found at $entrypoint. Run 'npm run build' first."
    }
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

if ($HostAddress) {
    $env:DISCORD_MCP_HOST = $HostAddress
}
if ($Port -gt 0) {
    $env:DISCORD_MCP_PORT = "$Port"
}

$effectiveHost = if ($env:DISCORD_MCP_HOST) { $env:DISCORD_MCP_HOST } else { "127.0.0.1" }
$effectivePort = if ($env:DISCORD_MCP_PORT) { $env:DISCORD_MCP_PORT } else { "3847" }
$healthUrl = "http://${effectiveHost}:${effectivePort}/health"

if (-not $Background) {
    Write-Host "Starting DiscordMCP HTTP server in foreground (MCP: http://${effectiveHost}:${effectivePort}/mcp)..." -ForegroundColor Cyan
    Push-Location $projectRoot
    try {
        & $nodePath $entrypoint
    } finally {
        Pop-Location
    }
    exit $LASTEXITCODE
}

$dataDir = Join-Path $projectRoot ".data"
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$stdoutLog = Join-Path $dataDir "http-stdout.log"
$stderrLog = Join-Path $dataDir "http-stderr.log"

$proc = Start-Process `
    -FilePath $nodePath `
    -ArgumentList @("`"$entrypoint`"") `
    -WorkingDirectory $projectRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutLog `
    -RedirectStandardError $stderrLog `
    -PassThru

$ready = $false
$healthResponse = $null
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    if ($proc.HasExited) {
        throw "DiscordMCP HTTP server exited early (code $($proc.ExitCode)). Check $stderrLog."
    }
    try {
        $healthResponse = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2
        $ready = $true
        break
    } catch {
        # Still starting up
    }
}

if (-not $ready) {
    Write-Warning "Process started (PID $($proc.Id)), but $healthUrl did not respond within 10s. Check $stderrLog."
    exit 1
}

Write-Host "DiscordMCP HTTP server running in background (PID $($proc.Id))." -ForegroundColor Green
Write-Host "  MCP URL:    http://${effectiveHost}:${effectivePort}/mcp" -ForegroundColor Cyan
Write-Host "  Health URL: $healthUrl" -ForegroundColor Cyan
Write-Host "  Gateway:    $($healthResponse.gateway.state)" -ForegroundColor Cyan
Write-Host "  Logs:       $stderrLog" -ForegroundColor DarkGray

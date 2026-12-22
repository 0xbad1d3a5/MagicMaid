<#
.SYNOPSIS
Starts the shared local MagicMaid Streamable HTTP server (dist/http.js).

.DESCRIPTION
Runs the local Streamable HTTP MCP server bound to 127.0.0.1 (default port 3847)
with a single shared Discord Gateway v10 WebSocket listener.
Never passes secrets via command-line arguments; reads DISCORD_BOT_TOKEN from
environment variables or the gitignored .env file in the project root.

.PARAMETER Background
Start the server in the background and wait until it answers. Logs go to .data/.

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

if (-not $Background) {
    Write-Host "Starting MagicMaid HTTP server in foreground (MCP: http://${effectiveHost}:${effectivePort}/mcp)..." -ForegroundColor Cyan
    Push-Location $projectRoot
    try {
        & $nodePath $entrypoint
    } finally {
        Pop-Location
    }
    exit $LASTEXITCODE
}

Push-Location $projectRoot
try {
    & $nodePath (Join-Path $projectRoot "dist\launch.js")
} finally {
    Pop-Location
}
exit $LASTEXITCODE

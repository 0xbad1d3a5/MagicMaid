<#
.SYNOPSIS
Safely saves your Discord Bot token outside source control.

.DESCRIPTION
Prompts with masked input (so the token is not echoed or saved in shell history)
and stores DISCORD_BOT_TOKEN either in the gitignored .env file in the project root
(default) or in your Windows User environment variables (-UserEnv).

.PARAMETER UserEnv
Store DISCORD_BOT_TOKEN in your Windows User environment variables instead of .env.
#>
[CmdletBinding()]
param(
    [switch]$UserEnv
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $projectRoot ".env"

Write-Host "Enter your Discord Bot Token from the Discord Developer Portal (Bot -> Token)." -ForegroundColor Cyan
Write-Host "Never use a personal user token. Input is hidden." -ForegroundColor DarkGray
$secureToken = Read-Host -Prompt "DISCORD_BOT_TOKEN" -AsSecureString

$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
    $plainToken = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
} finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}

if ($null -eq $plainToken) {
    throw "No token entered. Aborting without changes."
}

$plainToken = $plainToken.Trim()
if ($plainToken -match '^(?i)Bot\s+(.+)$') {
    $plainToken = $Matches[1].Trim()
}

if ([string]::IsNullOrWhiteSpace($plainToken)) {
    throw "Token cannot be empty. Aborting without changes."
}

if ($UserEnv) {
    [Environment]::SetEnvironmentVariable("DISCORD_BOT_TOKEN", $plainToken, "User")
    $plainToken = $null
    Write-Host "Saved DISCORD_BOT_TOKEN to your Windows User environment variables." -ForegroundColor Green
    Write-Host "Restart the GitHub Copilot app (or your terminal) so new processes pick it up." -ForegroundColor Yellow
    exit 0
}

$lines = @()
if (Test-Path -LiteralPath $envFile) {
    $existing = Get-Content -LiteralPath $envFile
    $replaced = $false
    foreach ($line in $existing) {
        if ($line -match '^\s*(export\s+)?DISCORD_BOT_TOKEN\s*=') {
            $lines += "DISCORD_BOT_TOKEN=$plainToken"
            $replaced = $true
        } else {
            $lines += $line
        }
    }
    if (-not $replaced) {
        $lines += "DISCORD_BOT_TOKEN=$plainToken"
    }
} else {
    $lines = @(
        "# Local Discord MCP configuration (gitignored - never commit)",
        "DISCORD_BOT_TOKEN=$plainToken"
    )
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines($envFile, $lines, $utf8NoBom)
$plainToken = $null
$lines = $null

# Restrict NTFS permissions on .env to the current user (best-effort)
try {
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $envFile /inheritance:r /grant:r "${currentUser}:(R,W)" | Out-Null
} catch {
    Write-Warning "Saved .env, but could not tighten NTFS file permissions automatically."
}

Write-Host "Saved DISCORD_BOT_TOKEN to $envFile (gitignored)." -ForegroundColor Green
Write-Host "No restart needed if the MCP server reads .env on demand." -ForegroundColor DarkGray

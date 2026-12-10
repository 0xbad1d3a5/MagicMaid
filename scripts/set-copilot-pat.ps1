<#
.SYNOPSIS
Safely saves a fine-grained GitHub PAT (COPILOT_GITHUB_TOKEN) for unattended Copilot CLI auth.

.DESCRIPTION
Prompts with masked input (so the PAT is not echoed or saved in PowerShell history)
and stores COPILOT_GITHUB_TOKEN either in the gitignored .env file in C:\DiscordMCP
(default, isolated to DiscordMCP with user-only NTFS ACLs) or in Windows User env vars (-UserEnv).

Create a fine-grained PAT on GitHub:
  https://github.com/settings/personal-access-tokens/new
  - Resource owner: your personal account (not an org)
  - Account permissions -> Copilot Requests: Read-only (no repo permissions required)

.PARAMETER UserEnv
Store COPILOT_GITHUB_TOKEN in Windows User environment variables instead of .env.
#>
[CmdletBinding()]
param(
    [switch]$UserEnv
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $projectRoot ".env"

Write-Host "Enter your fine-grained GitHub PAT (github_pat_...) with 'Copilot Requests' permission." -ForegroundColor Cyan
Write-Host "Create one at: https://github.com/settings/personal-access-tokens/new" -ForegroundColor DarkGray
Write-Host "Input is hidden and will not appear in PowerShell history." -ForegroundColor DarkGray
$secureToken = Read-Host -Prompt "COPILOT_GITHUB_TOKEN" -AsSecureString

$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
    $plainToken = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
} finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}

if ([string]::IsNullOrWhiteSpace($plainToken)) {
    throw "Token cannot be empty. Aborting without changes."
}

$plainToken = $plainToken.Trim()
if ($plainToken -match '^ghp_') {
    throw "Classic PATs (ghp_...) are NOT supported by Copilot CLI. Create a fine-grained PAT (github_pat_...) with 'Copilot Requests' permission instead."
}

if ($UserEnv) {
    [Environment]::SetEnvironmentVariable("COPILOT_GITHUB_TOKEN", $plainToken, "User")
    $plainToken = $null
    Write-Host "Saved COPILOT_GITHUB_TOKEN to your Windows User environment variables." -ForegroundColor Green
    exit 0
}

$lines = @()
if (Test-Path -LiteralPath $envFile) {
    $existing = Get-Content -LiteralPath $envFile
    $replaced = $false
    foreach ($line in $existing) {
        if ($line -match '^\s*(export\s+)?COPILOT_GITHUB_TOKEN\s*=') {
            $lines += "COPILOT_GITHUB_TOKEN=$plainToken"
            $replaced = $true
        } else {
            $lines += $line
        }
    }
    if (-not $replaced) {
        $lines += "COPILOT_GITHUB_TOKEN=$plainToken"
    }
} else {
    $lines = @(
        "# Local Discord MCP configuration (gitignored - never commit)",
        "COPILOT_GITHUB_TOKEN=$plainToken"
    )
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines($envFile, $lines, $utf8NoBom)
$plainToken = $null
$lines = $null

try {
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $envFile /inheritance:r /grant:r "${currentUser}:(R,W)" | Out-Null
} catch {
    Write-Warning "Saved .env, but could not tighten NTFS file permissions automatically."
}

Write-Host "Saved COPILOT_GITHUB_TOKEN to $envFile (gitignored, user-only ACL)." -ForegroundColor Green
Write-Host "Next: restart DiscordMCP (scripts\restart-http.ps1) and register the S4U Startup task." -ForegroundColor Yellow

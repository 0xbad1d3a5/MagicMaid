<#
.SYNOPSIS
Starts Teto's desktop helper at every sign-in, so Teto can start programs on the Windows desktop.

.DESCRIPTION
Adds dist\desktop-helper.js to this user's startup apps (no admin rights, scheduled task or password).
conhost --headless runs it without a window. Run this again after changing the helper: it reloads the
running one. Programs it started keep running, but the new helper no longer knows them.

.PARAMETER Remove
Takes it out of the startup apps again. A running helper stays until the next sign-out.
#>
[CmdletBinding()]
param([switch]$Remove)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$name = "Teto desktop helper"
if ($Remove) {
    Remove-ItemProperty -Path $runKey -Name $name -ErrorAction SilentlyContinue
    Write-Host "The desktop helper no longer starts at sign-in." -ForegroundColor Green
    return
}

$node = (Get-Command node -ErrorAction Stop).Source
$helper = Join-Path (Split-Path -Parent $PSScriptRoot) "dist\desktop-helper.js"
if (-not (Test-Path $helper)) { throw "Run 'npm run build' first." }
$conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
Set-ItemProperty -Path $runKey -Name $name -Value "`"$conhost`" --headless `"$node`" `"$helper`""
Write-Host "The desktop helper starts at every sign-in." -ForegroundColor Green

$ErrorActionPreference = "Continue"
& $node $helper --reload 2>$null
if ($LASTEXITCODE -eq 0) {
    Write-Host "Reloaded the running one." -ForegroundColor Green
} elseif (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Start-Process $conhost -ArgumentList "--headless", "`"$node`"", "`"$helper`""
    Write-Host "Started it." -ForegroundColor Green
} else {
    Write-Host "It isn't running yet. Sign in again, or run this script in a normal PowerShell window (from here, it would get admin rights)." -ForegroundColor Yellow
}

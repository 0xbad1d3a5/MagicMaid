<#
.SYNOPSIS
Starts Teto in the background, then finishes. Windows Task Scheduler runs this at startup.

.DESCRIPTION
dist\launch.js starts main Teto (dist\http.js), which starts the Copilot manager (dist\acp-daemon.js)
itself. Nothing stays behind to restart them: if either one crashes, the other stops as well and Teto
stays offline until this runs again. Crash reasons are kept in .data\crash.log.
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$env:PYTHONUTF8 = "1"

$projectRoot = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $projectRoot ".data"
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
Set-Location $projectRoot

$node = (Get-Command node -ErrorAction Stop).Source
$ErrorActionPreference = "Continue"
$output = (& $node (Join-Path $projectRoot "dist\launch.js") 2>&1 | Out-String).Trim()
$code = $LASTEXITCODE
Add-Content -LiteralPath (Join-Path $dataDir "service.log") -Value "$(Get-Date -Format o) [start] $output" -Encoding utf8
Write-Output $output
exit $code

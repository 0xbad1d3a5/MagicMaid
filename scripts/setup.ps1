<#
.SYNOPSIS
Installs or repairs every MagicMaid dependency. Safe to re-run; satisfied steps are no-ops.

.DESCRIPTION
1. Node: `npm ci` when node_modules is missing or doesn't satisfy package.json, then `npm run build`.
2. Python: creates .data\.venv (Python 3.15) if missing and installs the pinned
   python\requirements.txt plus every plugins\*\requirements.txt.
3. Vendor: downloads the pinned, SHA-256-verified binaries from vendor.lock.json
   into .data\vendor (FriBiDi for table text shaping, openWakeWord feature models).

The wake-word training environment lives in WSL and is set up separately from
python\requirements-train.txt.

.PARAMETER Python
Base interpreter used to create .data\.venv (default: `py -3.15`, then C:\Python315\python.exe).

.PARAMETER SkipNode
Skip the npm install/build step.
#>
[CmdletBinding()]
param(
    [string]$Python,
    [switch]$SkipNode
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RequiredPython = "3.15"
$projectRoot = Split-Path -Parent $PSScriptRoot
$venvDir = Join-Path $projectRoot ".data\.venv"
$venvPython = Join-Path $venvDir "Scripts\python.exe"

function Invoke-Checked([string]$Label, [scriptblock]$Command) {
    Write-Host "==> $Label" -ForegroundColor Cyan
    & $Command
    if ($LASTEXITCODE -ne 0) {
        throw "$Label failed with exit code $LASTEXITCODE."
    }
}

function Resolve-BasePython {
    if ($Python) { return @($Python) }
    $py = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($py) {
        & $py.Source "-$RequiredPython" -c "import sys" 2>$null
        if ($LASTEXITCODE -eq 0) { return @($py.Source, "-$RequiredPython") }
    }
    $default = "C:\Python{0}\python.exe" -f $RequiredPython.Replace(".", "")
    if (Test-Path -LiteralPath $default) { return @($default) }
    throw "Python $RequiredPython not found. Install it or pass -Python <path-to-python.exe>."
}

Push-Location $projectRoot
try {
    if (-not $SkipNode) {
        $needsInstall = -not (Test-Path -LiteralPath (Join-Path $projectRoot "node_modules"))
        if (-not $needsInstall) {
            & npm ls --depth=0 --silent *> $null
            $needsInstall = $LASTEXITCODE -ne 0
        }
        if ($needsInstall) {
            Invoke-Checked "npm ci" { npm ci --no-audit --no-fund }
        } else {
            Write-Host "==> node_modules satisfies package.json" -ForegroundColor Cyan
        }
        Invoke-Checked "npm run build" { npm run build --silent }
    }

    if (-not (Test-Path -LiteralPath $venvPython)) {
        $base = @(Resolve-BasePython)
        $baseArgs = @()
        if ($base.Length -gt 1) { $baseArgs = $base[1..($base.Length - 1)] }
        Invoke-Checked "create .data\.venv" { & $base[0] @baseArgs -m venv $venvDir }
    }
    $venvVersion = (& $venvPython -c "import sys; print('%d.%d' % sys.version_info[:2])").Trim()
    if ($venvVersion -ne $RequiredPython) {
        Write-Warning ".data\.venv uses Python $venvVersion; expected $RequiredPython. Delete .data\.venv and re-run to rebuild it."
    }

    $requirements = @("python\requirements.txt") + @(
        Get-ChildItem -Path (Join-Path $projectRoot "plugins") -Filter requirements.txt -Recurse -File -ErrorAction SilentlyContinue |
            ForEach-Object { $_.FullName }
    )
    $pipArgs = @("-m", "pip", "install", "--disable-pip-version-check", "--quiet")
    foreach ($req in $requirements) { $pipArgs += @("-r", $req) }
    Invoke-Checked "pip install ($($requirements.Count) requirement files)" { & $venvPython @pipArgs }

    Invoke-Checked "fetch pinned vendor binaries" { & $venvPython (Join-Path $projectRoot "python\fetch-vendor.py") }

    Write-Host "MagicMaid dependencies are ready." -ForegroundColor Green
} finally {
    Pop-Location
}

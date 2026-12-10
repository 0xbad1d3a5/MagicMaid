<#
.SYNOPSIS
Stops and removes the DiscordMCP Windows Task Scheduler startup task.

.PARAMETER TaskName
Scheduled task name to remove (default: DiscordMCP-HTTP).
#>
[CmdletBinding()]
param(
    [string]$TaskName = "DiscordMCP-HTTP"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($null -eq $existing) {
    Write-Host "Scheduled task '$TaskName' is not installed." -ForegroundColor Yellow
    exit 0
}

try {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
} catch {
    # Ignore if task is not currently running
}

Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Removed scheduled task '$TaskName'." -ForegroundColor Green

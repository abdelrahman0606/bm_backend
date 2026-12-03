<#
.SYNOPSIS
  Registers the local development mongod to start at logon, so the Time
  Management database is up without anyone remembering to start it.

.DESCRIPTION
  The portable mongod of `scripts/start-local-mongod.cmd` is not a Windows
  service, so after a reboot nothing listens on 127.0.0.1:27017: the backend
  logs `ECONNREFUSED 127.0.0.1:27017` every 10 seconds and every Time
  Management route answers 503 until it is started by hand.

  This is the Windows counterpart of `systemctl enable mongod` on the
  deployment server. It registers a per-user scheduled task that runs
  `start-local-mongod.cmd` at logon, in a hidden window.

  A per-user task on purpose: it needs no administrator rights and no service
  installation, and it runs as the developer who owns D:\mongodb-data, so the
  data files keep the same owner they have today.

.PARAMETER Remove
  Unregisters the task instead of creating it.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-local-mongod-autostart.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-local-mongod-autostart.ps1 -Remove
#>
[CmdletBinding()]
param(
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'

$taskName = 'bm-backend-local-mongod'
$starter = Join-Path $PSScriptRoot 'start-local-mongod.cmd'

function Write-Log {
  param([string]$Message)
  Write-Host "[autostart] $Message"
}

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue

if ($Remove) {
  if ($null -eq $existing) {
    Write-Log "no task named '$taskName' is registered; nothing to remove"
    exit 0
  }
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  Write-Log "removed '$taskName'. mongod keeps running until you stop it or reboot."
  exit 0
}

if (-not (Test-Path -LiteralPath $starter)) {
  throw "start-local-mongod.cmd not found next to this script (looked in $PSScriptRoot)"
}

# cmd.exe /c, so the window the batch file would otherwise show stays hidden.
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$starter`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal `
  -UserId "$env:USERDOMAIN\$env:USERNAME" `
  -LogonType Interactive `
  -RunLevel Limited

Register-ScheduledTask `
  -TaskName $taskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Principal $principal `
  -Description 'Starts the portable mongod that the Time Management feature reads and writes (127.0.0.1:27017, replica set rs-tm).' `
  -Force | Out-Null

if ($null -eq $existing) {
  Write-Log "registered '$taskName': mongod now starts at logon"
} else {
  Write-Log "updated '$taskName': mongod now starts at logon"
}
Write-Log "start it now without logging out:  Start-ScheduledTask -TaskName $taskName"
Write-Log "remove it again:                   -Remove"

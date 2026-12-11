param(
    [string]$SourceDirectory = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'
$TaskName = 'NemesisBootOrder'
$LegacyTaskName = 'BootOrderGuard'
$InstallDirectory = "$env:ProgramData\NemesisBootOrder"
$SourceScript = Join-Path $SourceDirectory 'repair-boot-order.ps1'
$InstalledScript = Join-Path $InstallDirectory 'repair-boot-order.ps1'
$TemporaryScript = Join-Path $InstallDirectory 'repair-boot-order.ps1.installing'

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'run this installer from an elevated PowerShell'
}
if (-not (Test-Path $SourceScript)) { throw "missing source script: $SourceScript" }

New-Item -ItemType Directory -Path $InstallDirectory -Force | Out-Null
& icacls.exe $InstallDirectory /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'could not restrict the install-directory ACL' }

Copy-Item -Path $SourceScript -Destination $TemporaryScript -Force
if ((Get-FileHash $SourceScript).Hash -ne (Get-FileHash $TemporaryScript).Hash) {
    throw 'staged repair script hash does not match its source'
}
Move-Item -Path $TemporaryScript -Destination $InstalledScript -Force
Unblock-File $InstalledScript

Stop-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $LegacyTaskName -Confirm:$false -ErrorAction SilentlyContinue

$action = New-ScheduledTaskAction `
    -Execute 'powershell.exe' `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$InstalledScript`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$trigger.Delay = 'PT30S'
$taskPrincipal = New-ScheduledTaskPrincipal `
    -UserId 'SYSTEM' `
    -LogonType ServiceAccount `
    -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 3)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $taskPrincipal `
    -Settings $settings `
    -Description 'Preserve UEFI USB, Linux systemd-boot, then Windows Boot Manager order on native Nemesis boots.' `
    -Force | Out-Null

& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $InstalledScript
if ($LASTEXITCODE -ne 0) { throw 'initial boot-order repair failed' }
Write-Output "Installed $TaskName using $InstalledScript and removed $LegacyTaskName"

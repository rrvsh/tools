$ErrorActionPreference = 'Stop'
$TaskName = 'NemesisBootOrder'
$InstallDirectory = "$env:ProgramData\NemesisBootOrder"
$InstalledScript = Join-Path $InstallDirectory 'repair-boot-order.ps1'

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'run this uninstaller from an elevated PowerShell'
}

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
    $actions = @($task.Actions)
    if ($actions.Count -ne 1 -or $actions[0].Execute -ine 'powershell.exe' -or $actions[0].Arguments -notlike "*$InstalledScript*") {
        throw "refusing to remove $TaskName because its action is not the expected installed script"
    }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

Remove-Item -Path $InstalledScript -Force -ErrorAction SilentlyContinue
Remove-Item -Path "$InstalledScript.installing" -Force -ErrorAction SilentlyContinue
Write-Output "Removed $TaskName; retained logs in $InstallDirectory"

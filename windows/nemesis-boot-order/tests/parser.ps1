$ErrorActionPreference = 'Stop'
$scriptPath = Join-Path $PSScriptRoot '..\repair-boot-order.ps1'
$source = Get-Content $scriptPath -Raw
if ($source -notmatch "(?s)Add-Type -TypeDefinition @'\r?\n(.*?)\r?\n'@") {
    throw 'could not extract embedded firmware parser'
}
Add-Type -TypeDefinition $matches[1]

function Join-Bytes {
    param([byte[][]]$Arrays)
    $result = [byte[]]::new(($Arrays | ForEach-Object Length | Measure-Object -Sum).Sum)
    $offset = 0
    foreach ($array in $Arrays) {
        $array.CopyTo($result, $offset)
        $offset += $array.Length
    }
    return $result
}

function New-Node {
    param([byte]$Type, [byte]$Subtype, [byte[]]$Body)
    $node = [byte[]]::new(4 + $Body.Length)
    $node[0] = $Type
    $node[1] = $Subtype
    [BitConverter]::GetBytes([uint16]$node.Length).CopyTo($node, 2)
    $Body.CopyTo($node, 4)
    return $node
}

$partition = [Guid]'40e609c8-6601-421d-939c-d7b640746a2c'
$hardDriveBody = [byte[]]::new(38)
$partition.ToByteArray().CopyTo($hardDriveBody, 20)
$hardDriveBody[36] = 2
$hardDriveBody[37] = 2
$hardDriveNode = New-Node 4 1 $hardDriveBody
$fileBody = [Text.Encoding]::Unicode.GetBytes("\EFI\systemd\systemd-bootx64.efi`0")
$fileNode = New-Node 4 4 $fileBody
$usbNode = New-Node 3 5 ([byte[]](1, 0))
$endNode = [byte[]](0x7f, 0xff, 4, 0)
$devicePath = Join-Bytes @($usbNode, $hardDriveNode, $fileNode, $endNode)
$description = [Text.Encoding]::Unicode.GetBytes("NixOS`0")
$loadOption = [byte[]]::new(6 + $description.Length + $devicePath.Length)
[BitConverter]::GetBytes([uint32]1).CopyTo($loadOption, 0)
[BitConverter]::GetBytes([uint16]$devicePath.Length).CopyTo($loadOption, 4)
$description.CopyTo($loadOption, 6)
$devicePath.CopyTo($loadOption, 6 + $description.Length)

$parsed = [FirmwareNative]::ParseLoadOption($loadOption)
if (-not $parsed.Active) { throw 'active load-option attribute was not detected' }
if ($parsed.PartitionGuid -ne $partition) { throw "partition mismatch: $($parsed.PartitionGuid)" }
if ($parsed.FilePath -ne '\EFI\systemd\systemd-bootx64.efi') { throw "path mismatch: $($parsed.FilePath)" }
if (-not $parsed.HasUsbNode) { throw 'USB device-path node was not detected' }

$bbsNode = New-Node 5 1 ([byte[]](0, 0, 0, 0))
$bbsPath = Join-Bytes @($bbsNode, $endNode)
$bbsLoadOption = [byte[]]::new(6 + $description.Length + $bbsPath.Length)
[BitConverter]::GetBytes([uint16]$bbsPath.Length).CopyTo($bbsLoadOption, 4)
$description.CopyTo($bbsLoadOption, 6)
$bbsPath.CopyTo($bbsLoadOption, 6 + $description.Length)
if ([FirmwareNative]::ParseLoadOption($bbsLoadOption).HasUsbNode) {
    throw 'legacy BBS entry was incorrectly classified as UEFI USB'
}

Write-Output 'Firmware load-option parser tests passed'

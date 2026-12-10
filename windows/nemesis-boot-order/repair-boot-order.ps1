param(
    [switch]$Check
)

$ErrorActionPreference = 'Stop'
$PhysicalSystemUuid = '03560274-043C-0535-AB06-E50700080009'
$GlobalNamespace = '{8BE4DF61-93CA-11D2-AA0D-00E098032B8C}'
$LinuxPartition = '40E609C8-6601-421D-939C-D7B640746A2C'
$LinuxPath = '\EFI\systemd\systemd-bootx64.efi'
$WindowsPartition = '7B5102AE-BCCA-46E3-93C6-D9D905328DE4'
$WindowsPath = '\EFI\Microsoft\Boot\bootmgfw.efi'
$StateDirectory = "$env:ProgramData\NemesisBootOrder"
$LogPath = Join-Path $StateDirectory 'boot-order.log'

New-Item -ItemType Directory -Path $StateDirectory -Force | Out-Null
if ((Test-Path $LogPath) -and (Get-Item $LogPath).Length -gt 1MB) {
    Move-Item $LogPath "$LogPath.1" -Force
}

function Write-GuardLog {
    param([string]$Message)
    Add-Content -Path $LogPath -Value "$(Get-Date -Format s) $Message"
}

$mutex = [System.Threading.Mutex]::new($false, 'Global\NemesisBootOrder')
if (-not $mutex.WaitOne([TimeSpan]::FromSeconds(10))) {
    throw 'another boot-order repair is running'
}

try {
    $systemUuid = (Get-CimInstance Win32_ComputerSystemProduct).UUID.ToUpperInvariant()
    if ($systemUuid -ne $PhysicalSystemUuid) {
        Write-GuardLog "NOOP system UUID $systemUuid"
        Write-Output "No firmware changes on system UUID $systemUuid"
        exit 0
    }

    if (-not ('FirmwareNative' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public sealed class FirmwareVariable {
    public byte[] Data { get; set; }
    public uint Attributes { get; set; }
}

public sealed class FirmwareEntry {
    public bool Active { get; set; }
    public Guid? PartitionGuid { get; set; }
    public string FilePath { get; set; }
    public bool HasUsbNode { get; set; }
}

public static class FirmwareNative {
    const uint TOKEN_ADJUST_PRIVILEGES = 0x20;
    const uint TOKEN_QUERY = 0x8;
    const uint SE_PRIVILEGE_ENABLED = 0x2;

    [StructLayout(LayoutKind.Sequential)]
    struct LUID { public uint LowPart; public int HighPart; }
    [StructLayout(LayoutKind.Sequential)]
    struct TOKEN_PRIVILEGES { public uint PrivilegeCount; public LUID Luid; public uint Attributes; }

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool LookupPrivilegeValue(string lpSystemName, string lpName, out LUID lpLuid);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool AdjustTokenPrivileges(IntPtr TokenHandle, bool DisableAllPrivileges, ref TOKEN_PRIVILEGES NewState, uint BufferLength, IntPtr PreviousState, IntPtr ReturnLength);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFirmwareEnvironmentVariableEx(string name, string guid, byte[] buffer, uint size, out uint attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetFirmwareEnvironmentVariableEx(string name, string guid, byte[] value, uint size, uint attributes);

    public static void EnablePrivilege() {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, out token)) throw new Win32Exception();
        try {
            LUID luid;
            if (!LookupPrivilegeValue(null, "SeSystemEnvironmentPrivilege", out luid)) throw new Win32Exception();
            var privileges = new TOKEN_PRIVILEGES { PrivilegeCount = 1, Luid = luid, Attributes = SE_PRIVILEGE_ENABLED };
            if (!AdjustTokenPrivileges(token, false, ref privileges, 0, IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
            int error = Marshal.GetLastWin32Error();
            if (error != 0) throw new Win32Exception(error);
        } finally { CloseHandle(token); }
    }

    public static FirmwareVariable Read(string name, string guid) {
        var buffer = new byte[65536];
        uint attributes;
        uint size = GetFirmwareEnvironmentVariableEx(name, guid, buffer, (uint)buffer.Length, out attributes);
        if (size == 0) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not read firmware variable " + name);
        Array.Resize(ref buffer, (int)size);
        return new FirmwareVariable { Data = buffer, Attributes = attributes };
    }

    public static void Write(string name, string guid, byte[] value, uint attributes) {
        if (!SetFirmwareEnvironmentVariableEx(name, guid, value, (uint)value.Length, attributes))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not write firmware variable " + name);
    }

    public static FirmwareEntry ParseLoadOption(byte[] data) {
        if (data.Length < 8) throw new InvalidOperationException("EFI load option is truncated");
        int pathLength = BitConverter.ToUInt16(data, 4);
        int pathStart = 6;
        while (pathStart + 1 < data.Length && (data[pathStart] != 0 || data[pathStart + 1] != 0)) pathStart += 2;
        pathStart += 2;
        int pathEnd = pathStart + pathLength;
        if (pathStart > data.Length || pathEnd > data.Length) throw new InvalidOperationException("EFI device path is truncated");

        var result = new FirmwareEntry { Active = (BitConverter.ToUInt32(data, 0) & 1) != 0 };
        var path = new StringBuilder();
        for (int offset = pathStart; offset + 4 <= pathEnd;) {
            byte type = data[offset];
            byte subtype = data[offset + 1];
            int length = BitConverter.ToUInt16(data, offset + 2);
            if (length < 4 || offset + length > pathEnd) throw new InvalidOperationException("EFI device-path node is invalid");
            if (type == 0x04 && subtype == 0x01 && length >= 42 && data[offset + 41] == 0x02) {
                var signature = new byte[16];
                Buffer.BlockCopy(data, offset + 24, signature, 0, 16);
                result.PartitionGuid = new Guid(signature);
            }
            if (type == 0x04 && subtype == 0x04 && length > 4) {
                path.Append(Encoding.Unicode.GetString(data, offset + 4, length - 4).TrimEnd('\0'));
            }
            if (type == 0x03 && (subtype == 0x05 || subtype == 0x0f || subtype == 0x10)) result.HasUsbNode = true;
            offset += length;
            if (type == 0x7f && subtype == 0xff) break;
        }
        result.FilePath = path.ToString().Replace('/', '\\');
        return result;
    }
}
'@
    }

    [FirmwareNative]::EnablePrivilege()
    $bootOrderVariable = [FirmwareNative]::Read('BootOrder', $GlobalNamespace)
    if (($bootOrderVariable.Data.Length % 2) -ne 0) { throw 'BootOrder has an invalid byte length' }

    $order = [System.Collections.Generic.List[uint16]]::new()
    for ($offset = 0; $offset -lt $bootOrderVariable.Data.Length; $offset += 2) {
        $order.Add([BitConverter]::ToUInt16($bootOrderVariable.Data, $offset))
    }

    $entries = @{}
    foreach ($identifier in $order) {
        $name = 'Boot{0:X4}' -f $identifier
        $variable = [FirmwareNative]::Read($name, $GlobalNamespace)
        $entries[$identifier] = [FirmwareNative]::ParseLoadOption($variable.Data)
    }

    $linux = @($order | Where-Object {
        $entry = $entries[$_]
        $entry.PartitionGuid -and
        $entry.PartitionGuid.ToString().ToUpperInvariant() -eq $LinuxPartition -and
        $entry.FilePath -ieq $LinuxPath
    })
    $windows = @($order | Where-Object {
        $entry = $entries[$_]
        $entry.PartitionGuid -and
        $entry.PartitionGuid.ToString().ToUpperInvariant() -eq $WindowsPartition -and
        $entry.FilePath -ieq $WindowsPath
    })
    if ($linux.Count -ne 1) { throw "expected one Linux entry, found $($linux.Count)" }
    if (-not $entries[$linux[0]].Active) { throw "Linux entry Boot$('{0:X4}' -f $linux[0]) is inactive" }
    if ($windows.Count -lt 1) { throw "expected at least one Windows entry, found $($windows.Count)" }
    $activeWindows = @($windows | Where-Object { $entries[$_].Active })
    if ($activeWindows.Count -lt 1) { throw 'expected at least one active Windows entry, found 0' }

    # Some firmware keeps a duplicate, device-path-identical Windows entry next to the real
    # one. $activeWindows is built in BootOrder sequence, so the first entry is the active
    # match this firmware boots first; promote it and leave duplicates in the untouched tail.
    $usb = @($order | Where-Object { $entries[$_].HasUsbNode })
    $managed = @($usb) + @($linux[0], $activeWindows[0])
    $remaining = @($order | Where-Object { $managed -notcontains $_ })
    $expected = @($managed) + @($remaining)
    $correct = (($order -join ',') -eq ($expected -join ','))

    if ($Check) {
        if (-not $correct) {
            throw "firmware order is $(($order | ForEach-Object { '{0:X4}' -f $_ }) -join ','); expected $(($expected | ForEach-Object { '{0:X4}' -f $_ }) -join ',')"
        }
        $formatted = $order | ForEach-Object { '{0:X4}' -f $_ }
        Write-GuardLog "OK $($formatted -join ',')"
        Write-Output "Firmware order is correct: $($formatted -join ',')"
        exit 0
    }

    $changed = $false
    if (-not $correct) {
        $bytes = [byte[]]::new($expected.Count * 2)
        for ($index = 0; $index -lt $expected.Count; $index++) {
            [BitConverter]::GetBytes([uint16]$expected[$index]).CopyTo($bytes, $index * 2)
        }
        [FirmwareNative]::Write('BootOrder', $GlobalNamespace, $bytes, $bootOrderVariable.Attributes)
        $changed = $true
    }

    $verified = [FirmwareNative]::Read('BootOrder', $GlobalNamespace).Data
    $verifiedOrder = for ($offset = 0; $offset -lt $verified.Length; $offset += 2) {
        [BitConverter]::ToUInt16($verified, $offset)
    }
    if (($verifiedOrder -join ',') -ne ($expected -join ',')) {
        throw 'firmware BootOrder verification failed'
    }
    $formatted = $verifiedOrder | ForEach-Object { '{0:X4}' -f $_ }
    if ($changed) {
        Write-GuardLog "REPAIRED $($formatted -join ',')"
    } else {
        Write-GuardLog "OK (no change) $($formatted -join ',')"
    }
    Write-Output "Firmware order is correct: $($formatted -join ',')"
} catch {
    Write-GuardLog "ERROR $($_.Exception.Message)"
    throw
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}

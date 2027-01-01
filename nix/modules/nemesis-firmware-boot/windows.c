#include <Uefi.h>
#include <Guid/GlobalVariable.h>
#include <Protocol/DevicePath.h>
#include <Protocol/Smbios.h>
#include "identity.h"

static EFI_GUID global = EFI_GLOBAL_VARIABLE;
static const UINT32 attributes = EFI_VARIABLE_NON_VOLATILE | EFI_VARIABLE_BOOTSERVICE_ACCESS |
                                 EFI_VARIABLE_RUNTIME_ACCESS;

static BOOLEAN equal_guid(const UINT8 *bytes, const UINT8 expected[16]) {
    for (UINTN i = 0; i < 16; i++)
        if (bytes[i] != expected[i]) return FALSE;
    return TRUE;
}

static BOOLEAN is_nemesis(EFI_BOOT_SERVICES *bs) {
    EFI_GUID guid = EFI_SMBIOS_PROTOCOL_GUID;
    EFI_SMBIOS_PROTOCOL *smbios;
    EFI_SMBIOS_HANDLE handle = SMBIOS_HANDLE_PI_RESERVED;
    EFI_SMBIOS_TYPE type = EFI_SMBIOS_TYPE_SYSTEM_INFORMATION;
    EFI_SMBIOS_TABLE_HEADER *record;
    return bs->LocateProtocol(&guid, NULL, (VOID **)&smbios) == EFI_SUCCESS &&
           smbios->GetNext(smbios, &handle, &type, &record, NULL) == EFI_SUCCESS &&
           record->Length >= OFFSET_OF(SMBIOS_TABLE_TYPE1, Uuid) + sizeof(EFI_GUID) &&
           equal_guid((UINT8 *)record + OFFSET_OF(SMBIOS_TABLE_TYPE1, Uuid), system_uuid);
}

// EFI_LOAD_OPTION and device-path nodes are packed, not necessarily aligned.
static UINT16 word(const UINT8 *p) {
    return p[0] | (p[1] << 8);
}

static UINT16 lower(UINT16 c) {
    return c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c;
}

static BOOLEAN same_path(const UINT8 *p, UINTN bytes, const CHAR16 *path) {
    while (bytes > 2 && *path) {
        if (lower(word(p)) != lower(*path)) return FALSE;
        path++;
        p += 2;
        bytes -= 2;
    }
    return bytes == 2 && !*path && !word(p);
}

enum target { INVALID, OTHER, LINUX, WINDOWS };

static enum target parse_option(const UINT8 *data, UINTN size) {
    if (size < 8) return INVALID;
    UINTN length = word(data + 4), start = 6;
    while (start + 2 <= size && word(data + start)) start += 2;
    start += 2;
    if (start > size || length > size - start) return INVALID;

    // Only one instance with a single GPT HD node followed by the complete
    // File node can identify a target. Never search the optional data tail.
    BOOLEAN hd = FALSE, file = FALSE, short_form = FALSE;
    enum target match = OTHER;
    const UINT8 *p = data + start;
    while (length >= 4) {
        UINTN n = word(p + 2);
        if (n < 4 || n > length) return INVALID;
        if (p[0] == END_DEVICE_PATH_TYPE) {
            if (p[1] != END_ENTIRE_DEVICE_PATH_SUBTYPE || n != 4 || length != 4)
                return INVALID;
            return file ? match : OTHER;
        }
        if (p[0] == MEDIA_DEVICE_PATH && p[1] == MEDIA_HARDDRIVE_DP) {
            if (hd || file || n != sizeof(HARDDRIVE_DEVICE_PATH)) return INVALID;
            hd = TRUE;
            short_form = p == data + start;
            const HARDDRIVE_DEVICE_PATH *disk = (const HARDDRIVE_DEVICE_PATH *)p;
            if (disk->MBRType == MBR_TYPE_EFI_PARTITION_TABLE_HEADER &&
                disk->SignatureType == SIGNATURE_TYPE_GUID) {
                if (equal_guid(disk->Signature, linux_uuid)) match = LINUX;
                if (equal_guid(disk->Signature, windows_uuid)) match = WINDOWS;
            }
        } else if (p[0] == MEDIA_DEVICE_PATH && p[1] == MEDIA_FILEPATH_DP) {
            if (file || n < 6 || n % 2 || word(p + n - 2)) return INVALID;
            file = TRUE;
            if (match != OTHER && !same_path(p + 4, n - 4, match == LINUX ? linux_path : windows_path))
                match = OTHER;
            // Both Nemesis entries use the HD/File short form. A leading node
            // (e.g. URI) can change firmware dispatch even with an exact suffix.
            if (match != OTHER && !short_form) return INVALID;
        } else if (hd || file) {
            return INVALID;
        }
        length -= n;
        p += n;
    }
    return INVALID;
}

static CHAR16 *select_windows(EFI_RUNTIME_SERVICES *rt, UINT16 *selected) {
    UINT16 current;
    // Keep bounded variable buffers off the firmware stack. Oversize reads fail closed.
    static UINT16 order[1024];
    static UINT8 option[65536];
    UINTN size = sizeof(current);
    if (rt->GetVariable(L"BootCurrent", &global, NULL, &size, &current) != EFI_SUCCESS || size != 2)
        return L"BootCurrent unavailable";
    size = sizeof(order);
    if (rt->GetVariable(L"BootOrder", &global, NULL, &size, order) != EFI_SUCCESS || !size || size % 2)
        return L"Invalid BootOrder";

    BOOLEAN linux_seen = FALSE, windows_seen = FALSE;
    for (UINTN i = 0; i < size / 2; i++) {
        CHAR16 name[] = L"Boot0000";
        for (UINTN j = 0; j < 4; j++)
            name[7 - j] = L"0123456789ABCDEF"[(order[i] >> (4 * j)) & 15];
        UINTN bytes = sizeof(option);
        if (rt->GetVariable(name, &global, NULL, &bytes, option) != EFI_SUCCESS)
            return L"Unreadable BootOrder entry";
        enum target target = parse_option(option, bytes);
        if (target == INVALID) return L"Unsupported or malformed firmware entry";
        BOOLEAN active = (word(option) & (LOAD_OPTION_ACTIVE | LOAD_OPTION_CATEGORY)) == LOAD_OPTION_ACTIVE;
        if (target == LINUX) {
            if (linux_seen || !active || order[i] != current) return L"Unexpected Linux boot entry";
            linux_seen = TRUE;
        }
        if (target == WINDOWS && active && !windows_seen) {
            if (!linux_seen) return L"Linux must precede Windows in BootOrder";
            *selected = order[i];
            windows_seen = TRUE;
        }
    }
    return windows_seen ? NULL : L"No active Windows boot entry";
}

static EFI_STATUS read_next(EFI_RUNTIME_SERVICES *rt, UINT16 *value) {
    UINTN size = sizeof(*value);
    UINT32 flags;
    EFI_STATUS status = rt->GetVariable(L"BootNext", &global, &flags, &size, value);
    if (status == EFI_SUCCESS && (size != sizeof(*value) || flags != attributes))
        return EFI_COMPROMISED_DATA;
    return status;
}

static CHAR16 *handoff(EFI_RUNTIME_SERVICES *rt, UINT16 target) {
    UINT16 value;
    if (read_next(rt, &value) != EFI_NOT_FOUND) return L"BootNext already set or unreadable";
    EFI_STATUS written = rt->SetVariable(L"BootNext", &global, attributes, sizeof(target), &target);
    if (written == EFI_SUCCESS && read_next(rt, &value) == EFI_SUCCESS && value == target)
        rt->ResetSystem(EfiResetWarm, EFI_SUCCESS, 0, NULL);

    // Verification failed or ResetSystem returned. Never delete someone else's request.
    EFI_STATUS status = read_next(rt, &value);
    if (status == EFI_SUCCESS && written == EFI_SUCCESS && value == target) {
        rt->SetVariable(L"BootNext", &global, 0, 0, NULL);
        status = read_next(rt, &value);
    }
    return status == EFI_NOT_FOUND ? L"Windows handoff failed; BootNext clear"
                                   : L"WARNING: BootNext may still be armed! Check firmware before rebooting";
}

static BOOLEAN prompt(EFI_SYSTEM_TABLE *st, EFI_EVENT deadline, CHAR16 *message, EFI_INPUT_KEY *key) {
    EFI_BOOT_SERVICES *bs = st->BootServices;
    EFI_SIMPLE_TEXT_INPUT_PROTOCOL *in = st->ConIn;
    if (st->ConOut->OutputString(st->ConOut, message) != EFI_SUCCESS) return FALSE;
    EFI_STATUS status;
    // Discard keys buffered while selecting the entry. Even continuous input
    // must yield to the original timer; the timer also wins simultaneous events.
    do {
        if (bs->CheckEvent(deadline) != EFI_NOT_READY) return FALSE;
        status = in->ReadKeyStroke(in, key);
    } while (status == EFI_SUCCESS);
    if (status != EFI_NOT_READY) return FALSE;
    EFI_EVENT events[] = {deadline, in->WaitForKey};
    UINTN index;
    return bs->WaitForEvent(2, events, &index) == EFI_SUCCESS && index == 1 &&
           in->ReadKeyStroke(in, key) == EFI_SUCCESS && bs->CheckEvent(deadline) == EFI_NOT_READY;
}

EFI_STATUS EFIAPI efi_main(EFI_HANDLE image, EFI_SYSTEM_TABLE *st) {
    (void)image;
    EFI_BOOT_SERVICES *bs = st->BootServices;
    EFI_RUNTIME_SERVICES *rt = st->RuntimeServices;
    EFI_EVENT deadline;
    if (!st->ConIn || !st->ConOut || bs->CreateEvent(EVT_TIMER, 0, NULL, NULL, &deadline) != EFI_SUCCESS)
        return EFI_SUCCESS;
    // systemd-boot leaves a watchdog running. Share one 15 s deadline across
    // confirmation and any error acknowledgement, even if this became the default.
    if (bs->SetTimer(deadline, TimerRelative, 15 * 10000000ULL) == EFI_SUCCESS) {
        EFI_INPUT_KEY key;
        UINT16 target, existing;
        CHAR16 *error = is_nemesis(bs) ? select_windows(rt, &target) : L"Not physical Nemesis";
        if (!error && read_next(rt, &existing) != EFI_NOT_FOUND)
            error = L"BootNext already set or unreadable";
        CHAR16 *question = L"\r\nReboot into Windows 11 once? Y confirms, any other key cancels (15s).\r\n";
        if (!error && prompt(st, deadline, question, &key) &&
            (key.UnicodeChar == 'y' || key.UnicodeChar == 'Y'))
            error = handoff(rt, target);
        if (error) {
            st->ConOut->OutputString(st->ConOut, error);
            prompt(st, deadline, L"\r\nPress any key to return to the menu.\r\n", &key);
        }
    }
    bs->CloseEvent(deadline);
    // An EFI error here would send systemd-boot back to firmware, not its paused menu.
    return EFI_SUCCESS;
}

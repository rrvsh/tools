#include <assert.h>
#include <string.h>
#include "windows.c"

// Build packed options independently of the production parser.
static UINTN option(UINT8 *p, const UINT8 *guid, const CHAR16 *path, UINTN bytes) {
    UINT8 header[] = {1, 0, 0, 0, 42 + 4 + bytes + 4, 0, 0, 0, 4, 1, 42, 0};
    memcpy(p, header, sizeof(header));
    memcpy(p + 8 + 24, guid, 16);
    p[48] = p[49] = 2;
    memcpy(p + 50, (UINT8[]){4, 4, 4 + bytes, 0}, 4);
    memcpy(p + 54, path, bytes);
    memcpy(p + 54 + bytes, (UINT8[]){0x7f, 0xff, 4, 0}, 4);
    return 58 + bytes;
}

static UINTN prepend_node(UINT8 *data, UINTN size, const UINT8 *node, UINTN length) {
    memmove(data + 8 + length, data + 8, size - 8);
    memcpy(data + 8, node, length);
    data[4] += length;
    return size + length;
}

static void prefixes(void) {
    UINT8 data[256] = {0};
    const UINT8 uri[] = {3, 24, 14, 0, 'h', 't', 't', 'p', ':', '/', '/', 'a', '/', 0};
    const UINT8 short_usb[] = {3, 5, 4, 0};
    const UINT8 unknown[] = {3, 0xfe, 4, 0};
    const UINT8 usb[] = {3, 5, 6, 0, 1, 0};
    UINTN n = option(data, windows_uuid, windows_path, sizeof(windows_path));
    assert(parse_option(data, prepend_node(data, n, uri, sizeof(uri))) == INVALID);
    n = option(data, windows_uuid, windows_path, sizeof(windows_path));
    assert(parse_option(data, prepend_node(data, n, short_usb, sizeof(short_usb))) == INVALID);
    n = option(data, windows_uuid, windows_path, sizeof(windows_path));
    assert(parse_option(data, prepend_node(data, n, unknown, sizeof(unknown))) == INVALID);
    n = option(data, linux_uuid, linux_path, sizeof(linux_path));
    assert(parse_option(data, prepend_node(data, n, usb, sizeof(usb))) == INVALID);
    // A legitimate removable-media entry elsewhere in BootOrder must not block selection.
    n = option(data, windows_uuid, windows_path, sizeof(windows_path));
    data[32] ^= 1;
    assert(parse_option(data, prepend_node(data, n, usb, sizeof(usb))) == OTHER);
}

static void parser(void) {
    UINT8 data[256] = {0};
    UINTN n = option(data, windows_uuid, windows_path, sizeof(windows_path));
    assert(parse_option(data, n) == WINDOWS);
    for (UINTN i = 0; i < n; i++) assert(parse_option(data, i) == INVALID);
    data[54 + 2] = 'e';
    assert(parse_option(data, n) == WINDOWS);
    data[48] = 1;
    assert(parse_option(data, n) == OTHER);
    data[48] = 2;
    data[49] = 1;
    assert(parse_option(data, n) == OTHER);
    data[49] = 2;
    data[32] ^= 1;
    assert(parse_option(data, n) == OTHER);
    data[32] ^= 1;
    data[n - 3] = 1;
    assert(parse_option(data, n) == INVALID);
    data[n - 3] = 0xff;
    data[n - 6] = 'x';
    assert(parse_option(data, n) == INVALID);
    data[n - 6] = 0;
    data[52] = 0;
    assert(parse_option(data, n) == INVALID);
    memset(data + 6, 1, n - 6);
    assert(parse_option(data, n) == INVALID);
    const CHAR16 suffix[] = L"\\EFI\\Microsoft\\Boot\\bootmgfw.efi.bak";
    n = option(data, windows_uuid, suffix, sizeof(suffix));
    assert(parse_option(data, n) == OTHER);
    n = option(data, windows_uuid, windows_path, sizeof(windows_path));
    memmove(data + 54, data + 50, n - 50);
    memcpy(data + 50, (UINT8[]){0x7f, 1, 4, 0}, 4);
    data[4] += 4;
    assert(parse_option(data, n + 4) == INVALID);
    // Neither a BBS nor USB option inherits a path from optional data.
    UINT8 bbs[] = {1, 0, 0, 0, 13, 0, 0, 0, 5, 1, 9, 0, 0, 0, 0, 0, 0, 0x7f, 0xff, 4, 0};
    memcpy(data, bbs, sizeof(bbs));
    n = option(data + sizeof(bbs), windows_uuid, windows_path, sizeof(windows_path));
    assert(parse_option(data, n + sizeof(bbs)) == OTHER);
    UINT8 usb[] = {1, 0, 0, 0, 10, 0, 0, 0, 3, 5, 6, 0, 1, 0, 0x7f, 0xff, 4, 0};
    assert(parse_option(usb, sizeof(usb)) == OTHER);
}

static UINT16 order[] = {0xA, 1, 2, 3}, current = 0xA;
static EFI_STATUS get_entry(CHAR16 *name, EFI_GUID *guid, UINT32 *flags, UINTN *size, VOID *data) {
    assert(guid == &global && !flags);
    if (name[4] == 'C' && name[5] == 'u') {
        *(UINT16 *)data = current;
    } else if (name[4] == 'O') {
        memcpy(data, order, sizeof(order));
        *size = sizeof(order);
    } else if (name[7] == 'A') {
        *size = option(data, linux_uuid, linux_path, sizeof(linux_path));
    } else if (name[7] >= '1' && name[7] <= '3') {
        *size = option(data, windows_uuid, windows_path, sizeof(windows_path));
        if (name[7] == '1') *(UINT8 *)data = 0;
    } else return EFI_NOT_FOUND;
    return EFI_SUCCESS;
}

static void selection(void) {
    EFI_RUNTIME_SERVICES rt = {.GetVariable = get_entry};
    UINT16 id;
    assert(!select_windows(&rt, &id) && id == 2);
    current = 1;
    assert(select_windows(&rt, &id));
    current = 0xA;
    order[3] = 0xA;
    assert(select_windows(&rt, &id));
    order[3] = 9;
    assert(select_windows(&rt, &id));
    order[0] = 2;
    order[3] = 0xA;
    assert(select_windows(&rt, &id));
}

enum scenario { EXISTING, UNREADABLE, DENIED, SHORT, BAD_FLAGS, CHANGED, VERIFY_ERROR, STUCK, RETURNED };
static enum scenario scenario;
static int reads, writes, deletes, resets;
static BOOLEAN armed;

static EFI_STATUS get_next(CHAR16 *name, EFI_GUID *guid, UINT32 *flags, UINTN *size, VOID *data) {
    assert(!memcmp(name, L"BootNext", sizeof(L"BootNext")) && guid == &global && *size == 2);
    reads++;
    if (scenario == UNREADABLE || (scenario == VERIFY_ERROR && reads == 2)) return EFI_DEVICE_ERROR;
    if (!armed) return EFI_NOT_FOUND;
    *flags = scenario == BAD_FLAGS ? 3 : 7;
    *size = scenario == SHORT ? 1 : 2;
    *(UINT16 *)data = scenario == CHANGED ? 5 : 2;
    return EFI_SUCCESS;
}

static EFI_STATUS set_next(CHAR16 *name, EFI_GUID *guid, UINT32 flags, UINTN size, VOID *data) {
    assert(!memcmp(name, L"BootNext", sizeof(L"BootNext")) && guid == &global);
    if (size) {
        assert(size == 2 && flags == 7 && *(UINT16 *)data == 2);
        writes++;
        if (scenario == DENIED) return EFI_WRITE_PROTECTED;
        armed = TRUE;
    } else {
        assert(!flags && !data && reads >= 3);
        deletes++;
        if (scenario == STUCK) return EFI_WRITE_PROTECTED;
        armed = FALSE;
    }
    return EFI_SUCCESS;
}

static void reset(EFI_RESET_TYPE type, EFI_STATUS status, UINTN size, VOID *data) {
    assert(type == EfiResetWarm && !status && !size && !data && reads == 2 && armed);
    resets++;
}

static void mutation(void) {
    EFI_RUNTIME_SERVICES rt = {.GetVariable = get_next, .SetVariable = set_next, .ResetSystem = reset};
    for (scenario = EXISTING; scenario <= RETURNED; scenario++) {
        reads = writes = deletes = resets = 0;
        armed = scenario == EXISTING;
        CHAR16 *error = handoff(&rt, 2);
        assert(error && writes == (scenario != EXISTING && scenario != UNREADABLE));
        assert(resets == (scenario == STUCK || scenario == RETURNED));
        assert(deletes == (scenario == VERIFY_ERROR || scenario == STUCK || scenario == RETURNED));
        assert(armed == (scenario == EXISTING || scenario == SHORT || scenario == BAD_FLAGS ||
                         scenario == CHANGED || scenario == STUCK));
        if (writes) assert((error[0] == 'W' && error[1] == 'A') == armed);
        if (deletes) assert(reads == 4);
    }
}

static int ticks, buffered;
static EFI_STATUS check(EFI_EVENT deadline) {
    assert(deadline == (EFI_EVENT)1);
    return ++ticks == 10 ? EFI_SUCCESS : EFI_NOT_READY;
}
static EFI_STATUS read_key(EFI_SIMPLE_TEXT_INPUT_PROTOCOL *in, EFI_INPUT_KEY *key) {
    (void)in;
    if (buffered == -2) return EFI_DEVICE_ERROR;
    key->UnicodeChar = buffered > 0 ? 'Y' : 'n';
    return buffered-- == 0 ? EFI_NOT_READY : EFI_SUCCESS;
}
static EFI_STATUS output(EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL *out, CHAR16 *message) {
    (void)out; (void)message;
    return EFI_SUCCESS;
}
static EFI_STATUS wait_key(UINTN count, EFI_EVENT *events, UINTN *index) {
    assert(count == 2 && events[0] == (EFI_EVENT)1);
    *index = 1;
    return EFI_SUCCESS;
}

int main(void) {
    parser();
    prefixes();
    selection();
    mutation();
    EFI_BOOT_SERVICES bs = {.CheckEvent = check, .WaitForEvent = wait_key};
    EFI_SIMPLE_TEXT_INPUT_PROTOCOL in = {.ReadKeyStroke = read_key};
    EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL out = {.OutputString = output};
    EFI_SYSTEM_TABLE st = {.BootServices = &bs, .ConIn = &in, .ConOut = &out};
    EFI_INPUT_KEY key;
    buffered = 2;
    assert(prompt(&st, (EFI_EVENT)1, L"", &key) && key.UnicodeChar == 'n');
    buffered = -2;
    assert(!prompt(&st, (EFI_EVENT)1, L"", &key));
    buffered = 100;
    assert(!prompt(&st, (EFI_EVENT)1, L"", &key) && ticks == 10 && buffered > 0);
    return 0;
}

// Isolated OVMF targets: only a firmware dispatch changes BootCurrent and
// consumes BootNext. Restart after simulated Windows to prove the next default.
#include <Uefi.h>
#include <Guid/GlobalVariable.h>

EFI_STATUS EFIAPI efi_main(EFI_HANDLE image, EFI_SYSTEM_TABLE *st) {
    (void)image;
    EFI_RUNTIME_SERVICES *rt = st->RuntimeServices;
    EFI_GUID global = EFI_GLOBAL_VARIABLE;
    UINT16 id, next;
    UINTN size = sizeof(id);
    if (rt->GetVariable(L"BootCurrent", &global, NULL, &size, &id) == EFI_SUCCESS && size == 2 &&
        rt->GetVariable(L"BootNext", &global, NULL, &size, &next) == EFI_NOT_FOUND) {
        if (id == 0xAB20) {
            // Send the complete raw BootOrder for comparison before the next reset.
            UINT8 order[256];
            CHAR16 hex[2 * sizeof(order) + 1];
            size = sizeof(order);
            if (rt->GetVariable(L"BootOrder", &global, NULL, &size, order) == EFI_SUCCESS) {
                for (UINTN i = 0; i < size; i++) {
                    hex[2 * i] = L"0123456789abcdef"[order[i] >> 4];
                    hex[2 * i + 1] = L"0123456789abcdef"[order[i] & 15];
                }
                hex[2 * size] = 0;
                st->ConOut->OutputString(st->ConOut, L"WINDOWS-ONCE:");
                st->ConOut->OutputString(st->ConOut, hex);
                st->ConOut->OutputString(st->ConOut, L";\r\n");
                rt->ResetSystem(EfiResetWarm, EFI_SUCCESS, 0, NULL);
            }
        }
        if (id == 0xAB10)
            st->ConOut->OutputString(st->ConOut, L"LINUX-DEFAULT\r\n");
    }
    rt->ResetSystem(EfiResetShutdown, EFI_SUCCESS, 0, NULL);
    return EFI_SUCCESS;
}

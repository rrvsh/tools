{
  # Update the existing pilot, not a new VM: identity, storage and EFI belong to UTM.
  config.perSystem =
    {
      pkgs,
      lib,
      system,
      ...
    }:
    lib.optionalAttrs (system == "aarch64-darwin") {
      packages.kikir-utm = pkgs.writeShellApplication {
        name = "kikir-utm";
        text = ''
          exec ${pkgs.python3}/bin/python3 ${../../scripts/kikir-utm.py} ${
            pkgs.writeText "kikir-utm.json" (
              builtins.toJSON {
                System = {
                  CPUCount = 8;
                  MemorySize = 16384;
                };
                Display = {
                  Hardware = "virtio-gpu-gl-pci";
                  DynamicResolution = true;
                  NativeResolution = false;
                };
                Input = {
                  UsbBusSupport = "3.0";
                  UsbSharing = true;
                  MaximumUsbShare = 3;
                };
                Sharing.ClipboardSharing = true;
                Sound = [ { Hardware = "intel-hda"; } ];
              }
            )
          } "$@"
        '';
      };
    };
}

# Urchin and Dolphin34

Tools owns the firmware and the page served at `/keymap`. The starting point was [zmk-urchin at fe16013](https://github.com/rrvsh/zmk-urchin/tree/fe16013618980226b7b9e5be0aebaa16ee937ebd). No separate checkout is needed.

Edit [the shared layout](config/shared.keymap.dtsi), not the two `.keymap` includes. Each layer has 34 bindings. Combos use physical positions; the [layout notes](../docs/zmk/keymap-requirements.md) explain the numbering. Studio overrides on the keyboard can mask compiled changes.

From the Tools root:

```sh
nix develop -c just zmk-render  # local preview: zmk/keymap.html
nix develop -c just zmk-watch   # rerender on save
nix develop -c just zmk-build   # four split images and settings reset in result/
```

`nix build .#zmk-keymap` renders the same page for `site-deploy` without building firmware. The HTML is not tracked. Individual builds are `.#zmk-urchin`, `.#zmk-dolphin34` and `.#zmk-settings-reset`. Both keyboards use nice!nano v2 with Studio on the left half. Only Urchin has displays.

## Flashing on Linux

Read the [flashing guide](../docs/zmk/flashing.md) and the hardware-specific instructions first. Connect only the intended bootloader: USB IDs cannot distinguish these boards or halves. For a keymap-only change, run **one** of these before entering bootloader mode:

```sh
nix develop -c just zmk-flash urchin left
nix develop -c just zmk-flash dolphin34 left
```

The helper never flashes on build or activation. `bash scripts/zmk-flash.test.sh` exercises its guards with simulated devices.

## Dependencies

The root flake locks `zmk-nix`. [West](config/west.yml) separately pins ZMK and the shield modules. To change the West graph, edit the revisions, temporarily set `zephyrDepsHash` in [the package](../nix/packages/zmk.nix) to `pkgs.lib.fakeHash`, and run `nix build .#zmk-urchin.westDeps`. Review the fetched revisions before using the reported hash. Run `nix develop -c just zmk-keysyms` to refresh the tracked catalog from that exact ZMK header, then render the layout and rebuild all five images.

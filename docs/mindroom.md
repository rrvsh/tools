# MindRoom

On x86_64 Linux, try the CLI without installing a service:

```sh
nix run .#mindroom -- version
nix run .#mindroom -- config init --provider openai --print
```

The package builds the MindRoom wheel and both web frontends from the pinned
source. Python dependencies use upstream's uv lock and prefer wheels. Optional
tool extras are not included. Automatic tool installation is disabled.

## Optional NixOS service

No host enables this by default. Import `cfg.modules.nixos.mindroom` in the
host's module list and set the following in its NixOS configuration:

```nix
services.mindroom = {
  enable = true;
  environmentFile = "/run/secrets/mindroom.env";
};
```

Provision the environment file separately with provider and Matrix credentials.
Keep secrets out of Git and the Nix store. After activation, install a completed
Matrix configuration at `/var/lib/mindroom/config.yaml` (directory mode 0700,
file mode 0600, both owned by mindroom:mindroom). Start `mindroom.service`
after provisioning. The unit skips startup if the file is absent and does not
perform interactive setup for you.

The service runs without the dashboard/API and cannot access user homes.
It still has network access. Review Matrix access rules and tool permissions
before connecting it to a room.

## Checks

```sh
nix build --no-link .#checks.x86_64-linux.{mindroom,mindroom-service}
```

These exercise the CLI and inspect the generated systemd unit. They do not
connect to Matrix or a provider. When updating upstream, check the version,
Bun cache hash, Git LFS favicon hash and frontend build patch together.

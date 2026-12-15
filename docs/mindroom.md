# MindRoom

The development profile installs `mindroom` and `mindroom-agent` on Nemesis,
Alpha and Kikir. Only physical Nemesis runs the Matrix service. The Macs can
run local headless turns; they do not share the service's keys or sessions.
Pi stays installed. The ARM Linux guest does not get MindRoom.

## Local CLI

Check `mindroom version` after activation, or `nix run .#mindroom -- version`
from this checkout. With `OPENAI_API_KEY` already set in your shell, try a
standalone turn without Matrix (this makes a billable provider request):

```sh
mindroom headless run --ephemeral --model openai:gpt-6.3-astra 'What is a checksum?'
```

## One-time Nemesis setup after activation

The system creates `/var/lib/mindroom` (0700) and seeds a writable `config.yaml`
only if missing. The starter agent has one invite-only room, owner-only access,
no configured tools and no shell access. The dashboard/API is off. The service
skips startup until you finish setup and create `ready`.

1. Pair the service account with hosted MindRoom Chat. From a directory the
   service account can read, run:

   ```sh
   cd /tmp
   sudo -H -u mindroom /run/current-system/sw/bin/mindroom connect --path /var/lib/mindroom/config.yaml
   ```

   Approve the link in MindRoom Chat and confirm the account in the terminal.
   Pairing writes Matrix credentials to `/var/lib/mindroom/.env` and replaces
   the owner placeholders in `config.yaml`. Check the owner before starting.
2. As the `mindroom` user, add `OPENAI_API_KEY` to that `.env` without replacing
   the pairing entries. Keep the file mode 0600. Alternatively, set
   `services.mindroom.environmentFile` to a runtime secret file for the provider.
   If using another provider, update the model in the writable config too.
   Never put keys in Git or the Nix store.
3. Validate and start the service:

   ```sh
   sudo -H -u mindroom /run/current-system/sw/bin/mindroom config validate --path /var/lib/mindroom/config.yaml
   sudo -u mindroom touch /var/lib/mindroom/ready
   sudo systemctl start mindroom
   systemctl status mindroom
   ```

Send a message in the personal room to verify delivery. To pause across
reboots, remove `ready` and stop `mindroom.service`. Keep the state directory
private. Future activations do not overwrite the paired config.

## Packaging and checks

The wheel and both web frontends build from pinned source. Python dependencies
use upstream's uv lock and prefer wheels. Optional tool extras are not included;
automatic tool installation is disabled. Bubblewrap is Linux-only.

```sh
# Run the matching check on each platform.
nix build --no-link .#checks.aarch64-darwin.mindroom
nix build --no-link .#checks.x86_64-linux.{mindroom,mindroom-service}
```

These exercise the CLI, validate the starter config with a test owner and
inspect the generated Linux unit. They do not contact Matrix or a model provider.
When updating upstream, check the version, Bun cache hash, Git LFS favicon hash
and frontend build patch together.

# MindRoom

The development profile installs MindRoom and Codex on Nemesis, Alpha,
Kikir and Kikir's ARM Linux guest. Only physical Nemesis runs the Matrix
service. Local CLI sessions do not share the service's login or memory.
Pi stays installed.

## Local CLI

MindRoom's `codex` provider uses your ChatGPT subscription, not an OpenAI API
key. Sign in as your own user if you have not already done so. MindRoom
reads the Codex CLI's file-based login in `$CODEX_HOME` (default `~/.codex`).
The last command uses your plan quota but does not need Matrix:

```sh
codex login
mindroom headless run --ephemeral --model codex:gpt-6.3-astra 'What is a checksum?'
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
2. Sign in separately as the service account. The browser approval grants
   this agent access to your Codex plan. Do not copy your personal tokens.

   ```sh
   sudo -H -u mindroom /run/current-system/sw/bin/codex login --device-auth
   ```

   If required, enable device-code sign-in in your ChatGPT security settings.
   The service reads its own login from `/var/lib/mindroom/.codex`. Keep both
   that directory and the Matrix `.env` private. If you already have a paired
   config using `provider: openai`, switch it to `codex` and set
   `context_window: 258000` explicitly; upgrades preserve your config.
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
nix build --no-link .#checks.$(nix eval --impure --raw --expr builtins.currentSystem).mindroom
```

This checks the Codex device login option and validates the starter config
with a test owner. It does not sign in or contact Matrix or a model provider.
When updating MindRoom, check the version, Bun cache hash, Git LFS favicon hash
and frontend build patch together.

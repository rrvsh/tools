# common tools

# Local macOS inventory. No installs, cleanup or activation.
audit:
  /Library/Developer/CommandLineTools/usr/bin/python3 scripts/audit-darwin.py

# Sample macOS Secure Input. Exit 0 for stable state, 1 if changed or unavailable.
secure-input:
  /Library/Developer/CommandLineTools/usr/bin/python3 -B scripts/secure-input.py

test-secure-input:
  /Library/Developer/CommandLineTools/usr/bin/python3 -B scripts/secure-input.test.py

watch-site:
  bacon run -- --manifest-path rs/Cargo.toml --package site

watch-clippy:
  bacon clippy -- --manifest-path rs/Cargo.toml --all

rb:
  just format-nix
  just lint-nix
  just check-nix
  just _rb-{{os()}}

# Switch only the approved local host, branch and full Git revision.
[positional-arguments]
rb-exact host branch revision:
  bash scripts/rb-exact.sh "$1" "$2" "$3"

deploy-rrv-sh:
  nix build --accept-flake-config .#nixosConfigurations.hermes.config.system.build.toplevel
  nix copy --no-check-sigs --to ssh-ng://root@rrv.sh ./result
  ssh root@rrv.sh "$(readlink -f result)/bin/switch-to-configuration switch"

register-aenyrathia-deploy-key:
  #!/usr/bin/env bash
  set -euo pipefail
  repo="rrvsh/aenyrathia"
  title="orichalcum-aenyrathia"
  public_key="$(ssh root@aenyrathia.wiki 'cat /var/lib/aenyrathia/.ssh/id_ed25519.pub')"
  public_fingerprint="$(ssh-keygen -lf - <<< "$public_key" | awk '{print $2}')"
  existing_keys="$(gh api "repos/$repo/keys" --paginate --jq ".[] | select(.title == \"$title\") | [.id, .key] | @tsv")"
  if [ -n "$existing_keys" ]; then
    while IFS=$'\t' read -r id existing_key; do
      existing_fingerprint="$(ssh-keygen -lf - <<< "$existing_key" | awk '{print $2}')"
      if [ "$existing_fingerprint" = "$public_fingerprint" ]; then
        echo "Deploy key '$title' already registered for $repo as id $id."
        exit 0
      fi
    done <<< "$existing_keys"
    echo "Deploy key title '$title' already exists for $repo, but with a different key." >&2
    echo "Delete or rename the existing key before rerunning this recipe." >&2
    exit 1
  fi
  gh api --method POST "repos/$repo/keys" -f title="$title" -f key="$public_key" -F read_only=false >/dev/null
  echo "Registered read/write deploy key '$title' for $repo."

_rb-macos:
  nh darwin switch --accept-flake-config .

_rb-linux:
  nh os switch --accept-flake-config .
  just clear-systemd-boot-entry-overrides

clear-systemd-boot-entry-overrides:
  sudo bash -lc 'for v in /sys/firmware/efi/efivars/LoaderEntryDefault-* /sys/firmware/efi/efivars/LoaderEntryPreferred-*; do [ -e "$v" ] || continue; chattr -i "$v" 2>/dev/null || true; rm -f "$v" || true; done'

# Compare the local active system with an exact host output, without switching.
[positional-arguments]
verify-system host revision:
  @bash scripts/verify-system.sh "$1" "$2"

test-verify-system:
  bash scripts/verify-system.test.sh

# Inspect bounded local Linux journal windows without elevating privileges.
previous-boot:
  @python3 -B scripts/previous-boot.py

test-previous-boot:
  python3 -B scripts/previous-boot.test.py

# checks

nice: format lint

format: format-gha format-lua format-nix format-qml format-rs

format-gha:
  zizmor . --fix=all

format-lua:
  stylua .

format-nix:
  treefmt

format-qml:
  qmlformat -i $(git ls-files '*.qml')

format-rs:
  cargo fmt --manifest-path rs/Cargo.toml --all

lint: lint-lua lint-nix lint-qml lint-rs

lint-lua:
  luacheck $(git ls-files '*.lua')

lint-nix:
  # catches stuff that would fail in ci but not caught by statix fix
  statix check
  statix fix
  deadnix --edit

lint-qml:
  just _lint-qml-{{os()}}

_lint-qml-macos:
  @echo "Skipping QML lint because Quickshell is Linux-only."

_lint-qml-linux:
  #!/usr/bin/env bash
  set -euo pipefail
  IFS=: read -ra import_paths <<< "$QML_IMPORT_PATH"
  import_args=()
  for path in "${import_paths[@]}"; do
    import_args+=(-I "$path")
  done
  qmllint "${import_args[@]}" $(git ls-files '*.qml')

lint-rs:
  cargo clippy --manifest-path rs/Cargo.toml --fix --allow-dirty --all

zmk-build:
  nix build .#zmk-firmware

zmk-render:
  python3 py/zmk_render_keymap.py

zmk-watch:
  python3 py/zmk_render_keymap.py --watch

zmk-keysyms:
  python3 py/zmk_update_keysyms_catalog.py --keys-h "$(nix build --no-link --print-out-paths .#zmk-urchin.westDeps)/zmk/app/include/dt-bindings/zmk/keys.h"

[linux]
zmk-flash keyboard half:
  scripts/zmk-flash.sh {{quote(keyboard)}} {{quote(half)}}

test: test-fish test-nix test-rb-exact test-rs test-ts test-patina

test-wetware-peer:
  cargo test --locked --manifest-path rs/Cargo.toml -p wetware-peer
  cargo build --locked --manifest-path rs/Cargo.toml -p wetware-peer
  WETWARE_TEST_BINARY="$PWD/rs/target/debug/wetware-peer" python3 apps/wetware/tests/peer.py -v

test-wetware:
  for file in rs/wetware/assets/*.js; do node --check "$file"; done
  node --experimental-strip-types --test rs/wetware/client.test.mjs
  cargo test --locked --manifest-path rs/Cargo.toml -p wetware

test-patina:
  python3 -B -m unittest discover -s py -p patina_thread_test.py
  node --experimental-strip-types --test pi/extensions/zmx-{move,status}.test.ts
  cargo test --locked --manifest-path rs/Cargo.toml -p zmx-picker

test-rb-exact:
  bash scripts/rb-exact.test.sh

test-fish:
  fish fish/zmx.test.fish

test-nix:
  if [ "${ALL_SYSTEMS:-0}" = "1" ]; then nix flake check --accept-flake-config --all-systems; else nix flake check --accept-flake-config; fi

test-rs:
  cargo test --manifest-path rs/Cargo.toml --all

test-ts:
  node --experimental-strip-types --test pi/extensions/*.test.ts

# Opt in: exercises the installed Pi CLI, which isn't a CI dependency.
test-pi-reload:
  node --experimental-strip-types --test pi/reload-smoke/reload.test.ts

check: check-gha check-lua check-nix check-qml check-rs test

check-gha:
  zizmor .

check-lua:
  stylua --check .

check-nix:
  treefmt --ci
  statix check
  deadnix

check-qml:
  #!/usr/bin/env bash
  set -euo pipefail
  temporary="$(mktemp)"
  trap 'rm -f "$temporary"' EXIT
  for file in $(git ls-files '*.qml'); do
    qmlformat "$file" > "$temporary"
    if ! cmp -s "$file" "$temporary"; then
      diff -u "$file" "$temporary" || true
      exit 1
    fi
  done
  just lint-qml

check-rs:
  cargo clippy --manifest-path rs/Cargo.toml --all
  cargo fmt --manifest-path rs/Cargo.toml --check --all

# uncommon tools

syncthing-conflicts:
  @cargo run --quiet --locked --offline --manifest-path rs/Cargo.toml -p syncthing-conflicts

generate-age-keys:
  just _generate-age-keys-{{os()}}

_generate-age-keys-linux:
  mkdir -p "$HOME/.config/sops/age"
  ssh-to-age -private-key -i "$HOME/.ssh/id_ed25519" \
    > "$HOME/.config/sops/age/keys.txt"
  printf "age pubkey: %s\n" \
      $(age-keygen -y "$HOME/.config/sops/age/keys.txt")

_generate-age-keys-macos:
  mkdir -p "$HOME/Library/Application Support/sops/age"
  ssh-to-age -private-key -i "$HOME/.ssh/id_ed25519" \
    > "$HOME/Library/Application Support/sops/age/keys.txt"
  printf "age pubkey: %s\n" \
      $(age-keygen -y "$HOME/Library/Application Support/sops/age/keys.txt")

# Run on Kikir. The legacy SSH alias works until the Mac switches.
[positional-arguments]
enroll-clio alias="clio":
  node scripts/enroll-clio.mjs "$1"

generate-ssh-pubkey:
  ssh-keygen -f $HOME/.ssh/id_ed25519 -y > $HOME/.ssh/id_ed25519.pub

clear-macos-dns-cache:
  sudo dscacheutil -flushcache
  sudo killall -HUP mDNSResponder

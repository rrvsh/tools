# Verify the active system after a switch

On the target host, from a trusted Tools checkout, supply the expected short hostname and **full approved commit SHA** (not a value inferred from the running system):

```bash
bash scripts/verify-system.sh "$approved_host" "$approved_sha"
```

`just verify-system` takes the same arguments. This evaluates the pinned local Git commit, not the working tree, without building, switching or updating the lock file. It compares the exact host output path to `/run/current-system`. On Darwin it also checks `darwin-version --configuration-revision`, not the nix-darwin release or revision.

- `0 match`: same system output. NixOS can produce identical outputs from different commits; this does not prove source history, a successful activation or service health.
- `1 mismatch`: wrong host, different output or conflicting Darwin configuration revision.
- `2 unknown`: invalid arguments, failed evaluation, unavailable or dirty metadata, or the active path changed during verification. Don't treat this as success.

Run `just test-verify-system` for isolated Linux and Darwin fixtures.

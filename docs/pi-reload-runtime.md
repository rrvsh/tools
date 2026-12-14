# Agent-requested Pi reload

Call `reload_runtime` with `{}` as the only tool in a turn. **Wait for every child completion receipt first**, including failed or stopped children. Do not start concurrent work. A zero active count is a snapshot, not an atomic lock or proof that completion notices arrived. A child can finish before its notice reaches the parent, or start after the check.

The tool requests a reload; its result does not confirm one. Once Pi settles, an internal command checks the current session’s `pi-subagents` status. Busy, aborted or pending work, an active child, or missing or invalid status cancels the request rather than retrying. Only the replacement runtime in the same session can start one continuation of the authorized task. Ordinary `/reload` does not request a continuation.

## Cutover from the local bootstrap

Home Manager lists the Tools extension and excludes `~/.pi/agent/extensions/night-reload.ts` from auto-discovery with `-extensions/night-reload.ts`. This leaves the local file untouched. Do not explicitly load it with `-e` or copy it under another discovered name: both implementations register `reload_runtime`.

After an approved activation, start a fresh Pi session or use the built-in `/reload` while idle, after all receipts have arrived. Do not use the old bootstrap to perform the cutover. The managed command is `/reload-runtime`; it does nothing without a settled tool request.

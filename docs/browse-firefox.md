# Browse on Kikir

`browse`, local Browse MCP and `kikir-browse` over SSH use the same private relay
(loopback port 20018) and persistent agent profile (`~/.local/share/browse-agents/firefox`).
The first tool call starts headless Firefox. MCP discovery alone does not. The profile
is shared by agent tabs, not by browser processes. It does not inherit personal logins.

- `browse tabs list` starts or checks the session. `browse status --json` reports the
  relay version and connected driver. Expect only Firefox (`webdriver-bidi`).
- `browse disconnect` quits the dedicated headless browser only when no agent tabs
  or calls remain. The next tool call starts it again. Never clear an active lock,
  kill a browser by name or connect to a port from an old profile file.
- Only on request, `browse chrome status --json` checks the separate legacy relay.
  Use `browse chrome tabs new --browser <paired-chrome-id>` only if already paired
  and connected. Never launch or relaunch a personal browser as a fallback.

## Handoff

Only on explicit request, run `browse human <numeric-tab-id>` on Kikir (over SSH,
use `/etc/profiles/per-user/rafiq/bin/browse`). Use your own tab. Finish captures
and close your other tabs first; coordinate with other agents if busy. The command
refuses to interrupt calls, recordings or other tabs. Do not use the in-page handoff.

This quits headless Firefox, waits for exit and starts the same dedicated profile
visibly **without remote debugging**. It opens blank for manual navigation. You can
append an approved public origin matching the tab, e.g. `https://example.com`.
Never pass credentials, a path, a query or a fragment. Invalid or private origins
fall back to blank. No actions are replayed.

Ask the user to quit **only the newly opened Firefox instance** when finished.
Until then managed automation is paused. Open a new Browse tab after Quit and
verify login before continuing. Persistent login cookies can survive, but tab IDs,
unsaved state, temporary logins and challenges may not. For an OTP or other live
challenge, request handoff before starting the flow. Otherwise it may need restarting.

## Validation

On Kikir, run `python3 scripts/browse-firefox.test.py /path/to/raw/patched/browse`
with the compiled Rust binary, not the wrapper. It uses a private test relay, a
throwaway profile, a local synthetic login and a non-GUI stand-in for headed mode.
With the user present after activation, separately verify visible handoff, that no
personal window is reused, pause from a second client, Quit, then login in a fresh
headless tab. Restart old agent/MCP clients to pick up the new package path.

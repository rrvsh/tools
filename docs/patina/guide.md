# Patina reference

[Install and run](../patina.md) · [Settings](#settings) · [Network](#network) · [Files](#local-markdown-files) · [Moving sessions](#live-threads)

Run `zmx-picker` from a terminal outside ZMX. The web interface and the
terminal use the same discovery service, but the terminal also lists shells.

## Interface

The picker exposes the actions needed during normal session switching:

- Open a local or remote session.
- Create a named session on the selected host.
- Rename a session.
- Close a session after confirmation.
- Filter by host, title, session name, or Pi state.
- Return to the session that opened the picker.
- Refresh without interrupting keyboard input.

It shows:

- Reachable and unreachable hosts.
- Session titles and attached-client counts.
- Fresh Pi `waiting` and `working` states.
- An asynchronous scrollback preview.

## Keys

| Key | Action |
| --- | --- |
| `Enter` | Open the selected session |
| `n` | Name a session on the selected host |
| `Ctrl-P` | In the new-session dialog, create the named session and start Pi |
| `r` | Rename the selected session |
| `m` | Move a thread to another host |
| `x` | Stop a live session after confirmation |
| `/` | Filter sessions |
| `R` | Refresh immediately |
| `Esc` | Return to the opening session |
| `q` or `Ctrl-C` | Close the picker without attaching |

Arrow keys and `j`/`k` move between sessions. `Ctrl-U` clears text in create and
rename dialogs. `Enter` in the new-session dialog still opens an existing
session or creates a shell. `Ctrl-P` requires an unused name, as does web
creation. Both trim surrounding spaces, accept printable names up to 64 UTF-8
bytes (less for long socket directories), and reject `/`, a leading dash,
`.` and `..`. Hidden sessions and pending moves also block creation.

## Design

The Rust application owns terminal input and UI state in one event loop. Host and
preview workers only return typed messages. Stable `(host, session)` keys preserve
selection across refreshes and discard stale preview results.

ZMX access is behind the backend module and currently uses the public CLI. Local
commands use direct arguments. Remote commands use SSH with quoted arguments and
connection sharing.

For shell integration, `zmx-picker --result-file PATH` returns the chosen
host and session name on separate lines, plus a third line (`pi`) when
starting Pi. Supply a private temporary file. The caller owns attachment.

`Ctrl-P` and the web picker share the Rust session plan (host, name, conflict
checks and `fish -ilC pi` startup) and the destination `zmx-thread` preflight.
Update the destination helper before using `Ctrl-P`, and both daemons for web
creation. Incompatible peers fail closed; normal terminal open still works.
ZMX has no atomic create-only CLI. Avoid creating the same name concurrently:
a separate client can still win the race after the terminal check and before
Fish attaches. The web bootstrap never sends terminal input and only marks
ownership in a command executed on creation, not on an existing session.

## Configuration

The local host is always included. `ZMX_PICKER_HOSTS` adds comma-separated
SSH hostnames. Use trusted short names without usernames, ports or options.
Set the same list in the daemon and terminal environments. Verify that
noninteractive SSH can find `zmx-pickerd peer` and `zmx-thread` on each peer.
The host name must match `hostname -s` and its MagicDNS label for remote files.

On Linux, the packaged `zmx-pickerd` gives each session it starts through
the thread helper a separate systemd user scope. If the scope cannot start,
creation fails rather than leaving the session tied to the picker service.
Ordinary terminal launches do not need the user manager.

Before upgrading, check `systemctl --user status zmx-pickerd.service` for
existing ZMX processes. The first restart can still kill sessions created
under the old service. Finish or save that work first. Detaching alone
does not move a session out of the service.

## Settings

**Settings** changes the interface host shown in the dialog. It does not change
the host running the selected Pi session. Two browsers connected to one
server share settings even when viewing different conversations. Both
the HTTP and HTTPS interfaces use the same file. No browser storage or sync
service is needed.

From lowest to highest priority:

1. Built-in values and accepted ranges in [settings.json](../../apps/patina-web/settings.json).
2. A defaults JSON file passed in `ZMX_WEB_DEFAULTS`. The [Home Manager module](../../nix/modules/patina.nix)
   generates this from `webDefaults`.
3. `~/.config/patina/settings.json` on the interface host. This is a plain
   JSON object of overrides, not a copy of the registry or the export envelope.

```json
{
  "afterSend": "center",
  "busyEnter": "follow-up",
  "wrapCode": true
}
```

An explicit value stays pinned even if it matches today's default. Reset
removes the key. To promote a setting, put it in `webDefaults`, rebuild, then
reset that key on the host. To copy settings between hosts use the editor's
versioned export and review the replacement before importing.

Any client allowed to direct Pi can change interface preferences for all
viewers on that host. External editors can change the file with no browser
open. Use a private directory, write a regular file with mode 0600 and rename
it into place. Do not edit concurrently with a browser save: stale browser
revisions are rejected, but a separate writer can still race the final rename.
An invalid file blocks saves until repaired. The service keeps its last valid
values; on startup it falls back to valid defaults.

Display settings apply live. Prompt positioning applies to the next idle
send at the bottom, not to a queued message. Enter shortcuts are fixed for
the lifetime of each draft. Shift+Enter always adds a line; when Enter adds
a line, Ctrl+Enter sends. Opening focus and history size apply on the next
open. Tool expansion affects new groups. Completion notices change the title
of a background tab for the selected chat, not the OS notification center.

## Network

By default, `patina` (or `patina --tailnet`) listens on the node’s Tailscale
IPv4 address, not the LAN. Restrict access to trusted devices before
starting it. The HTTPS routes below are optional and must be unused.

For an isolated test, `patina --local` binds only to `127.0.0.1:8454`.
Both modes own the same daemon socket. Do not start a second instance.

Open `https://<node>.<tailnet>.ts.net:8445/` to install the app from the
browser. The title and launcher name are the local hostname. Direct
`http://<hostname>:8444` still works but cannot install the service worker.
Offline launch offers retry, not a cached transcript or offline submissions.

Select a reachable host (+) and enter a name to start Pi in a persistent
ZMX session in that host’s home directory. The bootstrap uses a private PTY
and disables Fish terminal queries it cannot answer. Exiting Pi leaves Fish.

`POST /sessions/{host}` accepts only `key` (32 lowercase hex digits) and
`name` in a JSON object. The key identifies a request, never the session name.
The destination records the key under the private move directory. A retry
with the same key and name can recover the same live Pi, not launch a second
one. Success returns `{"id":"<verified chat route>"}`; 400 means invalid
input and 409 means a conflict. For any other error, check the picker before
retrying. Older peers never fall back to creating a random name.

Pick a running session, type a message and press Enter (↑) to send or steer.
Alt+Enter (↳) queues a follow-up after the current task. Shift+Enter inserts
a newline.
In the web picker ● means working or compacting, ◆ means only background
jobs or subagents are running, and ! means idle or waiting.
Escape focuses the scrollable conversation, then returns to the session
list. Use the arrow keys and Enter to change sessions. Current activity
appears above the composer; completed tools stay in the transcript.
Use a new Pi session or reload the extension after installation.
Set `PI_WEB_DISABLE=1` before starting Pi to exclude that process.

**Anyone who can reach this port can read and direct the listed Pi agents,
including remote ones, and start new sessions.** Restrict 8444–8446 in
tailnet policy accordingly. On each participating host, check existing
`tailscale serve status` routes and configure only unused HTTPS ports:

```sh
sudo tailscale serve --bg --https=8445 "unix:$HOME/.local/state/zmx-threads/web-v2.sock"
sudo tailscale serve --bg --https=8446 "unix:$HOME/.local/state/zmx-threads/sites-v2.sock"
```

These are private Serve routes, never Funnel. The daemon accepts HTTPS proxy
traffic only on separate Unix sockets inside its owner-only state directory.
Use the same DNS suffix across hosts; peer attachments require the corresponding
routes on the session host. For direct HTTP:
The app binds the node's Tailscale IPv4 address, not a wildcard. There is no
second login or Serve route. Host and origin checks protect browser requests,
not against authorised tailnet clients. On macOS allow the daemon's incoming
connections if prompted. If a firewall is active, restrict 8444 to the Tailscale interface.

```text
Ratatui --> private socket --> zmx-pickerd <-- HTTP + SSE <-- browser
                                  |
                            local registry
                          /                 \\
                  zmx-thread list     Pi session sockets
                                  |
                         SSH to peer daemons
```

The daemon shares discovery. Terminal actions and previews remain direct;
the TUI falls back to CLI discovery without a daemon. Peers run
`zmx-pickerd peer` over multiplexed SSH and only report their local rows.
The web sidebar keeps every configured host visible. **Connecting** means
no snapshot yet; **discovery unavailable** means discovery failed, not
necessarily that the machine is offline. **No chats** means the snapshot
has no chat rows. Only sessions with chat routes are selectable. A link to `/#chat/<runtime UUID>`
selects a running agent. It expires when the bridge changes, not on browser refresh.

Only visible ZMX sessions with a fresh Pi heartbeat and matching bridge
qualify. The extension assigns a new route on reload, resume or fork. It
reads the active branch, not model context or terminal output. The daemon
shares a subscription between viewers of the same history window; snapshots
replace missing updates after reconnect. Streaming replies render GFM blocks and open fences as they arrive;
the last incomplete paragraph remains plain text until settled. A final
render reconciles formatting. Latest or End explicitly follows a running
turn. Scrolling up, selecting text or opening a tool stops following.
The reader keeps per-session positions in this page, not persistent storage.
The SSE client retries interrupted connections with capped backoff and
checks a 12-second heartbeat. Recovery never resends input. Consecutive tools and visible session events
collapse between conversational messages. Tool names and plain output can
still contain secrets; arguments and private reasoning are not forwarded.
Counts and elapsed times cover the loaded activity, not the whole session.
Reload older Pi sessions to pick up the new bridge metadata. Older history
is bounded; nothing is stored by the
web server. Interactive dialogs and management actions remain in the TUI.

Web messages are deduplicated for the last 128 requests per runtime.
The Pi bridge holds messages during compaction and hands them to Pi when
it can resume. Pending web messages are shown above the editor. They live
in memory, not across runtime reloads or process exits.
Acceptance is not a model response. Check the conversation before retrying
an uncertain send. Drafts live in the open page only.

### Diagnose one host

This diagnostic expects Tailscale; local-only mode will not pass its network probes.

Run `zmx-picker doctor laptop` (or another configured short hostname, including
this machine's `hostname -s`). This noninteractive check shares a six-second
deadline across all probes. It requests no fleet discovery or explicit repairs.
As part of its normal housekeeping, `zmx list` may remove stale sockets on
the target after a refused connection.

- Uptime and `ZMX_SESSION_PREFIX= zmx list` run directly or over strict,
  noninteractive SSH. The direct list counts visible sessions and fresh Pi
  candidates at listing time; missing metadata makes the candidate count unknown
  or a lower bound. A failed session lookup makes the whole list incomplete.
- **Target registry** counts observed chat routes in that host's local snapshot,
  via its Unix socket or `zmx-pickerd peer` over SSH. This is not the caller's
  fleet cache. Zero chats does not establish that a bridge failed.
- **Passive HTTP** fetches only `/style.css` on port 8444, pinned to the unique
  matching Tailscale DNS label's IPv4 address. It does not test chat health.

Exit `0` means all probes returned usable results (including empty lists),
`1` means a probe failed, timed out or returned unusable data, and `2` means
invalid usage or an unconfigured target. If SSH is confirmed but a command
fails, check its availability on the remote noninteractive PATH.

### Local Markdown files

In streaming and completed Pi replies, `[label](/absolute/path)` downloads a file and
`![label](/absolute/path)` shows a preview and a download link. Use
`%20` for spaces. Images open at full size, audio and video use native
controls. HTML previews require the separate sandboxed HTTPS site on port 8446.
Loopback serves downloads instead. Other non-media types (including SVG) stay download-only.

Older session hosts may leave links inactive until the reply finishes.

Use a dedicated subdirectory of `~/Agents/artifacts` for each static site.
Linking HTML there grants access to supported static files in its directory
and children, including JS and JSON. Do not mix private data with the site.
Elsewhere in the allowlist, only the single HTML file is exposed. Use relative
URLs, not absolute root paths. Hidden paths, symlinks, hard links, directory
listing, service workers and external requests are not supported. A refresh
reads updated files; removing the entry file invalidates access while absent.
External HTTPS images load only on request. User text, code and tool output
never request files.

The session host signs eligible links under its own `~/Agents/artifacts`,
`~/Downloads`, `~/Music`, `~/Pictures` and `~/Videos`. Only regular,
non-hidden files without symlink or hard-link aliases are eligible. Keep
secrets outside these roots: an assistant can repeat untrusted Markdown.
There is no upload or file index. The browser needs direct access to the
session host. Older hosts cannot supply previews.

A signed URL is a bearer link. It authorizes the path and file identity,
including later in-place edits. It survives restarts; moving the file or
replacing it can break the link. The private 32-byte key lives in
`~/.local/state/zmx-threads/files.key`. Replacing it and restarting the
daemon invalidates existing URLs. Opening the conversation issues new
links for whatever files currently match its Markdown.

## Live threads

The picker lists only running sessions. Closing a terminal detaches its client.
Exiting the top-level shell, a crash or a reboot leaves no saved picker row.
Exiting Pi returns to Fish. Pi's own conversation history is independent.
Unreachable hosts have no cached sessions. **R** refreshes.

For shell moves only, add the following to your interactive Fish configuration:

```fish
if set -q ZMX_SESSION; and command -sq zmx-thread
    function __patina_busy --on-event fish_preexec
        env ZMX_SESSION_PREFIX= zmx set "$ZMX_SESSION" thread_shell=busy 2>/dev/null
    end
    function __patina_track --on-event fish_prompt
        if not jobs -q
            zmx-thread track 2>/dev/null
        end
    end
end
```

**m** moves even attached threads. Install the picker, Fish hooks and Pi extension
on both hosts and restart old shells and Pi processes. The move handshake rejects
older helpers before interrupting work. The source must be able to
SSH to the destination. Choose a trusted host: it receives the full Pi conversation,
including tool results. Home-relative paths follow the new home; other directories
must exist at the same path. Shells restore only title and directory. Files,
environment, command history, jobs, drafts and scrollback stay behind.

Idle moves make no model request. For active turns, jobs, subagents or compaction,
confirm interruption or press Escape. An open prompt alone doesn't block moving.
Before interruption the source checks the helper, name and directory. A private
socket captures tool and task references, requests cancellation of background
jobs and session-owned async runs, and aborts the turn. Failure can leave Pi
**open but interrupted**. External effects aren't undone.

Pi needs a JSONL in its standard sessions directory. A changed process or heartbeat
older than 30 seconds blocks transfer. The helper runs `pi --fork` on a native PTY
from a private snapshot and verifies the new file, original entries and waiting
state before disconnecting all source clients. Only after source exit does it
request interrupted compaction again and send a follow-up to check outcomes
and resume safe work. This can cost model credits. Jobs aren't blindly replayed
or guaranteed to restart. Check unconfirmed continuations before retrying.

## Unconfirmed moves

The helper uses a private per-user directory under `/tmp` for live move metadata
and locks. Temporary files may outlive a session, but only a matching live
session can use them. Old saved files and Syncthing mirrors are left untouched.
Picker actions serialize, but ZMX
can't atomically check and stop a session. Don't attach or move concurrently.

**Pending** means a destination may have started without acknowledging. Let the
operation finish, inspect `zmx-thread list` and history on both hosts, then reconcile
any extra copy. Only when the destination neither runs nor retains a copy, clear
the source marker with `zmx-thread keep-source SESSION DESTINATION --destination-checked`.
This stops neither process. If the owner is lost, recover the synced transcript
manually; failed SSH probes don't prove the original stopped.

# zmx-picker

`zmx-picker` is the interactive session browser used by the Tools Fish configuration.
It replaces the fzf picker while keeping the existing ZMX attach lifecycle.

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
| `n` | Create a session on the selected host |
| `r` | Rename the selected session |
| `m` | Move a thread to another host |
| `x` | Stop a live session after confirmation |
| `/` | Filter sessions |
| `R` | Refresh immediately |
| `Esc` | Return to the opening session |
| `q` or `Ctrl-C` | Close the picker without attaching |

Arrow keys and `j`/`k` move between sessions. `Ctrl-U` clears text in create and
rename dialogs.

## Design

The Rust application owns terminal input and UI state in one event loop. Host and
preview workers only return typed messages. Stable `(host, session)` keys preserve
selection across refreshes and discard stale preview results.

ZMX access is behind the backend module and currently uses the public CLI. Local
commands use direct arguments. Remote commands use SSH with quoted arguments and
connection sharing.

The Fish integration starts the picker in chooser mode, then keeps ownership of
attach, detach, startup-session cleanup, remote exit handling, and `zmx-murder`.
The chooser writes its result to a private temporary file so the TUI can continue
to use the terminal directly.

## Configuration

`ZMX_PICKER_HOSTS` is a comma-separated host list. It defaults to
`alpha,kikir,nemesis` and always includes the local host.

Set `ZMX_PICKER=fzf` to use the previous picker for rollback.

On Linux, the packaged `zmx-pickerd` gives each session it starts through
the thread helper a separate systemd user scope. If the scope cannot start,
creation fails rather than leaving the session tied to the picker service.
Ordinary terminal launches do not need the user manager.

Before upgrading, check `systemctl --user status zmx-pickerd.service` for
existing ZMX processes. The first restart can still kill sessions created
under the old service. Finish or save that work first. Detaching alone
does not move a session out of the service.

## Pi web picker

Open `http://<hostname>:8444` on the tailnet. Pick a running Pi session,
type a message and press Enter (↑) to send or steer. Alt+Enter (↳) queues
a follow-up after the current task. Shift+Enter inserts a newline.
In the web picker ● means working or compacting, ◆ means only background
jobs or subagents are running, and ! means idle or waiting.
Escape focuses the scrollable conversation, then returns to the session
list. Use the arrow keys and Enter to change sessions. Current activity
appears above the composer; completed tools stay in the transcript.
Use a new Pi session or reload the extension after installation.
Set `PI_WEB_DISABLE=1` before starting Pi to exclude that process.

**Anyone who can reach this port can read and direct the listed Pi agents,
including remote ones.** Restrict port 8444 in tailnet policy accordingly.
The app binds the node's Tailscale IPv4 address, not a wildcard. There is no
second login or Serve route. Host and origin checks protect browser requests,
not against authorised tailnet clients. On macOS allow the daemon's incoming
connections if prompted. NixOS opens 8444 on tailscale0 only.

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
has no chat rows. Only sessions with chat routes are selectable.

Only visible ZMX sessions with a fresh Pi heartbeat and matching bridge
qualify. The extension assigns a new route on reload, resume or fork. It
reads the active branch, not model context or terminal output. The daemon
shares a subscription between viewers of the same history window; snapshots
replace missing updates after reconnect. Only completed Pi replies render
as GitHub Flavored Markdown. Consecutive tools and visible session events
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

Run `zmx-picker doctor alpha` (or another configured short hostname, including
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

In completed Pi replies, `[label](/absolute/path)` downloads a file and
`![label](/absolute/path)` shows a preview and a download link. Use
`%20` for spaces. Images open at full size, audio and video use native
controls, and other types (including SVG and HTML) stay download-only.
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

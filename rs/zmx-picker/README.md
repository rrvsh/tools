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
| `x` | Delete a thread after confirmation |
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

## Persistent threads

The picker attaches to live sessions as before. A saved thread has no running
process. Enter on a saved row chooses a host and starts a new session there.
After a reboot, saved rows appear automatically; programs don't start until
you resume them.

- **m** moves a thread even when clients are attached. All source clients
  disconnect after verification. Choose a trusted host: it receives the
  full Pi conversation, including tool results. The source must be able to SSH
  to the destination. Install the picker, Fish hooks and Pi extension on both.
  A shell must be at a prompt with no jobs. Only its directory and title are restored.
  Files, environment, command history, jobs and scrollback are not transferred.
- **x** removes the checkpoint and stops a live session. It does not erase Pi
  history. Killing ZMX outside the picker leaves the last checkpoint available.
- **R** refreshes. Offline rows are informational, not permission to start
  another copy. A failed SSH probe is not proof that the original stopped.

New interactive Fish sessions checkpoint at the prompt. Existing shells and Pi
processes need the new hooks before the picker can manage them. Hidden sessions
are excluded. Pi must have a saved JSONL in its standard sessions directory.
A move uses a private snapshot and starts Pi with `--fork` on a native PTY.
The helper checks the new active file, original entries and waiting state before
stopping the source. Paths under home are relative to the destination home;
other paths must exist at the same location. A stale Pi heartbeat (over 30s)
or changed process blocks the move.

## Moving active Pi work

An idle move sends no model request. For a running turn, background tasks,
subagents or compaction, confirm the interruption after selecting the host.
Escape cancels. An open prompt is not a separate blocker. Unsaved editor
input is not transferred.

Before interrupting work, the source checks the destination helper, name and
directory. It then contacts Pi over a private local socket to capture tool
and task references, ask the registry to stop local jobs, stop session-owned
async runs and abort the turn. A later failure can leave the source **open
but interrupted**. An interruption does not undo external side effects.

Once the source has closed, the destination requests a new compaction if one
was interrupted. A follow-up asks Pi to check outcomes and restart unfinished
work only where safe. This can use model credits. It does not blindly replay
commands or guarantee that every job will restart. If the follow-up is
unconfirmed, inspect the destination before continuing manually.

## Ownership and recovery

The owner keeps an atomic JSON record per name in
`~/.local/state/zmx-threads/`. Only name, title, ID and checkpoint time are
mirrored to `~/Agents/zmx-threads/<host>/` through existing Syncthing.
Pi transcripts use the existing Pi sessions sync separately. Neither synced copy
is a distributed lock. Don't attach or run another handoff during a move.
The helper serializes picker actions, but ZMX does not offer atomic
compare-and-kill against an independent attach.

If a move is **pending**, check `zmx-thread list` and the session history on
both hosts. A timeout can mean the destination started without a reply. Stop
and reconcile any extra copy first. Only after confirming the destination is
not running or retaining another copy, on the source run:

```sh
zmx-thread keep-source SESSION DESTINATION --destination-checked
```

This clears the pending marker; it never stops either process. Do not retry
while the original operation is still running. If the owner is permanently
lost, recover the synced transcript manually rather than treating the cached
row as authoritative.

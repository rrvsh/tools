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

Interactive Fish checkpoints at prompts without jobs, excluding hidden sessions.
Closing the top-level shell with `exit` or the default Ctrl-D clears its picker
checkpoint, not Pi history. Leaving Pi returns to Fish. Detaching, losing the
terminal or rebooting does not request closure.
After reboot, **Enter** on a saved row chooses where to resume. Nothing autostarts.
**x** stops a live thread and deletes its checkpoint, not Pi history. Killing ZMX
elsewhere leaves the checkpoint. **R** refreshes; offline rows are read-only.

**m** moves even attached threads. Install the picker, Fish hooks and Pi extension
on both hosts and restart old shells and Pi processes. The source must be able to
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

## Recovery

The owner stores atomic records in `~/.local/state/zmx-threads/`. Syncthing mirrors
only name, title, ID and checkpoint time to `~/Agents/zmx-threads/<host>/`; Pi
transcripts sync separately. Neither is a lock. Picker actions serialize, but ZMX
can't atomically check and stop a session. Don't attach or move concurrently.

**Pending** means a destination may have started without acknowledging. Let the
operation finish, inspect `zmx-thread list` and history on both hosts, then reconcile
any extra copy. Only when the destination neither runs nor retains a copy, clear
the source marker with `zmx-thread keep-source SESSION DESTINATION --destination-checked`.
This stops neither process. If the owner is lost, recover the synced transcript
manually; cached rows and failed SSH probes don't prove the original stopped.

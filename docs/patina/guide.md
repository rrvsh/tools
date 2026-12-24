# Patina reference

Run `zmx-picker` from a terminal outside ZMX.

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
session or creates a shell. `Ctrl-P` requires an unused name, and both actions trim surrounding spaces, accept printable names up to 64 UTF-8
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

`Ctrl-P` checks the destination with `zmx-thread` before launching Pi.

## Configuration

The local host is always included. `ZMX_PICKER_HOSTS` adds comma-separated
SSH hostnames. Use trusted short names without usernames, ports or options.
Set the same list in the daemon and terminal environments. Verify that
noninteractive SSH can find `zmx-pickerd peer` and `zmx-thread` on each peer.
Use `zmx-picker doctor HOST` to check SSH, uptime, direct ZMX listing and the registry.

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

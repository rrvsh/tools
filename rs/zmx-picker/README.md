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
| `Ctrl-P` | In New session, create and launch Pi. Exit Pi to return to Fish. |
| `r` | Rename the selected session |
| `x` | Close the selected session |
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

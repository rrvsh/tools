# Wetware

Each machine runs one Wetware daemon and a host Pi terminal named `wetware`
in ZMX. Alpha also runs **projects → wetware** in `~/Git/tools-wetware`.
Run `zmx attach wetware-project` on Alpha to access the project terminal.
The worktree must exist; Wetware does not create it or fall back to another
directory. Hosts configured to peer with Alpha show the same project and
route its messages and artifacts to Alpha. No other machine starts a copy. Patina remains a separate
terminal picker. Neither daemon depends on the other.

## Standalone

With Pi on PATH, run `nix run .#wetware` and open http://127.0.0.1:8454/.
Set `WETWARE_PORT` to choose a different loopback port. This mode trusts
local processes on the machine. Do not expose it through a proxy or tunnel.
There is no additional password. A prompt has the same authority as your Pi.

Run `zmx attach wetware` for the terminal, including approval dialogs. Detach
rather than quitting Pi. The supervisor recreates a missing terminal with
backoff. It will not replace a running session with the same name. If the host
stays unavailable, check for a name collision, an extension load error or a
different ZMX socket directory.

Wetware keeps sockets, a daemon lock and Pi session files in
`~/.local/state/wetware`. The host agent works in this private directory.
The project has a separate socket, conversation ID and working directory.
The host conversation ID is based on the machine name; changing that name starts
a separate conversation. Restarting the daemon reconnects to the same terminal.
After an extension upgrade, restart the managed terminal between turns to load
the new extension. Stop the service before permanently ending that terminal.

## Peering

The development profile runs the user service on the configured hosts.
`WETWARE_TAILNET=1` selects a private Unix socket instead of TCP.
`WETWARE_PEERS` lists comma-separated machine names in the same tailnet.
The service requires Tailscale to be running, MagicDNS,
HTTPS certificates and network access to the selected peers on port 8445.

Serve configuration is a separate operator step. Inspect `tailscale serve status`
first. If 8445 still points to the retired web interface, plan the cutover
before changing it. The target for each participating host is:

```sh
tailscale serve --bg --https=8445 "unix:$HOME/.local/state/wetware/web.sock"
```

Open `https://<machine>.<tailnet>.ts.net:8445/`. Use Serve, not Funnel.
Any device permitted to reach this Serve endpoint by tailnet policy can read
conversations and send prompts with the agent's privileges, including tagged
machines. Peer names select outgoing destinations, not an incoming allowlist.
Wetware checks the private proxy destination and same-origin writes.

The browser connects only to the current daemon. It receives server-sent
updates for the selected host. While a browser is connected, each peer is
polled independently every two seconds, using status only for unselected hosts.
Peers only return their own agent state. No transcript database is replicated.

## Interaction and limits

Select an agent, type a prompt and press Enter. Shift+Enter inserts a newline.
Drafts survive agent changes but not a page reload. The view shows recent text
(up to 100 history entries and 240,000 UTF-16 units), streamed assistant text
and expandable shell results. Use the terminal for full history and other tools.
A send requires an idle agent and the runtime that the browser last saw.
Acceptance means submission to Pi, not a completed reply. After an interrupted
send, check the conversation before retrying. Wetware does not replay messages.

## Mobile and Markdown

Tap the centred agent name or the directory icon, or swipe right from the left edge.
Selecting an agent closes the directory. Escape, an outside tap or a swipe
left also closes it. Activity stays in the directory, not the chat header.

The packaged browser modules render Markdown locally. Streaming repairs apply
only to live assistant text. Finished messages use the original source. Scroll
up to stop following; select text to pause screen updates until deselection.

To embed a file, use an absolute Markdown reference on the originating host,
for example `![plot](/home/user/Agents/artifacts/plot.png)`. Use angle brackets
around paths containing spaces. Files must be regular files under that user's
`~/Agents/artifacts`, no symlink components, at most 32 MiB, and referenced
by the current assistant history. The service checks the reference text, not
whether the model intended publication. Keep private files outside that tree.
Peers serve their own files; the browser never contacts another daemon directly.

Images, audio and video render inline. HTML and PDF links open on demand.
HTML previews run in sandboxed frames with no same-origin privileges and
should be self-contained. PDF display depends on browser sandbox support.
Other files download. External images become links rather than automatic
requests. Inline HTML in messages is displayed as text.

Run `nix develop -c just test-wetware` and `nix develop -c just test-patina`
for transport, authorization and terminal regression checks.

# Wetware

Each machine runs one Wetware daemon and a host Pi terminal named `wetware`
in ZMX. All managed Pi sessions start in the user's home directory. Projects
are independent conversations, not working directories. Wetware uses ZMX's native
socket directory so ordinary `zmx list` and the Patina picker do not mix
managed agents with interactive sessions. From outside ZMX, use:

```sh
env ZMX_DIR="$HOME/.local/state/wetware/zmx" zmx list
env ZMX_DIR="$HOME/.local/state/wetware/zmx" zmx attach wetware
```

On the project owner, substitute `wetware-project` or `wetware-tools`.
Do not set this variable in the login environment.

By default Alpha owns projects. To change the project list, put a JSON array
such as `["tools","wetware","notes"]` in `~/.config/wetware/projects.json`
on each participating machine and restart the daemons. Names are lowercase
DNS labels of up to 32 characters. The maximum is 32 entries. Additional
terminals are named `wetware-project-<name>`. Removing a name does not kill
a terminal or erase history. Keep the lists consistent across peers.

`WETWARE_PROJECT_HOST` selects one fixed owner. Do not switch this setting
while the previous owner is running. This is not a replication or failover
protocol. A host being unreachable is not evidence it has stopped.

## Standalone

With Pi on PATH, run `nix run .#wetware` and open http://127.0.0.1:8454/.
Set `WETWARE_PORT` to choose a different loopback port. This mode trusts
local processes on the machine. Do not expose it through a proxy or tunnel.
There is no additional password. A prompt has the same authority as your Pi.

Use the private attach command above for the terminal, including approval dialogs. Detach
rather than quitting Pi. The supervisor recreates a missing terminal with
backoff. It will not replace a running session with the same name. If the host
stays unavailable, check for a name collision, an extension load error or a
different ZMX socket directory.

Wetware keeps sockets, a daemon lock and Pi session files in
`~/.local/state/wetware`. Only service state belongs here.
Each project has a separate socket and conversation ID.
The host conversation ID is based on the machine name; changing that name starts
a separate conversation. Restarting the daemon reconnects to the same terminal.
On startup the daemon atomically installs the packaged extension at
`~/.local/state/wetware/bridge.ts`. Once an agent is idle and has no child
work left, use Pi's `/reload` to load a new bridge without ending the session.

One-time migration: an existing terminal started with an old store path or
checkout still uses that path. The supervisor checks both socket directories
and leaves a same-name session alone. After upgrading the daemon, quit the
old Pi when idle, then verify the replacement appears in the private list
and resumes the same history. Do not launch two writers against a session.
Stop the service before permanently ending a managed terminal.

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
updates for the selected host. The selected remote agent uses a push feed with a polling fallback for
older peers. Unselected agents are polled for status every two seconds.
Peers only return their own agent state. No transcript database is replicated.

## Interaction and limits

Bookmark `/#hosts/alpha` or `/#projects/tools`. The URL selects the agent.
The last five conversation views are cached in tab memory. Drafts and
unconfirmed text are retained in browser local storage per origin and agent.
Use a trusted browser profile; clearing site data removes those copies.

Enter sends or steers. Alt+Enter queues a follow-up during work. Shift+Enter
adds a line. Stop requests cancellation of the current Pi run, not reversal of
external effects. Older runtimes keep idle-only sending until restarted.
The Pi bridge keeps its queue through browser reconnects, not Pi restarts.
After uncertain delivery, inspect the conversation before retrying. Wetware
never automatically replays an uncertain send. Acknowledgment is not a
completed model reply.

Activity counts describe background work separately from the main turn.
The browser displays recent text (100 history entries and 240,000 UTF-16
units) with expandable tool results. Use the terminal for full history and
interactive prompts. The unlisted `/components` page uses synthetic data,
the same renderer, and no live agent feed. It requires normal site access.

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

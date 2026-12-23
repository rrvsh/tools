# Wetware

Wetware runs one interactive Pi session named `wetware` in ZMX. Each machine
serves its own Hosts directory and conversation view. Patina remains a separate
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
`~/.local/state/wetware`. The Pi working directory is this private directory.
The conversation ID is based on the machine name; changing that name starts
a separate conversation. Restarting the daemon reconnects to the same terminal.
After an extension upgrade, restart the managed terminal between turns to load
the new extension. Stop the service before permanently ending that terminal.

## Peering

The development profile runs the user service on the configured hosts.
`WETWARE_TAILNET=1` selects a private Unix socket instead of TCP.
`WETWARE_PEERS` lists comma-separated machine names in the same tailnet.
The service requires Tailscale to be running, a user-owned node, MagicDNS,
HTTPS certificates and network access to the selected peers on port 8445.

Serve configuration is a separate operator step. Inspect `tailscale serve status`
first. If 8445 still points to the retired web interface, plan the cutover
before changing it. The target for each participating host is:

```sh
tailscale serve --bg --https=8445 "unix:$HOME/.local/state/wetware/web.sock"
```

Open `https://<machine>.<tailnet>.ts.net:8445/`. Use Serve, not Funnel.
Only the node owner's Tailscale login is accepted. Peer names select outgoing
destinations, not an incoming device allowlist. Use tailnet policy to restrict
devices. The service trusts the private socket and Serve's identity headers.

The browser connects only to the current daemon. It receives server-sent
updates for the selected host. While a browser is connected, each peer is
polled independently every two seconds, using status only for unselected hosts.
Peers only return their own agent state. No transcript database is replicated.

## Interaction and limits

Select a host, type a prompt and press Enter. Shift+Enter inserts a newline.
Drafts survive host changes but not a page reload. The view shows recent text
(up to 100 history entries and 240,000 UTF-16 units), streamed assistant text
and expandable shell results. Use the terminal for full history and other tools.
A send requires an idle agent and the runtime that the browser last saw.
Acceptance means submission to Pi, not a completed reply. After an interrupted
send, check the conversation before retrying. Wetware does not replay messages.

Run `nix develop -c just test-wetware` and `nix develop -c just test-patina`
for transport, authorization and terminal regression checks.

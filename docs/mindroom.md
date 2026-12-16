# MindRoom

Each development machine runs its own agent under your login. The room is
invite-only. **The paired account can run shell commands as you**, without a
worker sandbox. Only approve your own account on a machine you want to use.

After activation, connect Tailscale and pair each machine once:

```sh
cd ~/.mindroom
chmod 700 .
# Start fresh only. If config.yaml already exists, review it instead.
test ! -e config.yaml && install -m 600 starter.yaml config.yaml
mindroom connect --path "$HOME/.mindroom/config.yaml"
mindroom config validate --path "$HOME/.mindroom/config.yaml"
```

Confirm the pairing code and check that `config.yaml` names your Matrix ID
as the only administrator and allowed user. Pairing writes `.env` and updates
`config.yaml`; Home Manager only updates `starter.yaml`.

```sh
touch ~/.mindroom/ready
# Linux
systemctl --user start mindroom
systemctl --user status mindroom
# macOS (fish)
launchctl kickstart gui/(id -u)/org.nix-community.home.mindroom
launchctl print gui/(id -u)/org.nix-community.home.mindroom
```

Open `http://<tailscale-ip>:8765` using the address from `tailscale ip -4`.
The service retries if no Tailscale IPv4 address is available. It does not
listen on localhost or the LAN. Tailnet policy must allow TCP 8765.

Sign in with the dashboard key MindRoom generates in `~/.mindroom/.env`.
Never set `MINDROOM_API_KEY` to an empty value: that disables authentication.
Under **Credentials → Shared Model Connections → Connect Codex**, sign in
with ChatGPT. No Codex CLI or OpenAI API key is required.

Open the machine's room in MindRoom Chat. Start a new thread for each task.
To disable automatic startup, remove `~/.mindroom/ready` and log out. On
Linux, `systemctl --user stop mindroom` stops the agent immediately.

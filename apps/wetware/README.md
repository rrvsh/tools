# Wetware direct sessions (v0.5)

The client on port 8452 talks directly to Pi sessions. Home Manager installs the peer, CLI and Pi extension. Open a terminal running Pi or use **+** on an available machine. The directory shows registered Pi sessions and saved conversations. The peer never starts a machine agent.

For browser calls on Perseus, open the Nemesis Wetware site and tap the phone in the live thread. First use links to separate [private setup](https://nemesis.tail26e972.ts.net:8455/setup). See [voice setup](../pi-voice/README.md) for device and background limits.

For the standalone Android app, open a live Nemesis session and choose **Settings → Use for calls**. The peer checks that the session’s voice agent is listening without placing a call. It tries to resume the selected saved conversation once on the next boot. Stopping the session keeps it stopped for the rest of this boot, even if the peer restarts.

The peer listens on `~/.local/state/wetware-v05/web.sock`. On a configured host, expose it only through private Tailscale Serve:

```sh
tailscale serve --bg --https=8452 "unix:$HOME/.local/state/wetware-v05/web.sock"
```

Anyone with access can run prompts and read files with the account's permissions. Never use a public proxy or Funnel. Pi owns the transcript. The browser caches messages and drafts; review an uncertain send before trying it again.

Removing the previous service does not migrate or delete its history, stop detached terminals, or remove externally configured Serve routes. Check for unfinished jobs before closing terminals and remove obsolete routes separately.

## Preview a style in the current conversation

Run these commands **inside the owning Pi terminal**, after the updated bridge has loaded. A terminal opened before the update may need `/reload` while idle. `wetware-ui` uses the bridge's session ID, runtime and local Unix socket. There is no hostname, URL or thread argument.

```sh
wetware-ui read
# If read returned revision 7:
printf '%s\n' '#log article.user { color: var(--gold); }' | wetware-ui apply 7
# If apply returned revision 8:
wetware-ui rollback 8
```

Apply replaces the entire thread stylesheet (64 KiB maximum). Preserve other rules from `read` if you want to keep them. Pass empty input to clear it. Rollback swaps the last two stylesheets. A stale revision, stale runtime or competing writer is an error: read the current state again and reconcile rather than retrying blindly. A successful write means saved, not visually verified.

Open clients pick up styles at their next session refresh (normally within 15 seconds while visible). Use **sessions → refresh** for an immediate check. Switching conversations clears the old style. For recovery, open `/?rescue` and disable modifications. Treat CSS as trusted code: it can hide controls or misrepresent the conversation. Discovery also runs changed thread JavaScript. Only connect peers you trust to run code in this browser.

## Change the running interface

**Settings → interface code** edits trusted ES modules. A thread module follows the conversation on its peer. On this device, assign the same project name to several threads to share a project module. Clear the name to leave the project. Global tools run across the device’s conversations. Shell code replaces the entire interface. Project membership, project code, global code and shell code live in this browser origin, not on the peer. Scope determines when code runs, not its permissions. Modules have full application access.

From the owning Pi terminal, use `wetware-ui --module read`, `wetware-ui --module apply REV < editor.mjs` or `wetware-ui --module rollback REV`. CSS and JavaScript share a revision but keep independent rollback copies. Bundle imports into a single file (896 KiB maximum from the CLI). A saved module is not necessarily a working one. Check the browser after applying it.

```js
export default function ({root, signal, host, id, action}) {
  const button = document.createElement('button');
  button.textContent = 'refresh';
  button.addEventListener('click', () => action('refresh'), {signal});
  root.append(button);
}
```

Use the supplied root for new controls. For changes outside it, return a cleanup function that restores only what that instance owns. A replacement starts before the old instance is removed. Honor the abort signal during asynchronous work. Open `/?rescue` directly if a module breaks navigation.

Style the existing `#picker`, `.session[aria-current=true]`, `#thread-title`, `#log article.user`, `details.tool`, `details[data-call]`, `#composer`, `#draft` and `#send`. Theme properties include `--sea`, `--gold`, `--wine`, `--deep`, `--edge`, `--width` and `--space`. Prefer these hooks over replacing DOM nodes, which can break streaming, selection and drafts.

## Validation

Build `nix build .#wetware-peer`. Run `WETWARE_TEST_BINARY=$PWD/result/bin/wetware-peer python3 apps/wetware/tests/peer.py` in the development shell. This starts a disposable peer with a synthetic Pi socket.

To test the client, copy `result/share/wetware/client/` and `tests/client.html` into one temporary directory and serve it on a fresh loopback origin. Open `/client.html`. The fixture intercepts API calls and uses synthetic messages. A passing run sets the page title to `PASS`. Do not serve this fixture on the real app origin.

# Patina

Patina is part of [Tools](../README.md). It shares one web client across desktop browsers and the [Android app](../apps/patina-android/README.md).

Start a [Pi](https://pi.dev/) coding session in a terminal, follow it from a browser, and send the next message to the same running agent. Patina uses [ZMX](https://zmx.sh/) to keep the terminal alive. It doesn't copy the conversation into a separate chat service.

![Patina showing an assistant reply, a collapsed tool call and a live image preview](patina/desktop.png)

[Watch the short demo](patina/tour.mp4) · [Mobile view](patina/mobile.png) · [Reference](patina/guide.md)

The screenshots and recording use a synthetic conversation in the real browser UI. The recording is sped up.

## Try it without an account

On macOS or Linux with [Nix flakes](https://nix.dev/concepts/flakes.html) enabled:

```sh
git clone https://github.com/rrvsh/tools.git
cd tools
nix develop -c just demo-patina
```

Open **http://127.0.0.1:18448/** and select **App icon**. This disposable example streams a signed image, lets you inspect tool output and uses temporary settings. It cannot answer prompts. Stop it with Ctrl+C.

## Connect a real session

Install Pi and sign in to a provider first. Use a recent ZMX, Fish and Node.js. The first snapshot was tested with Pi 1.10, ZMX 1.0.x and Node 24. The Nix package supplies the daemon's dependencies, not your Pi installation or credentials.

The Tools development profile installs the package and registers the Pi bridge. Start Pi in a visible ZMX session or use **+** in the browser. Existing sessions can load the bridge with `/reload`. Do not register it twice.

Open `https://<node>.<tailnet>.ts.net:8445/` when Tailscale Serve is configured, or `http://<node>:8444/` on your tailnet. The server trusts devices that can reach it. They can read transcripts, start sessions and direct agents. Keep it off the public internet. [Networking and file access](patina/guide.md#network).

Run `zmx-picker` outside ZMX for the terminal view. Use `/` to filter, Enter to open, `n` to create and `q` to quit. [All keys](patina/guide.md#keys).

## Development

From the Tools root:

```sh
nix build .#patina
nix develop -c just test-patina
nix develop -c just test-rs
nix develop -c just test-ts
```

The [package](../nix/packages/patina.nix) assembles the [Rust daemon and picker](../rs/patina), [Python thread helper](../py/patina_thread.py), [Pi bridge](../pi/extensions/zmx-status.ts) and [web client](../apps/patina-web). The [module](../nix/modules/patina.nix) owns services, hosts and settings. The [Android build](../apps/patina-android/README.md) bundles the same web client.

The daemon reads Pi’s active branch through a private socket, not a terminal scrape. Browsers receive server-sent events. Remote peers use `zmx-pickerd peer` over SSH. [Discovery, delivery and recovery](patina/guide.md).

[MIT license](patina/LICENSE) · [Cozette](https://github.com/slavfox/Cozette) · [htmx](https://htmx.org/)

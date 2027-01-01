# GPT-Live voice selection

The [mobile pilot](../../../apps/pi-voice/README.md) selects a voice on `POST /send` with `type: "start"`. Omit both fields for the provider default. Otherwise send one of:

- `voice`: an exact English [GPT-Live API name](https://developers.openai.com/api/docs/guides/live-conversations#voice-options), for example `"halo"`.
- `voicePrompt`: a written description of an adult voice (1–500 UTF-16 units after trimming). Describe vocal qualities, not an imitation. No recordings or consent uploads are accepted. The description goes to [OpenAI prompt-to-voice](https://developers.openai.com/api/docs/guides/custom-voices), not to Pi or Live instructions.

Start returns before setup completes. Keep polling `/events` within the 15-second lease, including during voice creation (55-second timeout). Stop and start with a new call ID to switch. Stopping during generation allows the saved ID to be recorded but skips the subsequent Live request.

OpenAI saves the prompt and voice; creation is not eligible for Zero Data Retention. The documented limit is 100 prompt-generated voices per organization. Creation is free; Live sessions are billed. Disclose that speech is AI-generated.

## Active call controls

Only the owning Wetware or legacy `tools-voice` Pi TUI can use `voice_control`. Status is read-only. For a change, ask directly, for example “Please mute my mic”, “Unmute”, “Hang up”, “Switch your voice to Halo”, “Use the default voice”, or “Use a custom voice: a warm adult voice with a measured pace”. Only a fresh typed request or a matching accepted batch of Rafiq speech can authorize one change. Live output and unreferenced transcripts cannot. Use original adult voices only, never impersonations. If a request is unclear, restate it directly.

Custom selections use `voice: "custom"` in the tool, not description text. The description is taken from the original request, which remains in normal Pi chat or transcript history. For a private description outside that history, use the standalone client instead.

With the updated relay and phone, the owning session can use `node pi/extensions/pi-voice/control.cjs` from the repo root without reloading Pi. Supply **one JSON object on private, non-terminal stdin** through EOF. No arguments. For example, for read-only status:

```sh
printf '%s\n' '{"action":"status"}' | node pi/extensions/pi-voice/control.cjs
```

Other actions require an explicit user request: `mute`, `unmute`, `end`, or `voice` with exactly one of `voice` (English name or `default`) and `voicePrompt` (description as above). Never put private text in command lines, shell history, Pi tool arguments or logs. The client prints only the validated JSON result. `accepted` means hang-up was accepted, not confirmed complete. `complete` confirms the action. Exit 1 or `failed` means unconfirmed; check status instead of automatically retrying. Reconnection can take up to 110 seconds.

## Saved IDs and recovery

Desktop Pi, not the relay, needs write access to `${XDG_STATE_HOME:-$HOME/.local/state}/pi-voice` (owner only, `0700`). Each `0600` file stores only a voice ID and a newline. Its name is the hex HMAC-SHA256 of `pi-voice:prompt:v1`, a NUL byte, and the exact trimmed UTF-8 description, keyed by the normalized project API key. Interior whitespace and case matter. Rotating the key or deleting state breaks reuse and can create another saved voice even in the same project.

An empty file reserves creation. After an ambiguous failure it blocks further attempts for that key and description. Stop calls and wait for any creation to finish before inspecting state. Reconcile the affected reservation against the project's saved voices. If creation succeeded, restore the verified `voice_…` ID and a newline in that file, preserving owner-only access. Remove the reservation only if confirmed unsaved. If unsure, leave it in place and select a built-in voice. Never log or paste the key or description into diagnostics.

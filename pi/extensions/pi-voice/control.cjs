'use strict';
const { lstatSync } = require('node:fs');
const { createConnection } = require('node:net');
const { isAbsolute, join } = require('node:path');

const actions = ['voice', 'mute', 'unmute', 'end', 'status'];
// Mirror the relay's English names. Never surface arbitrary provider or socket text.
const voices = ['default', 'pearl', 'quartz', 'ripple', 'halo', 'vesper', 'aabha', 'willow',
  'stone', 'gleam', 'meridian', 'beacon', 'delta', 'cinder'];
const failed = { ok: false, phase: 'failed' };

function socketPath() {
  const root = process.env.XDG_RUNTIME_DIR;
  const name = process.env.ZMX_SESSION;
  const wetware = /^ww-[0-9a-f]{32}$/.test(name) && name.slice(3) === process.env.WW_EXPECT;
  if ((!wetware && name !== 'tools-voice') || process.env.PI_SUBAGENT_CHILD === '1' ||
      !root || !isAbsolute(root)) throw Error();
  const managed = join(root, 'pi-voice-relay');
  const directory = lstatSync(managed, { throwIfNoEntry:false }) ? managed : join(root, 'pi-voice');
  const path = join(directory, 'control.sock');
  if (Buffer.byteLength(path) > 107) throw Error();
  for (const entry of [root, directory, path]) {
    const info = lstatSync(entry);
    if (info.uid !== process.getuid() || (info.mode & 0o077) ||
        !(entry === path ? info.isSocket() : info.isDirectory())) throw Error();
  }
  return path;
}

function request(input) {
  const { action, voice, voicePrompt } = input;
  if (!actions.includes(action) || Object.keys(input).some(key => !['action', 'voice', 'voicePrompt'].includes(key))) throw Error();
  if (action !== 'voice') {
    if (voice !== undefined || voicePrompt !== undefined) throw Error();
    return { action };
  }
  if (voicePrompt === undefined && voices.includes(voice)) return { action, voice };
  if (voice !== undefined || typeof voicePrompt !== 'string' || !voicePrompt.isWellFormed()) throw Error();
  const prompt = voicePrompt.trim();
  // Defense in depth for the original-adult-voice policy, not an identity detector.
  if (!prompt || prompt.length > 500 || /\b(?:like|as if|style of|based on|copy|clone\w*|mimic\w*|imitat\w*|impersonat\w*|impression of|soundalike|celebrity|child\w*|kid|teen\w*|minor|baby|boy|girl)\b|['’]s voice/i.test(prompt.normalize('NFKC'))) throw Error();
  return { action, voicePrompt: prompt };
}

function reply(message, { action, voice: requested }) {
  const { ok, phase, active, muted, voice } = message;
  if (ok !== true || Object.keys(message).some(key => !['ok', 'phase', 'muted', 'voice', 'active'].includes(key)) ||
      (voice !== undefined && voice !== 'custom' && !voices.includes(voice)) ||
      (muted !== undefined && typeof muted !== 'boolean') || (active !== undefined && typeof active !== 'boolean')) return failed;
  if (action === 'end') return phase === 'accepted' ? { ok, phase } : failed;
  if (phase !== 'complete') return failed;
  if (action === 'status' && active === false) return { ok, phase, active };
  if (active === false || (action === 'status' && !active)) return failed;
  if (action === 'voice') {
    if (voice !== (requested ?? 'custom')) return failed;
  } else if (muted === undefined || (action !== 'status' && muted !== (action === 'mute'))) return failed;
  return message;
}

async function control(input, signal) {
  let socket, deadline;
  try {
    const command = request(input);
    if (signal?.aborted) return failed;
    socket = createConnection({ path: socketPath(), signal });
    // A switch includes the replacement call; allow five seconds beyond the relay's deadline.
    const budget = command.voicePrompt ? 105_000 : command.voice ? 45_000 : 10_000;
    deadline = setTimeout(() => socket.destroy(), budget + 5000);
    const target = process.env.ZMX_SESSION === 'tools-voice' ? undefined : process.env.WW_EXPECT;
    socket.write(JSON.stringify({ ...command, target }) + '\n');
    let data = '';
    socket.setEncoding('utf8');
    for await (const chunk of socket) {
      data += chunk;
      if (data.length > 1024) return failed;
      const end = data.indexOf('\n');
      if (end !== -1) return end === data.length - 1 ? reply(JSON.parse(data), command) : failed;
    }
  } catch { /* Neither malformed input, peer text nor transport errors belong in Pi history. */ }
  finally {
    clearTimeout(deadline);
    socket?.destroy();
  }
  return failed;
}

module.exports = { actions, voices, control };

async function cli() {
  // No shell arguments or echoed terminal input: read one private JSON request through EOF.
  if (process.argv.length !== 2 || process.stdin.isTTY) return failed;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 4096) return failed;
    chunks.push(chunk);
  }
  return control(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
}

if (require.main === module) cli().catch(() => failed).then(result => {
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 1;
});

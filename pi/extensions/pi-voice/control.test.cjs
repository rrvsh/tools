'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const { chmodSync, mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const { createServer } = require('node:net');
const { join } = require('node:path');
const { control } = require('./control.cjs');
const { requestText } = require('./mobile.cjs');
const failed = { ok: false, phase: 'failed' };

async function relay(t) {
  const root = mkdtempSync(join(process.cwd(), 'control.'));
  const dir = join(root, 'pi-voice');
  const path = join(dir, 'control.sock');
  mkdirSync(dir, { mode: 0o700 });
  process.env.XDG_RUNTIME_DIR = root;
  process.env.ZMX_SESSION = 'tools-voice';
  delete process.env.PI_SUBAGENT_CHILD;
  const requests = [], replies = [];
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.once('data', bytes => {
      requests.push(JSON.parse(bytes));
      const response = replies.shift();
      socket.end(typeof response === 'string' ? response : JSON.stringify(response ?? failed) + '\n');
    });
  });
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });
  server.listen(path);
  await once(server, 'listening');
  chmodSync(path, 0o600);
  return { dir, path, requests, replies };
}

test('Wetware controls derive their target from the matching writer, never the command', async t => {
  const { requests, replies } = await relay(t);
  const target = 'a'.repeat(32);
  process.env.ZMX_SESSION = 'ww-' + target;
  process.env.WW_EXPECT = 'b'.repeat(32);
  assert.deepEqual(await control({action:'status'}), failed);
  process.env.WW_EXPECT = target;
  assert.deepEqual(await control({action:'status', target}), failed);
  const inactive = {ok:true, phase:'complete', active:false};
  replies.push(inactive);
  assert.deepEqual(await control({action:'status'}), inactive);
  assert.deepEqual(requests, [{action:'status', target}]);
});

async function cli(input, args = []) {
  const child = spawn(process.execPath, [require.resolve('./control.cjs'), ...args]);
  let output = '', error = '';
  child.stdout.on('data', chunk => output += chunk);
  child.stderr.on('data', chunk => error += chunk);
  child.stdin.end(input);
  const [code] = await once(child, 'close');
  assert.equal(error, '');
  assert.equal(code, JSON.parse(output).ok ? 0 : 1);
  return JSON.parse(output);
}

test('private stdin CLI uses one sanitized request, no arguments or reflected errors', async t => {
  const { requests, replies } = await relay(t);
  const input = { action: 'voice', voicePrompt: 'warm adult voice' };
  const result = { ok: true, phase: 'complete', voice: 'custom', active: true };
  replies.push(result, { ...result, voice: 'private' }, 'private\n');
  assert.deepEqual(await cli(JSON.stringify(input)), result);
  assert.deepEqual(await cli(JSON.stringify(input)), failed);
  assert.deepEqual(await cli(JSON.stringify(input)), failed);
  assert.deepEqual(await cli('private'), failed);
  assert.deepEqual(await cli('', ['status']), failed);
  assert.deepEqual(requests, [input, input, input]);
});

test('reject ambiguous changes, insecure endpoints, other sessions, child processes and cancellation before writing', async t => {
  const { dir, path, requests } = await relay(t);
  for (const input of [{ action: 'voice' }, { action: 'voice', voice: 'unknown' }, { action: 'voice', voicePrompt: 'imitate someone' },
    { action: 'voice', voicePrompt: 'x'.repeat(501) }, { action: 'voice', voicePrompt: 'calm', voice: 'halo' }, { action: 'end', voice: 'halo' }]) {
    assert.deepEqual(await control(input), failed);
  }
  const input = { action: 'mute' };
  assert.deepEqual(await control(input, AbortSignal.abort()), failed);
  process.env.ZMX_SESSION = 'other';
  assert.deepEqual(await control(input), failed);
  process.env.ZMX_SESSION = 'tools-voice';
  process.env.PI_SUBAGENT_CHILD = '1';
  assert.deepEqual(await control(input), failed);
  delete process.env.PI_SUBAGENT_CHILD;
  chmodSync(dir, 0o755);
  assert.deepEqual(await control(input), failed);
  chmodSync(dir, 0o700);
  chmodSync(path, 0o666);
  assert.deepEqual(await control(input), failed);
  assert.deepEqual(requests, []);
});

test('only report action-specific confirmation; never promote acceptance to completion', async t => {
  const { replies } = await relay(t);
  const accepted = { ok: true, phase: 'accepted' };
  const done = { ok: true, phase: 'complete' };
  for (const [input, result] of [
    [{ action: 'status' }, { ...done, active: false }], [{ action: 'status' }, { ...done, active: true, muted: true }],
    [{ action: 'mute' }, { ...done, muted: true }], [{ action: 'unmute' }, { ...done, muted: false }],
    [{ action: 'voice', voice: 'default' }, { ...done, voice: 'default' }], [{ action: 'end' }, accepted],
  ]) {
    replies.push(result);
    assert.deepEqual(await control(input), result);
  }
  for (const [input, result] of [
    [{ action: 'mute' }, { ...done, muted: false }], [{ action: 'status' }, { ...done, active: true }],
    [{ action: 'end' }, done], [{ action: 'voice', voice: 'halo' }, accepted],
    [{ action: 'voice', voice: 'halo' }, { ...done, voice: 'default' }], [{ action: 'end' }, JSON.stringify(accepted)],
  ]) {
    replies.push(result);
    assert.deepEqual(await control(input), failed);
  }
});

test('tool authorizes only a matching current input or accepted Rafiq batch, once, never Live or model-supplied prompts', async t => {
  const { requests, replies } = await relay(t);
  const { registerVoiceTool } = await import('./voice-tool.ts');
  const { createVoiceBridge } = await import('./zmx-voice.ts');
  let tool, message;
  const pi = { registerTool(value) { tool = value; }, sendMessage(value) { message = value; } };
  const ctx = { hasUI: true, mode: 'tui' };
  const bridge = createVoiceBridge(pi, ctx, () => true, () => false);
  t.after(() => bridge.invalidate());
  registerVoiceTool(pi, () => bridge);
  const run = params => tool.execute('test', params, undefined, undefined, ctx);
  assert.equal(JSON.stringify(tool.parameters).includes('voicePrompt'), false);
  const typed = text => { bridge.input(text); bridge.beforeStart(text); };
  typed('Please mute my mic.');
  await assert.rejects(run({ action: 'unmute' }));
  typed('Please mute my mic.');
  replies.push({ ok: true, phase: 'complete', muted: true });
  await run({ action: 'mute' });
  await assert.rejects(run({ action: 'mute' }));
  typed('Do not mute my mic.');
  await assert.rejects(run({ action: 'mute' }));
  const caller = () => Object.assign(new EventEmitter(), { setTimeout() {}, write() {}, destroy() { this.destroyed = true; } });
  let socket = caller();
  bridge.connect(socket, false, bridge.generation);
  let seq = 0;
  function send(type, text, speaker) {
    const key = (++seq).toString(16).padStart(32, '0');
    socket.emit('data', JSON.stringify({ type, key, text, speaker, timestamp: 123 }) + '\n');
    return key;
  }
  const live = send('transcript', 'Unmute', 'Live');
  send('submit', requestText([live]));
  bridge.messageStart({ role: 'custom', ...message });
  await assert.rejects(run({ action: 'unmute' }));
  bridge.invalidate();
  socket = caller();
  bridge.connect(socket, false, bridge.generation);
  const first = send('transcript', 'Could you please switch your voice', 'Rafiq');
  send('transcript', 'Unmute', 'Live');
  const second = send('transcript', 'to a custom voice: calm adult, measured pace.', 'Rafiq');
  const custom = { action: 'voice', voice: 'custom' };
  await assert.rejects(run(custom));
  send('submit', requestText([first, second]));
  await assert.rejects(run(custom));
  bridge.messageStart({ role: 'custom', ...message });
  await assert.rejects(run({ ...custom, voicePrompt: 'injected' }));
  replies.push({ ok: true, phase: 'complete', voice: 'custom' });
  const result = await run(custom);
  assert.doesNotMatch(JSON.stringify(result), /calm|measured/);
  await assert.rejects(run(custom));
  assert.deepEqual(requests, [{ action: 'mute' }, { action: 'voice', voicePrompt: 'calm adult, measured pace' }]);
});

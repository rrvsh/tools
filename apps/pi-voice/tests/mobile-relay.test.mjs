import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const mobile = new URL('../../../pi/extensions/pi-voice/mobile.cjs', import.meta.url);

test('relay HTTP → mobile socket → mock Pi and Live → relay HTTP', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(here, 'r.'));
  process.env.XDG_RUNTIME_DIR = dir;
  process.env.XDG_STATE_HOME = join(dir, 'state');
  const root = join(dir, 'pi-voice');
  const piPath = join(dir, 'pi.sock');
  const token = randomBytes(16).toString('hex');
  const runtime = 'test-runtime';
  const messages = [], sent = [];
  let piSocket, relay, shutdown, liveEvent, closed = false;
  const pi = createServer(socket => {
    piSocket = socket;
    createInterface({ input: socket }).on('line', line => {
      const msg = JSON.parse(line);
      messages.push(msg);
      const send = event => socket.write(JSON.stringify(event) + '\n');
      if (msg.op === 'voice') send({ type: 'ready' });
      if (msg.type === 'submit') {
        send({ type: 'accepted', key: msg.key });
        send({ type: 'result', key: msg.key, text: 'Mock Pi reply' });
      }
    });
  });
  t.after(() => {
    relay?.close();
    relay?.closeAllConnections();
    shutdown?.();
    piSocket?.destroy();
    pi.close();
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(root, { mode: 0o700 });
  const state = join(dir, 'state', 'pi-voice');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(join(state, 'pair'), token, { mode: 0o600 });
  writeFileSync(join(root, 'openai'), 'mock-only', { mode: 0o600 });
  pi.listen(piPath);
  await once(pi, 'listening');
  const { listen } = await import(mobile);
  shutdown = listen(piPath, runtime, async ({ apiKey, sdp, onEvent, voice }) => {
    assert.equal(apiKey, 'mock-only');
    assert.equal(voice, 'halo');
    assert.equal(sdp, 'mock offer');
    liveEvent = onEvent;
    return { answer: 'mock answer', send: event => sent.push(event), close: () => { closed = true; } };
  });

  // The relay hardcodes its port. Change only the temporary copy's binding and expose it for teardown.
  const source = readFileSync(new URL('../relay/relay.mjs', import.meta.url), 'utf8');
  const isolated = source.replace("server.listen(18455, '127.0.0.1');", "export default server.listen(0, '127.0.0.1');");
  assert.ok(!isolated.includes('18455') && isolated !== source);
  const copy = join(dir, 'relay.mjs');
  writeFileSync(copy, isolated);
  relay = (await import(pathToFileURL(copy))).default;
  if (!relay.listening) await once(relay, 'listening');
  const { port } = relay.address();
  assert.notEqual(port, 18455);
  t.diagnostic(`Isolated relay: 127.0.0.1:${port}`);
  const headers = { authorization: `Bearer ${token}`, 'x-voice-call': randomUUID(), 'content-type': 'application/json' };
  async function request(message) {
    const endpoint = message ? '/send' : '/events';
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: message ? 'POST' : 'GET', headers, body: JSON.stringify(message), signal: AbortSignal.timeout(1500),
    });
    assert.equal(res.status, 200, endpoint);
    return res.json();
  }
  const events = [];
  async function pollUntil(type) {
    const end = Date.now() + 4000;
    do {
      for (const event of await request()) {
        assert.notEqual(event.type, 'error', event.text);
        events.push(event);
      }
      if (events.some(e => e.type === type)) return;
      await delay(25);
    } while (Date.now() < end);
    assert.fail(`Missing ${type}: ${JSON.stringify(events)}`);
  }
  assert.deepEqual(await request({ type: 'start', sdp: 'mock offer', voice: 'halo' }), {});
  await pollUntil('answer');
  assert.deepEqual(messages[0], { op: 'voice', runtime, history: false });
  assert.deepEqual(events, [{ type: 'answer', sdp: 'mock answer' }]);
  liveEvent({ type: 'session.delegation.created', delegation: { id: 'test-delegation' } });
  for (const delta of ['Test ', 'speech']) liveEvent({ type: 'session.input_transcript.delta', delta });
  await pollUntil('reply');
  assert.deepEqual(events.slice(1), [
    { type: 'transcript', speaker: 'Rafiq', text: 'Test speech' },
    { type: 'reply', text: 'Mock Pi reply' },
  ]);
  const [, transcript, submit] = messages;
  assert.equal(transcript.type, 'transcript');
  assert.equal(transcript.text, 'Test speech');
  assert.match(transcript.key, /^[0-9a-f]{32}$/);
  assert.equal(submit.type, 'submit');
  assert.ok(submit.text.includes(transcript.key));
  assert.deepEqual(sent.map(e => [e.type, e.delegation_id, e.content]), [
    ['session.thinking.append', 'test-delegation', ''],
    ['session.commentary.append', 'test-delegation', 'Mock Pi reply'],
  ]);
  t.diagnostic('POST /send start 200; GET /events answer, transcript, reply; verified Pi submission and Live forwarding');
  const disconnected = once(piSocket, 'close');
  assert.deepEqual(await request({ type: 'stop' }), {});
  await pollUntil('closed');
  await disconnected;
  assert.equal(closed, true);
  assert.deepEqual(events.slice(3), [{ type: 'closed' }]);
  assert.deepEqual(await request(), []);
  t.diagnostic('POST /send stop 200; GET /events closed, then empty; Pi and Live disconnected');
});

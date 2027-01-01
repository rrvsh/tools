import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Server } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { listen } from '../../../pi/extensions/pi-voice/mobile.cjs';

test('authenticated start passes only a validated voice to mobile; polling and stop work during generation',
  { timeout: 10000 }, async t => {
    const previous = process.env.XDG_RUNTIME_DIR;
    const previousState = process.env.XDG_STATE_HOME;
    const dir = mkdtempSync(join(process.cwd(), 'relay.'));
    process.env.XDG_RUNTIME_DIR = process.env.XDG_STATE_HOME = dir;
    const piPath = join(dir, 'pi.sock');
    const root = join(dir, 'pi-voice');
    const token = 'a'.repeat(32);
    const handshakes = [], starts = [];
    let relay, shutdown, connected, stopped;
    const pi = createServer(socket => {
      createInterface({ input: socket }).on('line', line => {
        handshakes.push(JSON.parse(line));
        // Duplicated readiness must not send two creation requests.
        socket.write('{"type":"ready"}\n{"type":"ready"}\n');
      });
    });
    t.after(() => {
      relay?.close();
      relay?.closeAllConnections();
      shutdown?.();
      pi.close();
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previous;
      if (previousState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previousState;
      rmSync(dir, { recursive: true, force: true });
    });
    pi.listen(piPath);
    await once(pi, 'listening');
    shutdown = listen(piPath, 'test', async options => {
      starts.push(options);
      connected.resolve(options);
      await once(options.signal, 'abort');
      stopped.resolve();
      throw Error('private provider details');
    });
    writeFileSync(join(root, 'pair'), token, { mode: 0o600 });
    writeFileSync(join(root, 'openai'), 'sk-synthetic', { mode: 0o600 });

    // Exercise the real HTTP handler without touching the service's port.
    const bind = Server.prototype.listen;
    t.mock.method(Server.prototype, 'listen', function () {
      relay = this;
      return bind.call(this, 0, '127.0.0.1');
    });
    await import('./relay.mjs');
    if (!relay.listening) await once(relay, 'listening');
    const endpoint = `http://127.0.0.1:${relay.address().port}`;
    const headers = { authorization: `Bearer ${token}`, 'x-voice-call': randomUUID() };
    const offer = { type: 'start', sdp: 'test' };
    async function send(message, status, overrides) {
      const response = await fetch(endpoint + '/send', {
        method: 'POST', headers: { ...headers, ...overrides }, body: JSON.stringify(message),
        signal: AbortSignal.timeout(1500),
      });
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), {});
    }
    async function events() {
      const response = await fetch(endpoint + '/events', { headers, signal: AbortSignal.timeout(1500) });
      assert.equal(response.status, 200);
      return response.json();
    }
    await send({ ...offer, voicePrompt: 'secret' }, 401, { authorization: 'Bearer wrong' });
    await send({ ...offer, voice: 'halo' }, 403, { origin: 'https://example.org' });
    await send({ ...offer, voicePrompt: ' '.repeat(128 * 1024) }, 413);
    for (const invalid of [
      { voice: 'halo', voicePrompt: 'adult' }, { voice: 'Halo' }, { voice: '' }, { voice: 'yomna' },
      { voice: 'voice_valid' }, { voice: { id: 'voice_valid' } }, { voice: null }, { voicePrompt: null },
      { voicePrompt: 123 }, { voicePrompt: ' \n ' }, { voicePrompt: '🎙'.repeat(250) + 'x' }, { voicePrompt: '\udc00' },
    ]) await send({ ...offer, ...invalid }, 400);
    assert.deepEqual(starts, []);
    const prompt = '🎙'.repeat(250);
    const selections = [{ voicePrompt: `  ${prompt}\n` }, ...['pearl', 'quartz', 'ripple', 'halo', 'vesper',
      'aabha', 'willow', 'stone', 'gleam', 'meridian', 'beacon', 'delta', 'cinder'].map(voice => ({ voice }))];
    for (const selection of selections) {
      headers['x-voice-call'] = randomUUID();
      connected = Promise.withResolvers();
      stopped = Promise.withResolvers();
      await send({ ...offer, ...selection, apiKey: 'not trusted' }, 200);
      const options = await connected.promise;
      assert.equal(options.voice, selection.voice);
      assert.equal(options.voicePrompt, selection.voicePrompt?.trim());
      assert.equal(options.apiKey, 'sk-synthetic');
      assert.deepEqual(handshakes.at(-1), { op: 'voice', runtime: 'test', history: false });
      assert.deepEqual(await events(), []);
      await send({ ...offer, ...selection }, 409);
      await send({ type: 'stop' }, 200);
      await stopped.promise;
      assert.deepEqual(await events(), [{ type: 'closed' }]);
      await send({ ...offer, ...selection }, 409);
    }
    assert.equal(starts.length, selections.length);
  });

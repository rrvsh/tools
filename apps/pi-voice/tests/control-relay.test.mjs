import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { Server } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const failed = { ok: false, phase: 'failed' };
const inactive = { ok: true, phase: 'complete', active: false };
const offer = { type: 'start', sdp: 'mock offer' };
const stop = { type: 'stop' };
const complete = { ok: true, phase: 'complete' };
const accepted = { ok: true, phase: 'accepted' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isolate(t) {
  const dir = mkdtempSync(join(tmpdir(), 'c.'));
  const root = join(dir, 'pi-voice');
  const path = join(root, 'control.sock');
  const previous = process.env;
  process.env = { ...previous, XDG_RUNTIME_DIR: dir, XDG_STATE_HOME: join(dir, 'state') };
  const bind = Server.prototype.listen;
  let relay;
  t.mock.method(Server.prototype, 'listen', function () {
    relay = this;
    return bind.call(this, 0, '127.0.0.1');
  });
  async function close() {
    if (!relay?.listening) return;
    const closed = once(relay, 'close');
    relay.close();
    relay.closeAllConnections();
    await closed;
  }
  t.after(async () => {
    await close();
    process.env = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  async function launch() {
    await import(`../relay/relay.mjs?${randomUUID()}`);
    if (!relay.listening) await once(relay, 'listening');
    return `http://127.0.0.1:${relay.address().port}`;
  }
  async function local(message) {
    const socket = createConnection(path);
    socket.end(typeof message === 'string' ? message : JSON.stringify(message) + '\n');
    let text = '';
    for await (const chunk of socket) text += chunk;
    assert.equal(text.split('\n').length, 2);
    return JSON.parse(text);
  }
  return { root, path, launch, close, local };
}

test('private socket is exclusive, refuses unsafe paths and only removes its own link', async t => {
  const { root, path, launch, close, local } = isolate(t);
  mkdirSync(root);
  chmodSync(root, 0o755);
  await assert.rejects(launch(), /Unsafe voice directory/);
  chmodSync(root, 0o700);
  writeFileSync(path, 'not a socket');
  await assert.rejects(launch(), /control socket unavailable/);
  assert.equal(readFileSync(path, 'utf8'), 'not a socket');
  unlinkSync(path);
  await launch();
  assert.ok(lstatSync(path).isSocket());
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  await assert.rejects(launch(), /control socket unavailable/);
  assert.deepEqual(await local({ action: 'status' }), inactive);
  await close();
  assert.equal(existsSync(path), false);
  await launch();
  unlinkSync(path);
  writeFileSync(path, 'replacement');
  await close();
  assert.equal(readFileSync(path, 'utf8'), 'replacement');
});

async function fixture(t) {
  const { root, launch, local } = isolate(t);
  const endpoint = await launch();
  const token = 'a'.repeat(32);
  const state = join(process.env.XDG_STATE_HOME, 'pi-voice');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(join(state, 'pair'), token, { mode: 0o600 });
  const targetPath = join(state, 'target');
  function select(target) {
    const temp = join(state, randomUUID());
    writeFileSync(temp, target, { mode: 0o600 });
    renameSync(temp, targetPath);
  }
  async function listen(target) {
    const directory = target ? join(root, target) : root;
    if (target) mkdirSync(directory, { mode: 0o700 });
    const sockets = [];
    const agent = createServer(socket => {
      sockets.push(socket);
      createInterface({ input: socket }).on('line', line => {
        const message = JSON.parse(line);
        if (message.type === 'stop') return socket.end();
        assert.equal(message.type, 'start');
        assert.equal(message.controlId, undefined);
        assert.equal(message.target, undefined);
        socket.write('{"type":"answer","sdp":"mock answer"}\n');
      });
    });
    agent.listen(join(directory, 'agent.sock'));
    await once(agent, 'listening');
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      agent.close();
    });
    return sockets;
  }
  const agents = await listen();
  async function http(call, message, status = 200, bearer = token) {
    const res = await fetch(endpoint + (message ? '/send' : '/events'), {
      method: message ? 'POST' : 'GET', headers: { authorization: `Bearer ${bearer}`, 'x-voice-call': call },
      body: JSON.stringify(message), signal: AbortSignal.timeout(1500),
    });
    assert.equal(res.status, status);
    return res.json();
  }
  async function poll(call, type) {
    for (let i = 0; i < 100; i++) {
      const events = await http(call);
      if (events.length) {
        assert.equal(events.length, 1);
        assert.equal(events[0].type, type);
        return events[0];
      }
      await delay(5);
    }
    assert.fail(`Expected ${type}`);
  }
  const result = (call, id, fields, ...options) => http(call, { type: 'controlResult', id, ...fields }, ...options);
  const call = randomUUID();
  await http(call, offer);
  await poll(call, 'answer');
  return { local, http, poll, result, call, agents, root, targetPath, select, listen };
}

test('only fresh calls follow the selected thread; status, controls and voice redials stay with the owner',
  { timeout: 10000 }, async t => {
    const { local, http, poll, result, call, agents, select, listen } = await fixture(t);
    const first = 'b'.repeat(32), second = 'c'.repeat(32);
    const firstAgents = await listen(first), secondAgents = await listen(second);
    let current = call;
    for (const [owner, next, sockets] of [[undefined, first, agents], [first, second, firstAgents]]) {
      select(next);
      for (const target of [undefined, first, second].filter(target => target !== owner)) {
        for (const action of ['status', 'mute', 'unmute', 'end', 'voice']) {
          const command = action === 'voice' ? { action, voice: 'halo' } : { action };
          assert.deepEqual(await local({ ...command, target }), failed);
        }
      }
      assert.deepEqual(await http(current), []);
      const reply = local({ action: 'voice', target: owner, voice: 'halo' });
      const event = await poll(current, 'control');
      assert.deepEqual(event, { type: 'control', id: event.id, action: 'voice', voice: 'halo' });
      await result(current, event.id, accepted);
      await http(current, stop);
      const redial = randomUUID();
      await http(redial, { ...offer, voice: 'halo', controlId: event.id });
      await poll(redial, 'answer');
      assert.equal(sockets.length, 2);
      const fields = { ...complete, voice: 'halo', muted: false };
      await result(redial, event.id, fields);
      assert.deepEqual(await reply, { ...fields, active: true });
      assert.deepEqual(await local({ action: 'status', target: next }), failed);
      const status = local({ action: 'status', target: owner });
      const check = await poll(redial, 'control');
      assert.deepEqual(check, { type: 'control', id: check.id, action: 'status' });
      await result(redial, check.id, fields);
      assert.deepEqual(await status, { ...fields, active: true });
      await http(redial, stop);
      current = randomUUID();
      // The phone cannot override the local choice of thread.
      await http(current, { ...offer, target: owner });
      await poll(current, 'answer');
    }
    assert.equal(secondAgents.length, 1);
    assert.deepEqual(await local({ action: 'status', target: first }), failed);
    await http(current, stop);
    assert.deepEqual(await local({ action: 'status', target: second }), inactive);
  });

test('only a missing target selects legacy; unsafe or unavailable routes fail without fallback',
  { timeout: 10000 }, async t => {
    const { local, http, poll, call, agents, root, targetPath, select, listen } = await fixture(t);
    await http(call, stop);
    const target = 'd'.repeat(32);
    const sockets = await listen(target);
    const rejected = async () => assert.deepEqual(await http(randomUUID(), offer, 503), {});
    chmodSync(dirname(targetPath), 0o755);
    await rejected();
    chmodSync(dirname(targetPath), 0o700);
    for (const invalid of ['', target.toUpperCase(), target.slice(1), target + '0', target + '\n', '../' + target]) {
      select(invalid);
      await rejected();
      assert.deepEqual(await local({ action: 'status', target: invalid }), failed);
    }
    for (const invalid of [null, [target], {}]) assert.deepEqual(await local({ action: 'status', target: invalid }), failed);
    select(target);
    chmodSync(targetPath, 0o644);
    await rejected();
    unlinkSync(targetPath);
    symlinkSync('missing', targetPath);
    await rejected();
    unlinkSync(targetPath);
    mkdirSync(targetPath, { mode: 0o700 });
    await rejected();
    rmSync(targetPath, { recursive: true });
    select('e'.repeat(32));
    await rejected();
    select(target);
    const directory = join(root, target);
    chmodSync(directory, 0o755);
    await rejected();
    chmodSync(directory, 0o700);
    unlinkSync(join(directory, 'agent.sock'));
    symlinkSync(join(root, 'agent.sock'), join(directory, 'agent.sock'));
    await rejected();
    assert.equal(sockets.length, 0);
    unlinkSync(targetPath);
    const legacy = randomUUID();
    await http(legacy, offer);
    await poll(legacy, 'answer');
    assert.equal(agents.length, 2);
    await http(legacy, stop);
  });

test('a missing owner on redial fails the pending control instead of transferring to the new selection',
  { timeout: 10000 }, async t => {
    const { local, http, poll, result, call, root, select, listen } = await fixture(t);
    const target = 'f'.repeat(32);
    const sockets = await listen(target);
    const reply = local({ action: 'voice', voice: 'halo' });
    const { id } = await poll(call, 'control');
    await result(call, id, accepted);
    await http(call, stop);
    select(target);
    unlinkSync(join(root, 'agent.sock'));
    await http(randomUUID(), { ...offer, voice: 'halo', controlId: id }, 503);
    assert.deepEqual(await reply, failed);
    assert.equal(sockets.length, 0);
    const fresh = randomUUID();
    await http(fresh, offer);
    await poll(fresh, 'answer');
    assert.equal(sockets.length, 1);
    await http(fresh, stop);
  });

test('Pi control client sees the authenticated Android result, never a custom voice description',
  { timeout: 10000 }, async t => {
    const { http, poll, result, call } = await fixture(t);
    // Simulate the interactive extension role only inside the isolated test environment.
    process.env.ZMX_SESSION = 'tools-voice';
    delete process.env.PI_SUBAGENT_CHILD;
    const { control } = await import('../../../pi/extensions/pi-voice/control.cjs');
    const voicePrompt = 'A warm and soft adult voice';
    const reply = control({ action: 'voice', voicePrompt });
    const event = await poll(call, 'control');
    assert.equal(event.voicePrompt, voicePrompt);
    await result(call, event.id, accepted);
    await http(call, stop);
    const next = randomUUID();
    await http(next, { ...offer, voicePrompt, controlId: event.id });
    await poll(next, 'answer');
    const fields = { ...complete, voice: 'custom', muted: true };
    await result(next, event.id, fields);
    assert.deepEqual(await reply, { ...fields, active: true });
    await http(next, stop);
    assert.deepEqual(await control({ action: 'status' }), inactive);
  });

test('controls are validated, serialized, delivered once and answered by the authenticated current call',
  { timeout: 10000 }, async t => {
    const { local, http, poll, result, call } = await fixture(t);
    for (const invalid of [
      'garbage\n', '{"action":"status"}', '{"action":"mute"}\n{}\n', 'x'.repeat(4097), null,
      { action: 'start' }, { action: 'mute', voice: 'halo' }, { action: 'status', extra: true },
      { action: 'voice' }, { action: 'voice', voice: 'unknown' }, { action: 'voice', voice: 'default', voicePrompt: 'both' },
      { action: 'voice', voicePrompt: ' ' }, { action: 'voice', voicePrompt: 'x'.repeat(501) },
      { action: 'voice', voicePrompt: '\ud800' },
    ]) assert.deepEqual(await local(invalid), failed);
    assert.deepEqual(await http(call), []);
    for (const action of ['mute', 'status', 'unmute']) {
      const reply = local({ action });
      const other = randomUUID();
      assert.deepEqual(await http(other), []);
      await http(call, undefined, 401, 'wrong');
      const event = await poll(call, 'control');
      const { id } = event;
      assert.match(id, uuid);
      assert.deepEqual(event, { type: 'control', id, action });
      assert.deepEqual(await http(call), []);
      assert.deepEqual(await local({ action: 'end' }), failed);
      const fields = { ...complete, muted: action !== 'unmute', voice: 'default' };
      await result(other, id, fields, 409);
      await result(call, id, fields, 401, 'wrong');
      await result(call, randomUUID(), fields, 409);
      await result(call, id, accepted, 409);
      await result(call, id, { ...fields, voice: 'private description' }, 400);
      await result(call, id, { ...fields, ok: false }, 400);
      await result(call, id, { ...fields, muted: 'false' }, 400);
      await result(call, id, { ...fields, voicePrompt: 'private description' }, 400);
      if (action === 'mute') await result(call, id, { ...fields, muted: false }, 409);
      await result(call, id, fields);
      assert.deepEqual(await reply, { ...fields, active: true });
      await result(call, id, fields, 409);
    }
    const end = local({ action: 'end' });
    const { id } = await poll(call, 'control');
    await result(call, id, complete, 409);
    await result(call, id, accepted);
    assert.deepEqual(await end, accepted);
    assert.deepEqual(await local({ action: 'unmute' }), failed);
    await http(call, stop);
    assert.deepEqual(await local({ action: 'status' }), inactive);
    assert.deepEqual(await local({ action: 'mute' }), failed);
  });

test('only a correlated, connected replacement or the identical connected selection completes a voice change',
  { timeout: 10000 }, async t => {
    const { local, http, poll, result, call } = await fixture(t);
    let current = call;
    for (const selection of [{ voice: 'halo' }, { voicePrompt: 'private description' }, { voice: 'default' }]) {
      const expected = selection.voice === 'default' ? {} : selection;
      const voice = selection.voice ?? 'custom';
      const request = { action: 'voice', ...selection };
      const reply = local(request);
      let resolved = false;
      reply.then(() => { resolved = true; });
      const event = await poll(current, 'control');
      const { id } = event;
      assert.deepEqual(event, { type: 'control', id, action: 'voice', ...expected });
      const next = randomUUID();
      const start = { ...offer, controlId: id, ...expected };
      await result(current, id, complete, 409);
      await result(current, id, accepted);
      await result(current, id, accepted, 409);
      await http(next, start, 409);
      await http(current, stop);
      assert.deepEqual(await http(current), [{ type: 'closed' }]);
      await http(next, offer, 409);
      await http(next, { ...start, controlId: randomUUID() }, 409);
      await http(next, { ...offer, controlId: id, voice: 'cinder' }, 409);
      await http(next, start);
      await result(next, id, complete, 409);
      await poll(next, 'answer');
      await result(current, id, complete, 409);
      await result(next, id, { ...complete, voice: 'cinder' }, 409);
      assert.equal(resolved, false);
      const fields = { ...complete, muted: true, voice };
      await result(next, id, fields);
      assert.deepEqual(await reply, { ...fields, active: true });
      current = next;
      const identical = local(request);
      const same = await poll(current, 'control');
      await result(current, same.id, fields);
      assert.deepEqual(await identical, { ...fields, active: true });
    }
    await http(current, stop);
  });

test('expiry, Android failure and agent loss fail closed without replaying commands or dropping unsupported calls',
  { timeout: 10000 }, async t => {
    const { local, http, poll, result, call, agents } = await fixture(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ignored = local({ action: 'mute' });
    const event = await poll(call, 'control');
    t.mock.timers.tick(10_000);
    assert.deepEqual(await ignored, failed);
    await result(call, event.id, { ...complete, muted: true }, 409);
    assert.deepEqual(await http(call), []);
    for (const selection of [{ voice: 'halo' }, { voicePrompt: 'private description' }]) {
      const stalled = local({ action: 'voice', ...selection });
      const event = await poll(call, 'control');
      await result(call, event.id, accepted);
      t.mock.timers.tick(selection.voice ? 45_000 : 105_000);
      assert.deepEqual(await stalled, failed);
      await result(call, event.id, complete, 409);
    }
    t.mock.timers.reset();
    const rejected = local({ action: 'voice', voice: 'halo' });
    const { id } = await poll(call, 'control');
    await result(call, id, failed);
    assert.deepEqual(await rejected, failed);
    const switching = local({ action: 'voice', voice: 'halo' });
    const change = await poll(call, 'control');
    await result(call, change.id, accepted);
    agents[0].destroy();
    assert.deepEqual(await switching, failed);
    await http(randomUUID(), { ...offer, voice: 'halo', controlId: change.id }, 409);
    assert.deepEqual(await local({ action: 'status' }), inactive);
  });

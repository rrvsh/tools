import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { connect } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

// The extension's renderer is provided by Pi, not by the standalone Node test.
registerHooks({
  resolve(name, context, next) {
    if (name === '@earendil-works/pi-tui') return { shortCircuit: true, url: 'data:text/javascript,export class Text {}' };
    return next(name, context);
  },
});
const { default: extension } = await import('./index.ts');

function session(id = 'test') {
  const handlers = {};
  const warnings = [];
  extension({
    registerMessageRenderer() {},
    registerTool(tool) { handlers.tool = tool; },
    on(name, handler) { handlers[name] = handler; },
  });
  return {
    warnings, handlers,
    start: () => handlers.session_start?.({}, {
      mode: 'tui', hasUI: true, sessionManager: { getSessionId: () => id },
      ui: { notify: text => warnings.push(text) },
    }),
    stop: () => handlers.session_shutdown?.(),
  };
}

async function identify(path) {
  const socket = connect(path);
  socket.write('{"op":"identify"}\n');
  let response = '';
  for await (const data of socket) response += data;
  return JSON.parse(response).runtime;
}

test('only the owning tools-voice TUI can publish and remove the mobile socket', async t => {
  const dir = mkdtempSync(join(process.cwd(), 'voice.'));
  process.env.XDG_RUNTIME_DIR = dir;
  process.env.ZMX_SESSION = 'tools-voice';
  process.env.PI_SUBAGENT_CHILD = '1';
  const root = join(dir, 'pi-voice');
  const pi = join(root, 'pi.sock');
  const mobile = join(root, 'agent.sock');
  const child = session();
  child.start();
  assert.equal(child.handlers.tool, undefined);
  assert.equal(existsSync(root), false);
  delete process.env.PI_SUBAGENT_CHILD;
  process.env.ZMX_SESSION = 'other';
  assert.equal(session().handlers.tool, undefined);
  process.env.ZMX_SESSION = 'tools-voice';
  const owner = session(), second = session();
  assert.equal(owner.handlers.tool.name, 'voice_control');
  t.after(() => {
    second.stop();
    owner.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  owner.start();
  await setImmediate();
  assert.deepEqual(owner.warnings, []);
  assert.equal(lstatSync(root).mode & 0o777, 0o700);
  const runtime = await identify(pi);
  const inode = lstatSync(mobile).ino;
  second.start();
  await setImmediate();
  assert.equal(second.warnings.length, 1);
  await assert.rejects(second.handlers.tool.execute('id', { action: 'status' }, undefined, undefined,
    { mode: 'tui', hasUI: true }), /unavailable/);
  second.stop();
  assert.equal(await identify(pi), runtime);
  assert.equal(lstatSync(mobile).ino, inode);
  owner.stop();
  assert.equal(existsSync(mobile), false);
  assert.equal(existsSync(pi), false);
  second.start();
  await setImmediate();
  assert.notEqual(await identify(pi), runtime);
  assert.ok(lstatSync(mobile).isSocket());
});

test('Wetware publishes only for the matching writer and isolates concurrent sessions', async t => {
  const root = mkdtempSync('/tmp/voice.');
  process.env.XDG_RUNTIME_DIR = root;
  delete process.env.PI_SUBAGENT_CHILD;
  const owners = [];
  t.after(() => {
    for (const owner of owners) owner.stop();
    rmSync(root, { recursive:true, force:true });
  });
  for (const id of ['a'.repeat(32), 'b'.repeat(32)]) {
    process.env.ZMX_SESSION = 'ww-' + id;
    delete process.env.WW_EXPECT;
    assert.equal(session(id).handlers.tool, undefined);
    process.env.WW_EXPECT = id;
    session('wrong').start();
    const dir = join(root, 'pi-voice', id);
    assert.equal(existsSync(dir), false);
    const owner = session(id);
    owners.push(owner);
    owner.start();
    await setImmediate();
    assert.ok(lstatSync(join(dir, 'agent.sock')).isSocket());
    assert.deepEqual(owner.warnings, []);
  }
  assert.ok(!existsSync(join(root, 'pi-voice', 'agent.sock')));
  owners[0].stop();
  assert.ok(await identify(join(root, 'pi-voice', 'b'.repeat(32), 'pi.sock')));
});

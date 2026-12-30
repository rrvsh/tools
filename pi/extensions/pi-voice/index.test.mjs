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

function session() {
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
      mode: 'tui', hasUI: true, sessionManager: { getSessionId: () => 'test' },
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

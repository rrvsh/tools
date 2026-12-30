import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection, createServer as createSocketServer } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const state = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
if (!isAbsolute(state)) throw new Error('Absolute state directory required');
const runtime = process.env.XDG_RUNTIME_DIR;
if (!runtime || !isAbsolute(runtime)) throw new Error('XDG_RUNTIME_DIR required');
const directory = join(runtime, 'pi-voice');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const eventTypes = new Set(['answer', 'status', 'reply', 'transcript', 'error', 'closed']);
const maxFrame = 128 * 1024;
// The relay is deployed as a standalone file. Match the Live bundle's English allowlist.
const voices = new Set(['pearl', 'quartz', 'ripple', 'halo', 'vesper', 'aabha', 'willow',
  'stone', 'gleam', 'meridian', 'beacon', 'delta', 'cinder']);
const calls = new Map();
const failed = { ok: false, phase: 'failed' };
let active, control;

function validSelection(voice, voicePrompt) {
  if (voice !== undefined) return voices.has(voice) && voicePrompt === undefined;
  return voicePrompt === undefined || (typeof voicePrompt === 'string' && voicePrompt.isWellFormed() &&
    voicePrompt.trim().length > 0 && voicePrompt.trim().length <= 500);
}

function sameSelection({ voice, voicePrompt }, other) {
  return voice === other.voice && voicePrompt === other.voicePrompt;
}

function settle(result = failed) {
  const pending = control;
  control = undefined;
  clearTimeout(pending.timer);
  pending.reply(result);
}

function requestControl(message, reply) {
  if (!message || Object.keys(message).some(key => !['action', 'voice', 'voicePrompt'].includes(key))) return reply(failed);
  const { action, voicePrompt } = message;
  const voice = message.voice === 'default' ? undefined : message.voice;
  if (action === 'voice') {
    if ((message.voice === undefined) === (voicePrompt === undefined) || !validSelection(voice, voicePrompt)) return reply(failed);
  } else if (!['mute', 'unmute', 'end', 'status'].includes(action) || message.voice !== undefined || voicePrompt !== undefined) {
    return reply(failed);
  }
  // A switch owns the slot even between calls. Never enqueue a second action for its successor.
  if (control || active?.endingUntil > performance.now()) return reply(failed);
  if (!active) return reply(action === 'status' ? { ok: true, phase: 'complete', active: false } : failed);
  const event = { type: 'control', id: randomUUID(), action, voice, voicePrompt: voicePrompt?.trim() };
  // Don't invite a disconnect if the retained-call limit would prevent the replacement.
  if (action === 'voice' && !sameSelection(active, event) && calls.size >= 16) return reply(failed);
  control = { event, call: active, stage: 'queued', reply, started: performance.now(), timer: setTimeout(settle, 10_000) };
}

function controlResult(id, message) {
  const { ok, phase, muted, voice } = message;
  if (Object.keys(message).some(key => !['type', 'id', 'ok', 'phase', 'muted', 'voice'].includes(key)) ||
      typeof message.id !== 'string' || !uuid.test(message.id) || typeof ok !== 'boolean' ||
      !['accepted', 'complete', 'failed'].includes(phase) || ok === (phase === 'failed') ||
      (muted !== undefined && typeof muted !== 'boolean') ||
      (voice !== undefined && !voices.has(voice) && voice !== 'custom' && voice !== 'default')) return 400;
  if (!control || !active || active.id !== id || control.call !== active || control.event.id !== message.id ||
      control.stage === 'queued') return 409;
  const { event, stage } = control;
  if (!ok) {
    settle();
  } else if (phase === 'accepted') {
    if (stage !== 'delivered' || !['voice', 'end'].includes(event.action)) return 409;
    if (event.action === 'end') {
      // The phone waits for this HTTP acknowledgement before stopping; it may never arrive.
      active.endingUntil = performance.now() + 10_000;
      settle({ ok, phase });
    } else {
      // Acceptance precedes Android's stop. Only its correlated replacement can complete the switch.
      control.stage = 'accepted';
      clearTimeout(control.timer);
      const budget = event.voicePrompt ? 105_000 : 45_000;
      control.timer = setTimeout(settle, budget - (performance.now() - control.started));
    }
  } else {
    const selected = active.voice ?? (active.voicePrompt ? 'custom' : 'default');
    if (event.action === 'end' || stage === 'accepted' || (voice !== undefined && voice !== selected)) return 409;
    if (event.action === 'voice') {
      // Android may confirm an already-connected, identical selection without redialling.
      if (!active.answerSent || !sameSelection(active, event)) return 409;
    } else if (muted === undefined || (event.action !== 'status' && muted !== (event.action === 'mute'))) {
      return 409;
    }
    settle({ ok, phase, active: true, muted, voice: selected });
  }
  return 200;
}

function receiveControl(socket) {
  const call = active;
  let buffer = Buffer.alloc(0);
  let submitted = false, answered = false;
  const deadline = setTimeout(() => reply(failed), 3000);
  function reply(result) {
    if (answered) return;
    answered = true;
    clearTimeout(deadline);
    socket.end(JSON.stringify(result) + '\n');
    socket.destroySoon();
  }
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    clearTimeout(deadline);
    if (control?.reply === reply && control.stage === 'queued') settle();
  });
  socket.on('end', () => { if (!submitted) reply(failed); });
  socket.on('data', chunk => {
    if (answered || submitted) return;
    if (buffer.length + chunk.length > 4096) return reply(failed);
    buffer = Buffer.concat([buffer, chunk]);
    const newline = buffer.indexOf(10);
    if (newline < 0) return;
    if (newline !== buffer.length - 1 || call !== active) return reply(failed);
    submitted = true;
    clearTimeout(deadline);
    socket.pause();
    let message;
    try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer)); }
    catch { return reply(failed); }
    requestControl(message, reply);
  });
}

function authorized(header) {
  if (!/^Bearer [0-9a-f]{32}$/.test(header)) return false;
  let fd;
  try {
    // Check the opened file, not a pathname that could change before the read.
    fd = openSync(join(state, 'pi-voice', 'pair'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) return false;
    const bytes = Buffer.alloc(35);
    const token = bytes.toString('latin1', 0, readSync(fd, bytes)).replace(/\r?\n$/, '');
    return /^[0-9a-f]{32}$/.test(token) && timingSafeEqual(Buffer.from(token), Buffer.from(header.slice(7)));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function finish(call, terminal, stop = false) {
  if (active !== call) return;
  active = undefined;
  if (control?.call === call) settle();
  clearTimeout(call.lease);
  // Reserve room for a terminal event even when the ordinary queue is full.
  call.queue.push(terminal);
  if (stop) {
    // A peer that stops reading must not keep a draining socket alive forever.
    const deadline = setTimeout(() => call.socket.destroy(), 1000);
    call.socket.once('close', () => clearTimeout(deadline));
    call.socket.end('{"type":"stop"}\n');
    call.socket.destroySoon();
  } else {
    call.socket.destroy();
  }
  // The next poll can arrive after EOF or after another call has started.
  setTimeout(() => calls.delete(call.id), 60_000).unref();
}

function stop(call) {
  finish(call, '{"type":"closed"}', true);
}

function start(id, sdp, voice, voicePrompt) {
  const socket = createConnection(join(directory, 'agent.sock'));
  const call = { id, socket, voice, voicePrompt, queue: [], bytes: 0 };
  calls.set(id, call);
  active = call;
  call.lease = setTimeout(() => stop(call), 15_000);
  let pending = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    if (active !== call) return;
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const size = Buffer.byteLength(line);
      if (size > maxFrame) return stop(call);
      let event;
      try { event = JSON.parse(line); } catch { return stop(call); }
      if (!eventTypes.has(event?.type)) return stop(call);
      if (event.type === 'error' || event.type === 'closed') return finish(call, line);
      if (call.queue.length >= 256 || call.bytes + size > 512 * 1024) return stop(call);
      if (event.type === 'answer') call.answerReady = true;
      call.queue.push(line);
      call.bytes += size;
    }
    if (Buffer.byteLength(pending) > maxFrame) stop(call);
  });
  socket.on('error', () => finish(call, '{"type":"error","text":"Voice agent unavailable."}'));
  socket.on('close', () => finish(call, '{"type":"closed"}'));
  socket.write(JSON.stringify({ type: 'start', sdp, voice, voicePrompt }) + '\n');
}

function respond(res, status, body = '{}') {
  res.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    ...(status >= 400 && { Connection: 'close' }),
  });
  res.end(body);
}

const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5000 }, async (req, res) => {
  const headers = req.headersDistinct;
  if (headers.origin) return respond(res, 403);
  if (headers.authorization?.length !== 1 || !authorized(headers.authorization[0])) return respond(res, 401);
  const id = headers['x-voice-call']?.[0].toLowerCase();
  if (!uuid.test(id) || headers['x-voice-call'].length !== 1) return respond(res, 400);

  if (req.method === 'GET' && req.url === '/events') {
    if (headers['transfer-encoding'] || Number(req.headers['content-length'] || 0)) return respond(res, 400);
    const call = calls.get(id);
    if (!call) return respond(res, 200, '[]');
    if (active === call) {
      call.lease.refresh();
      if (call.answerReady) call.answerSent = true;
      // Keep the expiring command out of retained event history and deliver it only once.
      if (control?.call === call && control.stage === 'queued') {
        call.queue.push(JSON.stringify(control.event));
        control.stage = 'delivered';
      }
    }
    const body = '[' + call.queue.join(',') + ']';
    call.queue.length = call.bytes = 0;
    return respond(res, 200, body);
  }
  if (req.method !== 'POST' || req.url !== '/send') return respond(res, 404);
  if (Number(req.headers['content-length']) > maxFrame) return respond(res, 413);
  let message;
  try {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > maxFrame) return respond(res, 413);
      chunks.push(chunk);
    }
    message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return respond(res, 400);
  }
  if (message?.type === 'controlResult') return respond(res, controlResult(id, message));
  if (message?.type === 'stop') {
    if (active?.id === id) {
      // Only an explicit stop, not a lease expiry or agent EOF, transfers ownership.
      if (control?.stage === 'accepted') {
        control.stage = 'starting';
        control.previousId = active.id;
        control.call = undefined;
      }
      stop(active);
    }
  } else if (message?.type === 'start' && typeof message.sdp === 'string' && message.sdp.trim()) {
    const { voice, voicePrompt, controlId } = message;
    if (!validSelection(voice, voicePrompt) ||
        (controlId !== undefined && (typeof controlId !== 'string' || !uuid.test(controlId)))) return respond(res, 400);
    if (active || calls.has(id)) return respond(res, 409);
    if (controlId !== undefined || control) {
      if (control?.stage !== 'starting' || id === control.previousId || controlId !== control.event.id ||
          !sameSelection({ voice, voicePrompt: voicePrompt?.trim() }, control.event)) return respond(res, 409);
    }
    if (calls.size >= 16) return respond(res, 429);
    start(id, message.sdp, voice, voicePrompt?.trim());
    if (control) {
      control.call = active;
      control.stage = 'connecting';
    }
  } else {
    return respond(res, 400);
  }
  respond(res, 200);
});
// The byte limit still applies; never silently truncate a trailing Origin header.
server.maxHeadersCount = 0;
server.maxConnections = 32;
server.setTimeout(10_000);

function privateDirectory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('Unsafe voice directory');
}

privateDirectory(runtime);
mkdirSync(directory, { recursive: true, mode: 0o700 });
privateDirectory(directory);
const path = join(directory, 'control.sock');
if (Buffer.byteLength(path) > 107) throw Error('Voice socket path too long');
const controls = createSocketServer({ allowHalfOpen: true }, receiveControl);
controls.maxConnections = 16;
// Node unlinks its bind path unconditionally on close. Publish with an exclusive hard link
// so neither startup nor shutdown can remove another relay's control socket.
const bound = join(directory, randomBytes(6).toString('hex'));
const mask = process.umask(0o177);
try { controls.listen(bound); } finally { process.umask(mask); }
await once(controls, 'listening');
const owned = lstatSync(bound);
try {
  if (!owned.isSocket() || owned.uid !== process.getuid()) throw Error();
  chmodSync(bound, 0o600);
  linkSync(bound, path);
} catch {
  controls.close();
  throw Error('Voice control socket unavailable');
}
function closeControls() {
  if (!controls.listening) return;
  if (control) settle();
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current?.dev === owned.dev && current.ino === owned.ino) unlinkSync(path);
  controls.close();
}
function shutdown() { process.exit(0); }
process.once('exit', closeControls);
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
server.once('close', () => {
  process.off('exit', closeControls);
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  closeControls();
});
server.listen(18455, '127.0.0.1');

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { createConnection, createServer as createSocketServer } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const state = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
if (!isAbsolute(state)) throw new Error('Absolute state directory required');
const runtime = process.env.XDG_RUNTIME_DIR;
if (!runtime || !isAbsolute(runtime)) throw new Error('XDG_RUNTIME_DIR required');
const directory = join(runtime, 'pi-voice');
const hexId = /^[0-9a-f]{32}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const eventTypes = new Set(['answer', 'status', 'reply', 'transcript', 'error', 'closed']);
const maxFrame = 128 * 1024;
// The relay is deployed as a standalone file. Match the Live bundle's English allowlist.
const voices = new Set(['pearl', 'quartz', 'ripple', 'halo', 'vesper', 'aabha', 'willow',
  'stone', 'gleam', 'meridian', 'beacon', 'delta', 'cinder']);
const calls = new Map();
const failed = { ok: false, phase: 'failed' };
let active, control, validating;
// A hang-up can beat the offer over separate HTTP connections.
const cancelled = new Set();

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
  if (!message || Object.keys(message).some(key => !['action', 'voice', 'voicePrompt', 'target'].includes(key))) return reply(failed);
  const { action, voicePrompt, target } = message;
  if (target !== undefined && (typeof target !== 'string' || !hexId.test(target))) return reply(failed);
  const voice = message.voice === 'default' ? undefined : message.voice;
  if (action === 'voice') {
    if ((message.voice === undefined) === (voicePrompt === undefined) || !validSelection(voice, voicePrompt)) return reply(failed);
  } else if (!['mute', 'unmute', 'end', 'status'].includes(action) || message.voice !== undefined || voicePrompt !== undefined) {
    return reply(failed);
  }
  // A switch owns the slot even between calls. Never enqueue a second action for its successor.
  if (control || active?.endingUntil > performance.now()) return reply(failed);
  if (!active) return reply(action === 'status' ? { ok: true, phase: 'complete', active: false } : failed);
  if (target !== active.target) return reply(failed);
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

function readStateFile(name) {
  const root = join(state, 'pi-voice');
  // Only an absent selector in a private state directory means legacy routing.
  if (name === 'target') privateDirectory(root);
  let fd;
  try {
    // A concurrent rename must not change the file between validation and reading.
    fd = openSync(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (name === 'target' && error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('Unsafe voice state');
    const bytes = Buffer.alloc(35);
    const length = readSync(fd, bytes);
    if (length !== stat.size) throw Error('Invalid voice state');
    const text = bytes.toString('latin1', 0, length);
    const value = name === 'pair' ? text.replace(/\r?\n$/, '') : text;
    if (!hexId.test(value)) throw Error('Invalid voice state');
    return value;
  } finally {
    closeSync(fd);
  }
}

function authorized(header) {
  if (!/^Bearer [0-9a-f]{32}$/.test(header)) return false;
  try {
    return timingSafeEqual(Buffer.from(readStateFile('pair')), Buffer.from(header.slice(7)));
  } catch {
    return false;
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

function start(id, sdp, voice, voicePrompt, device, selected, wetwareRuntime) {
  let target, socket;
  try {
    // A voice switch belongs to the original thread, even when that was the legacy route.
    target = control ? control.target : device ? selected : readStateFile('target');
    const root = target === undefined ? directory : join(directory, target);
    privateDirectory(root);
    const path = join(root, 'agent.sock');
    const agent = lstatSync(path);
    if (Buffer.byteLength(path) > 107 || !agent.isSocket() || agent.uid !== process.getuid()) throw Error();
    socket = createConnection(path);
  } catch {
    if (control) settle();
    return false;
  }
  const call = { id, socket, target, device, wetwareRuntime, voice, voicePrompt, queue: [], bytes: 0 };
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
  socket.write(JSON.stringify({ type: device ? 'webStart' : 'start', sdp, voice, voicePrompt, wetwareRuntime }) + '\n');
  return true;
}

function respond(res, status, body = '{}') {
  res.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    ...(status >= 400 && { Connection: 'close' }),
  });
  res.end(body);
}

const webOrigin = 'https://nemesis.tail26e972.ts.net:8452';
const voiceOrigin = 'https://nemesis.tail26e972.ts.net:8455';
// Serve replaces X-Forwarded-For from the authenticated peer. Never trust TCP headers.
const devices = new Map([
  ['100.73.47.28', 'perseus'], ['fd7a:115c:a1e0::fd01:2f1c', 'perseus'],
  ['100.98.114.23', 'nemesis'], ['fd7a:115c:a1e0::9e3a:7217', 'nemesis'],
]);
const keyRoot = join(state, 'pi-voice');
const configured = () => [directory, keyRoot].some(root =>
  lstatSync(join(root, 'openai'), {throwIfNoEntry:false}) !== undefined);

const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5000 }, async (req, res) => {
  const headers = req.headersDistinct;
  const setup = req.url === '/setup' || req.url === '/setup.js';
  const web = req.url.startsWith('/web/');
  let device;
  if (web || setup) {
    const from = headers['x-forwarded-for'];
    device = from?.length === 1 && devices.get(from[0]);
    if (!serve || req.socket.remoteAddress || !device || headers.authorization ||
        headers['x-forwarded-host']?.join() !== new URL(voiceOrigin).host ||
        headers['x-forwarded-proto']?.join() !== 'https') return respond(res, 403);
    if (setup) {
      if (req.method === 'GET') {
        const script = req.url === '/setup.js';
        res.writeHead(200, {
          'Content-Type': script ? 'text/javascript' : 'text/html; charset=utf-8',
          'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer',
          'Cross-Origin-Opener-Policy':'same-origin', 'X-Content-Type-Options':'nosniff',
          'Content-Security-Policy':"default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        });
        return res.end(script ? setupJs : setupHtml);
      }
      if (req.url !== '/setup' || req.method !== 'POST' || headers.origin?.join() !== voiceOrigin ||
          headers['content-type']?.join() !== 'application/json') return respond(res, 403);
    } else {
      if (headers.origin?.join() !== webOrigin) return respond(res, 403);
      res.setHeader('Access-Control-Allow-Origin', webOrigin);
      res.setHeader('Vary','Origin');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Headers','Content-Type, X-Voice-Call');
        res.setHeader('Access-Control-Allow-Methods','GET, POST');
        return respond(res, 204);
      }
      if (req.method === 'POST' && headers['content-type']?.join() !== 'application/json') return respond(res, 403);
    }
  } else {
    if (headers.origin) return respond(res, 403);
    if (headers.authorization?.length !== 1 || !authorized(headers.authorization[0])) return respond(res, 401);
  }
  const id = headers['x-voice-call']?.[0].toLowerCase();
  if (!setup && (!uuid.test(id) || headers['x-voice-call'].length !== 1)) return respond(res, 400);
  if (web && req.method === 'GET' && req.url === '/web/status') {
    try { return respond(res, 200, JSON.stringify({configured:configured()})); }
    catch { return respond(res, 503); }
  }
  const route = web ? req.url.slice(4) : req.url;

  if (req.method === 'GET' && route === '/events') {
    if (headers['transfer-encoding'] || Number(req.headers['content-length'] || 0)) return respond(res, 400);
    const call = calls.get(id);
    if (!call || call.device !== device) return respond(res, 200, '[]');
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
  if (req.method !== 'POST' || (!setup && route !== '/send')) return respond(res, 404);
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
  if (setup) {
    if (typeof message?.key !== 'string' || !/^sk-[!-~]{16,4093}$/.test(message.key)) return respond(res, 400);
    const tmp = join(keyRoot, randomUUID());
    try {
      mkdirSync(keyRoot, {recursive:true,mode:0o700});
      privateDirectory(keyRoot);
      if (configured()) return respond(res, 409);
      writeFileSync(tmp, message.key, {flag:'wx',mode:0o600});
      try { linkSync(tmp, join(keyRoot, 'openai')); } finally { unlinkSync(tmp); }
      return respond(res, 201);
    } catch { return respond(res, 503); }
  }
  if (calls.has(id) && calls.get(id).device !== device) return respond(res, 403);
  if (message?.type === 'controlResult') return respond(res, controlResult(id, message));
  if (message?.type === 'stop') {
    if (web && !calls.has(id)) {
      const key = device + ':' + id;
      if (!cancelled.has(key)) {
        if (cancelled.size >= 256) return respond(res, 429);
        cancelled.add(key);
        setTimeout(() => cancelled.delete(key), 60_000).unref();
      }
    }
    if (active?.id === id) {
      // Only an explicit stop, not a lease expiry or agent EOF, transfers ownership.
      if (control?.stage === 'accepted') {
        control.stage = 'starting';
        control.previousId = active.id;
        control.target = active.target;
        control.device = active.device;
        control.wetwareRuntime = active.wetwareRuntime;
        control.call = undefined;
      }
      stop(active);
    }
  } else if (message?.type === 'start' && typeof message.sdp === 'string' && message.sdp.trim()) {
    const { voice, voicePrompt, controlId } = message;
    if (!validSelection(voice, voicePrompt) ||
        (controlId !== undefined && (typeof controlId !== 'string' || !uuid.test(controlId)))) return respond(res, 400);
    if (active || validating || calls.has(id)) return respond(res, 409);
    if (web) {
      const key = device + ':' + id;
      if (cancelled.has(key)) return respond(res, 409);
      const {target, runtime: expected} = message;
      if (typeof target !== 'string' || !hexId.test(target) || typeof expected !== 'string' || !uuid.test(expected))
        return respond(res, 400);
      validating = true;
      try {
        if (!configured()) return respond(res, 428);
        const rows = await new Promise((resolve, reject) => {
          const request = get({
            socketPath:join(homedir(), '.local/state/wetware-v05/web.sock'),
            path:'/v1/sessions', headers:{Host:'localhost', 'X-Wetware':'5'},
            signal:AbortSignal.timeout(3500),
          }, async response => {
            try {
              let body = '';
              response.setEncoding('utf8');
              for await (const chunk of response) {
                body += chunk;
                if (body.length > 4194304) throw Error();
              }
              if (response.statusCode !== 200) throw Error();
              resolve(JSON.parse(body).sessions.filter(row => row.id === target));
            } catch (error) { reject(error); }
          });
          request.on('error', reject);
        });
        if (rows.length !== 1 || rows[0].conflict || rows[0].terminal !== 'ww-' + target ||
            rows[0].runtime !== expected || res.destroyed) return respond(res, 409);
      } catch { return respond(res, 503); }
      finally { validating = false; }
      if (cancelled.has(key) || active || calls.has(id)) return respond(res, 409);
    }
    if (controlId !== undefined || control) {
      if (control?.stage !== 'starting' || control.device !== device ||
          (web && (message.target !== control.target || message.runtime !== control.wetwareRuntime)) ||
          id === control.previousId || controlId !== control.event.id ||
          !sameSelection({ voice, voicePrompt: voicePrompt?.trim() }, control.event)) return respond(res, 409);
    }
    if (calls.size >= 16) return respond(res, 429);
    if (!start(id, message.sdp, voice, voicePrompt?.trim(), device, message.target, web ? message.runtime : undefined)) return respond(res, 503);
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
// systemd owns just this directory; a killed relay must not strand a socket
// or remove the Pi session sockets which outlive service upgrades.
const managed = join(runtime, 'pi-voice-relay');
const controlDirectory = process.env.RUNTIME_DIRECTORY === managed ? managed : directory;
privateDirectory(controlDirectory);
const path = join(controlDirectory, 'control.sock');
if (Buffer.byteLength(path) > 107) throw Error('Voice socket path too long');
const controls = createSocketServer({ allowHalfOpen: true }, receiveControl);
controls.maxConnections = 16;
// Node unlinks its bind path unconditionally on close. Publish with an exclusive hard link
// so neither startup nor shutdown can remove another relay's control socket.
const bound = join(controlDirectory, randomBytes(6).toString('hex'));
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
const serve = process.env.PI_VOICE_SERVE === '1';
let setupHtml, setupJs;
if (serve) {
  if (controlDirectory !== managed) throw Error('Private runtime directory required');
  setupHtml = readFileSync(new URL('./setup.html', import.meta.url));
  setupJs = readFileSync(new URL('./setup.js', import.meta.url));
  server.listen(join(managed, 'http.sock'));
} else server.listen(18455, '127.0.0.1');

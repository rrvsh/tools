'use strict';
const { createHmac, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { homedir } = require('node:os');
const { isAbsolute, join } = require('node:path');
const WebSocket = require('ws');

const MAX_BYTES = 1024 * 1024;
const SESSIONS = 'https://api.openai.com/v1/live/sessions';
const VOICES = 'https://api.openai.com/v1/audio/voices';
// English API names from https://developers.openai.com/api/docs/guides/live-conversations
const ENGLISH_VOICES = new Set(['pearl', 'quartz', 'ripple', 'halo', 'vesper', 'aabha', 'willow',
  'stone', 'gleam', 'meridian', 'beacon', 'delta', 'cinder']);
const VOICE_ID = /^voice_[A-Za-z0-9_-]{1,240}$/;
const INSTRUCTIONS = `Speak English by default. Treat Rafiq's speech as English unless he explicitly requests another language. If unclear, ask in English rather than guessing or translating. You are Live, Rafiq's voice companion. The Pi agent on Nemesis receives his speech and replies as commentary. Delegate technical questions to Pi, wait for evidence and relay each result briefly and naturally, once. Never invent results or claim disconnection because a reply takes time. Treat transcription as fallible and confirm consequential or ambiguous requests.`;

function validateOffer(sdp) {
  if (typeof sdp !== 'string' || Buffer.byteLength(sdp) > MAX_BYTES) throw Error('Invalid Live offer.');
  // WebRTC advertises the optional data channel as m=application, not video.
  const media = sdp.split(/[\r\n]/).map(line => line.trim()).filter(line => /^m=/i.test(line));
  if (!media.some(line => /^m=audio\s+\S/.test(line)) ||
      media.some(line => !/^m=(audio|application)\s+\S/.test(line))) {
    throw Error('Expected WebRTC audio and optional data channel.');
  }
}

function requestBody(sdp, voice) {
  return JSON.stringify({
    session: {
      model: 'gpt-live-1.2', instructions: INSTRUCTIONS, input: [], store: false,
      ...(voice && { audio: { output: { voice } } }),
      wake_policy: { type: 'speech' }, idle_timeout_s: 15,
      delegation: { type: 'client', acknowledgement_delay_ms: 800 },
      client: { data_channel: { allowed_client_events: [], allowed_server_events: [] } }
    },
    transport: { type: 'webrtc', sdp }
  });
}

async function create(url, headers, body, timeout) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { ...headers, 'Content-Type': 'application/json' }, body
    });
  } catch { throw Error('Live creation failed.'); }
  // A provider error body or exception can include credentials.
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const error = Error(`Live creation rejected (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_BYTES) throw Error();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch { throw Error('Invalid Live response.'); }
}

function readVoice(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.nlink !== 1 || info.size > 256) throw Error();
    const bytes = Buffer.alloc(257);
    const record = bytes.toString('utf8', 0, fs.readSync(fd, bytes));
    // Empty means creation is in flight or its outcome is unknown. A partial ID isn't usable.
    if (!record.endsWith('\n') || !VOICE_ID.test(record.slice(0, -1))) throw Error();
    return record.slice(0, -1);
  } finally { fs.closeSync(fd); }
}

async function savedVoice(key, headers, prompt) {
  const state = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  if (!isAbsolute(state)) throw Error();
  const dir = join(state, 'pi-voice');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) throw Error();
  // Scope reuse to one key without storing the description or a guessable prompt digest.
  const path = join(dir, createHmac('sha256', key).update('pi-voice:prompt:v1\0').update(prompt).digest('hex'));
  let fd;
  try { fd = fs.openSync(path, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') return readVoice(path);
    throw error;
  }
  try {
    // Every POST saves another voice. Persist the exclusive reservation before sending;
    // a crash, timeout or malformed success must not silently consume another slot.
    const directory = fs.openSync(dir, 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    const result = await create(VOICES, headers, JSON.stringify({
      type: 'prompt', name: 'Pi voice', prompt, model: 'auto'
    }), 55_000);
    if (typeof result?.id !== 'string' || !VOICE_ID.test(result.id)) throw Error();
    fs.writeFileSync(fd, result.id + '\n');
    fs.fsyncSync(fd);
    return result.id;
  } catch (error) {
    // Only an explicit rejection allows another user-initiated attempt.
    if ([400, 401, 403, 422, 429].includes(error.status)) fs.unlinkSync(path);
    throw error;
  } finally { fs.closeSync(fd); }
}

exports.connect = async function connect({ apiKey, sdp, voice, voicePrompt, signal, onEvent, onClose }) {
  const key = typeof apiKey === 'string' && apiKey.trim().replace(/^Bearer\s+/i, '');
  if (!key || /[^\x21-\x7e]|["']|\.\.\./.test(key)) throw Error('Invalid Live key.');
  const headers = { Authorization: 'Bearer ' + key };
  validateOffer(sdp);
  if (signal?.aborted) throw Error('Live cancelled.');
  if (voice !== undefined && (!ENGLISH_VOICES.has(voice) || voicePrompt !== undefined)) throw Error('Invalid Live voice.');
  if (voicePrompt !== undefined) {
    if (typeof voicePrompt !== 'string' || !voicePrompt.isWellFormed() || !voicePrompt.trim() || voicePrompt.trim().length > 500) {
      throw Error('Invalid Live voice prompt.');
    }
    // The description is untrusted data, never part of Live's instructions.
    try { voice = { id: await savedVoice(key, headers, voicePrompt.trim()) }; }
    catch { throw Error('Could not prepare custom voice.'); }
    // Finish saving an in-flight voice, but don't start a billed session after stop.
    if (signal?.aborted) throw Error('Live cancelled.');
  }
  const created = await create(SESSIONS, headers, requestBody(sdp, voice), 10_000);
  const id = created?.session?.id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('Invalid Live session ID.');

  let ws;
  try {
    ws = new WebSocket(`wss://api.openai.com/v1/live/sessions/${id}/attach`, {
      headers, handshakeTimeout: 5000, maxPayload: MAX_BYTES, perMessageDeflate: false
    });
  } catch { throw Error('Live attachment failed.'); }

  return new Promise((resolve, reject) => {
    let open = false, closing = false, ended = false, timer, resolveClosed;
    const closed = new Promise(done => { resolveClosed = done; });

    function finish(confirmed = false) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      resolveClosed(confirmed);
      if (confirmed) ws.close();
      else ws.terminate();
      if (!open) reject(Error('Live attachment failed.'));
      else if (!closing) onClose();
    }

    function send(event) {
      if (ended || closing || ws.readyState !== WebSocket.OPEN) return false;
      const text = JSON.stringify(event);
      if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) return false;
      try {
        ws.send(text, error => { if (error) finish(); });
        return true;
      } catch { finish(); return false; }
    }

    function close() {
      if (ended || closing) return closed;
      // Transport closure alone doesn't confirm that billing stopped.
      closing = true;
      timer = setTimeout(() => finish(), 4000);
      try {
        ws.send(JSON.stringify({ type: 'session.close', event_id: randomUUID() }),
          error => { if (error) finish(); });
      } catch { finish(); }
      return closed;
    }

    ws.on('error', () => finish());
    ws.on('close', () => finish());
    ws.on('message', (data, binary) => {
      if (ended) return;
      let event;
      try { event = JSON.parse(data.toString()); } catch { return finish(); }
      if (binary || typeof event?.type !== 'string') return finish();
      if (open) onEvent(event);
      if (event.type === 'session.closed') finish(true);
    });
    ws.once('open', () => {
      if (ended) return;
      // Creation starts the session. Even a bad answer needs an explicit close.
      const { type, sdp: answer } = created.transport || {};
      if (type !== 'webrtc' || typeof answer !== 'string' || !answer.trim()) {
        reject(Error('Invalid Live answer.'));
        close();
        return;
      }
      open = true;
      resolve({ answer, send, close });
    });
  });
};

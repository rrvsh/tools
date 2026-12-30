'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { duplexPair } = require('node:stream');
const { createHash, createHmac } = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');
const https = require('node:https');
const WebSocket = require('ws');
const { connect } = require('./live.cjs');
const offer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
const options = { apiKey: 'Bearer synthetic', sdp: offer };

// Exercise the actual bundled ws client using an in-memory peer. No listener or network.
function mockProvider(t) {
  const peer = new WebSocket(null, [], { closeTimeout: 100 });
  const requests = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    requests.push({ url, init });
    if (url === 'https://api.openai.com/v1/audio/voices') return Response.json({ id: 'voice_test', type: 'prompt' });
    return Response.json({ session: { id: 'live_test' }, transport: { type: 'webrtc', sdp: 'answer' } });
  });
  t.mock.method(https, 'request', init => {
    requests.push({ init });
    const request = new EventEmitter();
    request.end = () => queueMicrotask(() => {
      const [client, server] = duplexPair();
      peer.setSocket(server, Buffer.alloc(0), {});
      const accept = createHash('sha1').update(init.headers['Sec-WebSocket-Key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      request.emit('upgrade', { headers: { upgrade: 'websocket', 'sec-websocket-accept': accept } }, client, Buffer.alloc(0));
    });
    return request;
  });
  return { peer, requests };
}

test('bundle creates once, attaches, relays raw events both ways, and confirms intentional close', async t => {
  const { peer, requests } = mockProvider(t);
  const events = [];
  const onClose = t.mock.fn();
  const live = await connect({ ...options, onEvent: event => events.push(event), onClose });
  assert.equal(live.answer, 'answer');
  assert.equal(requests.length, 2);
  const [post, attach] = requests;
  assert.equal(post.url, 'https://api.openai.com/v1/live/sessions');
  assert.equal(post.init.redirect, 'error');
  assert.equal(post.init.method, 'POST');
  for (const { init } of requests) assert.equal(init.headers.Authorization, 'Bearer synthetic');
  const { session, transport } = JSON.parse(post.init.body);
  assert.deepEqual(transport, { type: 'webrtc', sdp: offer });
  assert.equal(session.model, 'gpt-live-1.2');
  assert.equal(session.audio, undefined);
  assert.match(session.instructions, /English by default.*Pi agent on Nemesis.*commentary/);
  assert.equal(session.store, false);
  assert.equal(session.delegation.type, 'client');
  assert.deepEqual(session.client.data_channel, { allowed_client_events: [], allowed_server_events: [] });
  assert.equal(attach.init.host, 'api.openai.com');
  assert.equal(attach.init.path, '/v1/live/sessions/live_test/attach');
  const delegation = { type: 'session.delegation.created', delegation: { id: 'item' } };
  peer.send(JSON.stringify(delegation));
  const reply = { type: 'session.commentary.append', delegation_id: 'item', content: 'Hello' };
  const received = once(peer, 'message');
  assert.equal(live.send(reply), true);
  assert.deepEqual(JSON.parse((await received)[0]), reply);
  const ending = once(peer, 'message');
  const closed = live.close();
  assert.equal(closed, live.close());
  assert.equal(JSON.parse((await ending)[0]).type, 'session.close');
  peer.send('{"type":"session.usage.updated"}');
  peer.send('{"type":"session.closed"}');
  assert.equal(await closed, true);
  assert.deepEqual(events, [delegation, { type: 'session.usage.updated' }, { type: 'session.closed' }]);
  assert.equal(onClose.mock.callCount(), 0);
  assert.equal(live.send(reply), false);
});

test('unexpected transport close notifies once without remote text', async t => {
  const { peer } = mockProvider(t);
  const notified = Promise.withResolvers();
  const onClose = t.mock.fn(notified.resolve);
  const live = await connect({ ...options, onEvent: () => {}, onClose });
  peer.close(1000, 'private');
  await notified.promise;
  assert.equal(await live.close(), false);
  assert.equal(onClose.mock.callCount(), 1);
  assert.deepEqual(onClose.mock.calls[0].arguments, []);
});

test('invalid offers fail before POST; setup errors never contain provider text', async t => {
  const fetch = t.mock.method(global, 'fetch', async () => new Response('private', { status: 401 }));
  for (const sdp of ['', 'm=application 9', offer + ' M=VIDEO 9', offer + 'm=text 9']) {
    await assert.rejects(connect({ ...options, sdp }), /WebRTC/);
  }
  await assert.rejects(connect({ ...options, apiKey: 'masked...' }), /Invalid Live key/);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(connect(options), { message: 'Live creation rejected (HTTP 401).' });
  fetch.mock.mockImplementation(async () => { throw Error('private'); });
  await assert.rejects(connect(options), { message: 'Live creation failed.' });
});

test('unsolicited session.closed reaches both callbacks once', async t => {
  const { peer } = mockProvider(t);
  const calls = [];
  const notified = Promise.withResolvers();
  const live = await connect({ ...options, onEvent: event => calls.push(event.type), onClose() {
    calls.push('close');
    notified.resolve();
  } });
  peer.send('{"type":"session.closed"}');
  await notified.promise;
  assert.equal(await live.close(), true);
  assert.deepEqual(calls, ['session.closed', 'close']);
});

test('bad answer after POST still closes the live session', async t => {
  const { peer } = mockProvider(t);
  global.fetch.mock.mockImplementation(async () => Response.json({ session: { id: 'live_test' } }));
  const ending = once(peer, 'message');
  await assert.rejects(connect(options), { message: 'Invalid Live answer.' });
  assert.equal(JSON.parse((await ending)[0]).type, 'session.close');
  peer.send('{"type":"session.closed"}');
  await once(peer, 'close');
});

function voiceState(t) {
  const previous = process.env.XDG_STATE_HOME;
  const state = fs.mkdtempSync(join(process.cwd(), 'state.'));
  process.env.XDG_STATE_HOME = state;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    fs.rmSync(state, { recursive: true, force: true });
  });
  return join(state, 'pi-voice');
}

test('English voice names are sent as strings; invalid selections never reach OpenAI', async t => {
  const state = voiceState(t);
  const fetch = t.mock.method(global, 'fetch', async () => new Response(null, { status: 403 }));
  for (const selection of [
    { voice: 'halo', voicePrompt: 'adult' }, { voice: null }, { voice: 'Halo' }, { voice: 'voice_123' },
    { voice: { id: 'voice_123' } }, { voice: 'yomna' }, { voicePrompt: ' ' }, { voicePrompt: 1 },
    { voicePrompt: null }, { voicePrompt: '\ud800' }, { voicePrompt: '🎙'.repeat(251) },
    { sdp: 'm=video 9', voicePrompt: 'adult' }, { signal: AbortSignal.abort(), voicePrompt: 'adult' },
  ]) await assert.rejects(connect({ ...options, ...selection }));
  assert.equal(fetch.mock.callCount(), 0);
  for (const voice of ['pearl', 'quartz', 'ripple', 'halo', 'vesper', 'aabha', 'willow',
    'stone', 'gleam', 'meridian', 'beacon', 'delta', 'cinder']) {
    await assert.rejects(connect({ ...options, voice }), /HTTP 403/);
    const [url, init] = fetch.mock.calls.at(-1).arguments;
    assert.equal(url, 'https://api.openai.com/v1/live/sessions');
    assert.deepEqual(JSON.parse(init.body).session.audio, { output: { voice } });
  }
  assert.equal(fetch.mock.callCount(), 13);
  assert.equal(fs.existsSync(state), false);
});

test('prompt creates one saved voice; reconnect reuses only its private, key-scoped ID', async t => {
  const state = voiceState(t);
  const { peer, requests } = mockProvider(t);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const prompt = '🎙'.repeat(250);
  const live = await connect({ ...options, voicePrompt: `  ${prompt}\n`, onEvent() {} });
  const [post, session] = requests;
  assert.equal(post.url, 'https://api.openai.com/v1/audio/voices');
  assert.equal(post.init.method, 'POST');
  assert.equal(post.init.redirect, 'error');
  assert.equal(post.init.headers.Authorization, 'Bearer synthetic');
  assert.equal(post.init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(post.init.body), { type: 'prompt', name: 'Pi voice', prompt, model: 'auto' });
  assert.deepEqual(timeout.mock.calls.slice(0, 2).map(c => c.arguments[0]), [55000, 10000]);
  assert.equal(session.url, 'https://api.openai.com/v1/live/sessions');
  assert.deepEqual(JSON.parse(session.init.body).session.audio, { output: { voice: { id: 'voice_test' } } });
  assert.ok(!session.init.body.includes(prompt));
  const closed = live.close();
  peer.send('{"type":"session.closed"}');
  assert.equal(await closed, true);
  const name = createHmac('sha256', 'synthetic').update('pi-voice:prompt:v1\0').update(prompt).digest('hex');
  assert.deepEqual(fs.readdirSync(state), [name]);
  const file = join(state, name);
  assert.equal(fs.statSync(state).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), 'voice_test\n');

  const calls = [];
  global.fetch.mock.mockImplementation(async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 403 });
  });
  await assert.rejects(connect({ ...options, voicePrompt: prompt }), /HTTP 403/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, session.url);
  assert.equal(calls[0].init.body, session.init.body);
  await assert.rejects(connect({ ...options, voicePrompt: prompt, apiKey: 'another' }), /prepare custom voice/);
  await assert.rejects(connect({ ...options, voicePrompt: 'different' }), /prepare custom voice/);
  assert.deepEqual(calls.slice(1).map(call => call.url), [post.url, post.url]);
  assert.deepEqual(fs.readdirSync(state), [name]);
});

test('a concurrent start cannot duplicate a pending voice; stop saves it without starting Live', async t => {
  voiceState(t);
  const create = Promise.withResolvers();
  const fetch = t.mock.method(global, 'fetch', () => create.promise);
  const call = new AbortController();
  const args = { ...options, voicePrompt: 'calm adult' };
  const pending = connect({ ...args, signal: call.signal });
  await assert.rejects(connect(args), /prepare custom voice/);
  call.abort();
  create.resolve(Response.json({ id: 'voice_done' }));
  await assert.rejects(pending, /cancelled/);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 400 }));
  await assert.rejects(connect(args), /HTTP 400/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(JSON.parse(fetch.mock.calls[1].arguments[1].body).session.audio.output.voice, { id: 'voice_done' });
});

test('ambiguous creation stays reserved; unsafe state never triggers replacement or disclosure', async t => {
  const state = voiceState(t);
  const fetch = t.mock.method(global, 'fetch', async () => { throw Error(); });
  const failure = { message: 'Could not prepare custom voice.' };
  const attempts = [
    async () => { throw Error('secret provider text'); },
    async () => new Response('private', { status: 500 }),
    async () => Response.json({ id: 'invalid id' }),
    async () => Response.json({ id: 'voice_test', prompt: 'x'.repeat(1024 * 1024) }),
  ];
  for (const [i, attempt] of attempts.entries()) {
    fetch.mock.mockImplementation(attempt);
    const args = { ...options, voicePrompt: `private ${i}` };
    await assert.rejects(connect(args), failure);
    await assert.rejects(connect(args), failure);
    assert.equal(fetch.mock.callCount(), i + 1);
  }
  const args = { ...options, voicePrompt: 'private 0' };
  const file = join(state, createHmac('sha256', 'synthetic').update('pi-voice:prompt:v1\0private 0').digest('hex'));
  fs.writeFileSync(file, 'voice_partial');
  await assert.rejects(connect(args), failure);
  fs.writeFileSync(file, 'voice_valid\n');
  fs.chmodSync(file, 0o644);
  await assert.rejects(connect(args), failure);
  fs.renameSync(file, file + '.other');
  fs.chmodSync(file + '.other', 0o600);
  fs.symlinkSync(file + '.other', file);
  await assert.rejects(connect(args), failure);
  fs.chmodSync(state, 0o755);
  await assert.rejects(connect({ ...args, voicePrompt: 'fresh' }), failure);
  assert.equal(fetch.mock.callCount(), attempts.length);
});

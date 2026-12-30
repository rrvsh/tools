const assert = require('node:assert/strict');
const {randomBytes, randomUUID} = require('node:crypto');
const {readFileSync} = require('node:fs');
const {test} = require('node:test');
const vm = require('node:vm');

function app(saved = false) {
  const html = readFileSync(`${__dirname}/../web/index.html`, 'utf8');
  const elements = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, {value: ''}]));
  elements.voice.options = Array.from(html.matchAll(/<option value="([^"]*)"/g), ([, value]) => ({value}));
  elements.remote.pause = () => {};
  elements.conversation.replaceChildren = () => {};
  const state = {stops: 0, updates: 0, connected: 0, prepares: [], starts: [], controlIds: [], results: [], foreground: true};
  const Train = {
    hasToken: () => saved,
    canActivate: () => state.foreground,
    controlResult(...args) { state.results.push(args); },
    prepare(value, previous, custom) {
      state.generation = value;
      state.prepares.push([value, previous, custom]);
    },
    connected(value) { assert.equal(value, state.generation); state.connected++; },
    checkUpdate() { state.updates++; },
    forgetToken() { saved = false; return true; },
    start(value, sdp, entered, voice, prompt, controlId) {
      assert.equal(value, state.generation);
      state.controlIds.push(controlId);
      state.starts.push([sdp, entered, voice, prompt]);
      saved = true;
    },
    stop(value) { assert.equal(value, state.generation); state.stops++; }
  };
  class Peer {
    iceGatheringState = 'complete';
    addTrack() { state.peer = this; }
    createDataChannel() { return {close() {}}; }
    createOffer() { return {sdp: 'local offer'}; }
    setLocalDescription(offer) { this.localDescription = offer; }
    setRemoteDescription(answer) { assert.equal(answer.sdp, 'remote answer'); }
    close() { this.closed = true; }
  }
  const window = {Train, RTCPeerConnection: Peer, addEventListener(event, fn) { this[event] = fn; }};
  const getUserMedia = () => {
    const mic = state.mic = {stop() { this.stopped = true; }};
    return {getTracks: () => [mic], getAudioTracks: () => [mic]};
  };
  vm.runInNewContext(readFileSync(`${__dirname}/../web/voice.js`, 'utf8'), {
    window, RTCPeerConnection: Peer, navigator: {mediaDevices: {getUserMedia}},
    document: {getElementById: id => elements[id]},
    setTimeout(fn, delay) { state.timer = {fn, delay}; return state.timer; },
    clearTimeout(timer) { if (state.timer === timer) state.timer = null; }
  });
  return {elements, window, state};
}

test('gate capture on native readiness, pair, mute, redial, native Stop and idle-only updates', async () => {
  const {elements, window, state} = app();
  const {starts} = state;
  const {token, call, mute, stop, forget, foreground, update} = elements;
  const pairing = randomBytes(16).toString('hex');
  assert.equal(elements.settings.open, true);
  const input = value => { token.value = value; token.oninput(); };
  for (const invalid of ['', 'A' + pairing.slice(1), pairing.slice(1), pairing + '0', ' ' + pairing]) {
    input(invalid);
    assert.equal(call.disabled, true);
  }
  input(pairing);
  assert.equal(call.disabled, false);
  update.onclick();
  assert.equal(state.updates, 1);
  call.onclick();
  assert.equal(update.disabled, true);
  update.onclick();
  assert.equal(state.updates, 1);
  assert.equal(state.mic, undefined);
  const first = state.generation;
  window.onTrainReady(first, true);
  window.onTrainReady(first, true);
  assert.equal(foreground.hidden, true);
  await new Promise(setImmediate);
  assert.deepEqual(starts, [['local offer', pairing, '', '']]);
  assert.equal(token.value, '');
  assert.equal(state.mic.enabled, false);
  await window.onTrainEvent({type: 'answer', sdp: 'remote answer'}, first);
  state.peer.connectionState = 'connected';
  state.peer.onconnectionstatechange();
  assert.equal(state.connected, 1);
  assert.equal(state.mic.enabled, true);
  mute.onclick();
  assert.equal(state.mic.enabled, false);
  stop.onclick();
  assert.equal(state.mic.stopped, true);
  assert.equal(state.stops, 1);
  input('bad replacement');
  assert.equal(call.disabled, true);
  input('');
  assert.equal(call.disabled, false);
  call.onclick();
  window.onTrainReady(first, true);
  assert.equal(starts.length, 1);
  window.onTrainReady(state.generation, false);
  assert.equal(foreground.hidden, false);
  await new Promise(setImmediate);
  assert.deepEqual(starts[1], ['local offer', '', '', '']);
  await window.onTrainEvent({type: 'closed'}, first);
  assert.ok(!state.mic.stopped);
  await window.onTrainEvent({type: 'closed'}, state.generation);
  assert.equal(foreground.hidden, true);
  assert.equal(state.mic.stopped, true);
  call.onclick();
  window.onTrainReady(state.generation, true);
  await new Promise(setImmediate);
  await window.onTrainEvent({type: 'error', text: 'Call stopped.'}, state.generation);
  assert.equal(update.disabled, false);
  assert.equal(state.mic.stopped, true);
  assert.equal(state.stops, 1);
  forget.onclick();
  assert.equal(window.Train.hasToken(), false);
  assert.equal(call.disabled, true);
});

async function answer({window, state}) {
  window.onTrainReady(state.generation, true);
  await new Promise(setImmediate);
  assert.equal(state.mic.enabled, false);
  await window.onTrainEvent({type: 'answer', sdp: 'remote answer'}, state.generation);
  state.peer.connectionState = 'connected';
  state.peer.onconnectionstatechange();
}

test('only Call can start a custom voice; validate trimmed length and never send a hidden description', async () => {
  const client = app(true);
  const {elements, state, window} = client;
  const {voice, voicePrompt, voiceHint, custom, call, stop, reconnect} = elements;
  voice.value = 'custom';
  voice.onchange();
  assert.equal(custom.hidden, false);
  for (const invalid of ['', ' \n ', 'x'.repeat(501), '\ud800', '🙂'.repeat(251)]) {
    voicePrompt.value = invalid;
    voicePrompt.oninput();
    assert.equal(call.disabled, true);
    call.onclick();
  }
  const description = '🙂'.repeat(250);
  voicePrompt.value = ' ' + description + '\n';
  voicePrompt.oninput();
  assert.match(voiceHint.textContent, /Original adult voices only/);
  assert.match(voiceHint.textContent, /OpenAI receives your description and saves new voices/);
  assert.match(voiceHint.textContent, /Creation is free. Normal call rates apply/);
  assert.equal(call.textContent, 'Apply & call');
  assert.equal(call.disabled, false);
  assert.equal(state.prepares.length, 0);
  call.onclick();
  assert.equal(voicePrompt.disabled, true);
  assert.equal(reconnect.disabled, true);
  await answer(client);
  assert.deepEqual(state.starts, [['local offer', '', '', description]]);
  voicePrompt.value = description;
  voicePrompt.oninput();
  assert.equal(reconnect.disabled, true);
  stop.onclick();
  voice.value = 'pearl';
  voice.onchange();
  assert.equal(custom.hidden, true);
  call.onclick();
  await answer(client);
  assert.deepEqual(state.starts[1], ['local offer', '', 'pearl', '']);
  window.pagehide();
  assert.equal(voicePrompt.value, '');
  assert.equal(state.mic.stopped, true);
});

test('only Apply reconnects, releasing the old peer and preserving mute across owned generations', async () => {
  const client = app(true);
  const {elements, state, window} = client;
  const {voice, voicePrompt, call, mute, reconnect, update} = elements;
  voice.value = 'halo';
  voice.onchange();
  call.onclick();
  await answer(client);
  const {mic, peer} = state;
  mute.onclick();
  voice.value = 'custom';
  voice.onchange();
  reconnect.onclick();
  assert.equal(reconnect.disabled, true);
  voicePrompt.value = '  Warm, "soft"\nvoice  ';
  voicePrompt.oninput();
  assert.equal(reconnect.disabled, false);
  assert.deepEqual(state.prepares, [[1, 0, false]]);
  assert.ok(!mic.stopped);
  reconnect.onclick();
  reconnect.onclick();
  assert.deepEqual(state.prepares, [[1, 0, false], [2, 1, true]]);
  assert.equal(mic.stopped, true);
  assert.equal(peer.closed, true);
  assert.equal(update.disabled, true);
  assert.equal(state.starts.length, 1);
  await answer(client);
  await window.onTrainEvent({type: 'closed'}, 1);
  mic.onended();
  assert.ok(!state.mic.stopped);
  assert.equal(state.mic.enabled, false);
  assert.equal(mute.textContent, 'Unmute');
  assert.deepEqual(state.starts[1], ['local offer', '', '', 'Warm, "soft"\nvoice']);
  voice.value = '';
  voice.onchange();
  reconnect.onclick();
  window.onTrainReady(3, false);
  await new Promise(setImmediate);
  assert.deepEqual(state.starts[2], ['local offer', '', '', '']);
  await window.onTrainEvent({type: 'error', text: 'Voice unavailable.'}, 3);
  assert.equal(state.mic.stopped, true);
  assert.equal(elements.status.textContent, 'Voice unavailable.');
  assert.equal(update.disabled, false);
  assert.equal(call.disabled, false);
  assert.equal(state.prepares.length, 3);
});

test('Stop or relay failure during a switch leaves no outstanding capture or automatic redial', async () => {
  for (const cancel of [true, false]) {
    const client = app(true);
    const {elements, state, window} = client;
    elements.call.onclick();
    await answer(client);
    elements.voice.value = 'stone';
    elements.voice.onchange();
    elements.reconnect.onclick();
    if (cancel) elements.stop.onclick();
    else await window.onTrainEvent({type: 'error', text: 'Stop unconfirmed.'}, 2);
    window.onTrainReady(2, true);
    await new Promise(setImmediate);
    assert.equal(state.mic.stopped, true);
    assert.equal(state.starts.length, 1);
    assert.equal(state.stops, cancel ? 1 : 0);
    assert.equal(elements.call.disabled, false);
    assert.equal(elements.update.disabled, false);
  }
});

test('custom setup uses the native deadline, times out safely and never retries automatically', async () => {
  const {elements, state, window} = app(true);
  elements.voice.value = 'custom';
  elements.voice.onchange();
  elements.voicePrompt.value = 'A warm adult voice';
  elements.voicePrompt.oninput();
  elements.call.onclick();
  assert.deepEqual(state.prepares, [[1, 0, true]]);
  window.onTrainReady(1, true, 90000);
  await new Promise(setImmediate);
  assert.equal(state.timer.delay, 90000);
  assert.equal(state.mic.enabled, false);
  assert.equal(elements.stop.disabled, false);
  state.timer.fn();
  await window.onTrainEvent({type: 'answer', sdp: 'remote answer'}, 1);
  assert.equal(state.mic.stopped, true);
  assert.equal(state.stops, 1);
  assert.equal(state.starts.length, 1);
  assert.equal(state.prepares.length, 1);
  assert.equal(elements.call.disabled, false);
  assert.equal(elements.status.textContent, 'Call setup timed out.');
});

async function control({window, state}, action, fields = {}, generation = state.generation) {
  const event = {type: 'control', id: randomUUID(), action, ...fields};
  await window.onTrainEvent(event, generation, Date.now());
  return event.id;
}

test('agent voice applies only after acceptance, correlates the new start and completes on actual connection', async () => {
  const client = app(true);
  const {elements, state, window} = client;
  elements.call.onclick();
  await answer(client);
  const {mic, peer} = state;
  const prompt = 'Warm, "soft"\nvoice';
  const id = await control(client, 'voice', {voicePrompt: ` ${prompt} `});
  assert.deepEqual(state.results, [[1, id, 'accepted', false]]);
  assert.equal(state.starts.length, 1);
  assert.ok(!mic.stopped);
  window.onTrainAccepted(1, randomUUID(), true);
  assert.ok(!mic.stopped);
  elements.mute.onclick(); // Human input while the POST is in flight must survive the switch.
  window.onTrainAccepted(1, id, true);
  assert.equal(mic.stopped, true);
  assert.equal(peer.closed, true);
  assert.equal(elements.voice.value, 'custom');
  assert.equal(elements.voicePrompt.value, prompt);
  assert.deepEqual(state.prepares, [[1, 0, false], [2, 1, true]]);
  window.onTrainReady(2, true, 90000);
  await new Promise(setImmediate);
  assert.deepEqual(state.controlIds, ['', id]);
  assert.deepEqual(state.starts[1], ['local offer', '', '', prompt]);
  await window.onTrainEvent({type: 'answer', sdp: 'remote answer'}, 2);
  assert.equal(state.mic.enabled, false);
  assert.equal(state.results.length, 1);
  state.peer.connectionState = 'connected';
  state.peer.onconnectionstatechange();
  state.peer.oniceconnectionstatechange();
  assert.deepEqual(state.results, [[1, id, 'accepted', false], [2, id, 'complete', true]]);
  await control(client, 'voice', {id, voice: 'halo'});
  await control(client, 'unmute', {}, 1);
  assert.equal(state.results.length, 2);
  assert.equal(state.mic.enabled, false);
  const same = await control(client, 'voice', {voicePrompt: prompt});
  assert.deepEqual(state.results.at(-1), [2, same, 'complete', true]);
  assert.equal(state.prepares.length, 2);
  for (const [generation, voice] of [[2, 'halo'], [3, '']]) {
    const next = await control(client, 'voice', voice ? {voice} : {});
    assert.deepEqual(state.results.at(-1), [generation, next, 'accepted', true]);
    window.onTrainAccepted(generation, next, true);
    await answer(client);
    assert.deepEqual(state.starts.at(-1), ['local offer', '', voice, '']);
    assert.equal(state.controlIds.at(-1), next);
    assert.equal(elements.voice.value, voice);
    assert.equal(elements.voicePrompt.value, '');
    assert.deepEqual(state.results.at(-1), [generation + 1, next, 'complete', true]);
  }
});

test('status, mute, unmute and end use active media, ignore replay and wait for end acknowledgement', async () => {
  const client = app(true);
  const {elements, state, window} = client;
  await control(client, 'voice', {voice: 'halo'}, 1);
  assert.equal(state.prepares.length, 0);
  elements.call.onclick();
  await answer(client);
  for (const [action, muted] of [['status', false], ['mute', true], ['mute', true], ['status', true], ['unmute', false]]) {
    const id = await control(client, action);
    assert.deepEqual(state.results.at(-1), [1, id, 'complete', muted]);
    assert.equal(state.mic.enabled, !muted);
    assert.equal(elements.mute.textContent, muted ? 'Unmute' : 'Mute');
    await control(client, 'end', {id: id.toUpperCase()});
  }
  assert.equal(state.results.length, 5);
  const rejected = await control(client, 'end');
  window.onTrainAccepted(1, rejected, false);
  assert.ok(!state.mic.stopped);
  const end = await control(client, 'end');
  assert.deepEqual(state.results.at(-1), [1, end, 'accepted', false]);
  assert.equal(state.stops, 0);
  window.onTrainAccepted(1, end, true);
  window.onTrainAccepted(1, end, true);
  assert.equal(state.mic.stopped, true);
  assert.equal(state.stops, 1);
  assert.equal(elements.call.disabled, false);
});

test('invalid IDs, command shapes, actions and voice selections cannot change the call', async () => {
  const client = app(true);
  const {elements, state} = client;
  elements.call.onclick();
  await answer(client);
  for (const id of [null, 3, 'bad', [randomUUID()], randomUUID().replace(/-4...-/, '-1000-')]) {
    await control(client, 'mute', {id});
  }
  assert.deepEqual(state.results, []);
  const stale = randomUUID();
  await client.window.onTrainEvent({type: 'control', id: stale, action: 'mute'}, 1, Date.now() - 10000);
  assert.deepEqual(state.results, [[1, stale, 'failed', false]]);
  for (const fields of [
    {voice: ''}, {voice: 'custom'}, {voice: 'UNKNOWN'}, {voice: 3}, {voice: null},
    {voice: 'halo', voicePrompt: 'description'}, {voicePrompt: '  '}, {voicePrompt: '\ud800'},
    {voicePrompt: 'x'.repeat(501)}, {voicePrompt: {}}, {voice: 'halo', token: 'unexpected'},
    {action: 'end', voice: 'halo'}, {action: 'mute', voicePrompt: ''}, {action: 'start'}, {action: null},
  ]) {
    const id = await control(client, 'voice', fields);
    assert.deepEqual(state.results.at(-1), [1, id, 'failed', false]);
  }
  assert.equal(state.mic.enabled, true);
  assert.equal(state.prepares.length, 1);
  assert.equal(elements.voice.value, '');
  assert.equal(state.stops, 0);
});

test('background cannot activate audio or reconnect, including while awaiting acknowledgement or native readiness', async () => {
  const client = app(true);
  const {elements, state, window} = client;
  elements.call.onclick();
  await answer(client);
  state.foreground = false;
  const mute = await control(client, 'mute');
  assert.deepEqual(state.results.at(-1), [1, mute, 'complete', true]);
  for (const action of ['unmute', 'voice']) {
    const id = await control(client, action, action === 'voice' ? {voice: 'halo'} : {});
    assert.deepEqual(state.results.at(-1), [1, id, 'failed', true]);
    assert.match(elements.status.textContent, /Return to Train voice/);
  }
  elements.mute.onclick();
  assert.equal(state.mic.enabled, false);
  state.foreground = true;
  const id = await control(client, 'voice', {voice: 'halo'});
  state.foreground = false;
  window.onTrainAccepted(1, id, true);
  assert.deepEqual(state.results.at(-1), [1, id, 'failed', true]);
  assert.equal(state.prepares.length, 1);
  assert.ok(!state.mic.stopped);
  state.foreground = true;
  const next = await control(client, 'voice', {voice: 'halo'});
  window.onTrainAccepted(1, next, true);
  state.foreground = false;
  window.onTrainReady(2, true, 30000);
  await new Promise(setImmediate);
  assert.equal(state.starts.length, 1);
  assert.equal(state.mic.stopped, true);
  assert.equal(state.stops, 1);
});

test('failed acceptance, human Stop and native Stop defeat outstanding agent voice changes', async () => {
  for (const cancel of ['failure', 'human', 'native']) {
    const client = app(true);
    const {elements, state, window} = client;
    elements.call.onclick();
    await answer(client);
    const id = await control(client, 'voice', {voice: 'halo'});
    if (cancel === 'human') elements.stop.onclick();
    if (cancel === 'native') await window.onTrainEvent({type: 'error', text: 'Call stopped.'}, 1);
    window.onTrainAccepted(1, id, cancel !== 'failure');
    window.onTrainReady(2, true, 30000);
    await new Promise(setImmediate);
    if (cancel !== 'native') assert.deepEqual(state.results.at(-1), [1, id, 'failed', false]);
    assert.equal(!!state.mic.stopped, cancel !== 'failure');
    assert.equal(state.prepares.length, 1);
    assert.equal(state.starts.length, 1);
    assert.equal(elements.voice.value, '');
  }
});

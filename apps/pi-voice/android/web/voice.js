"use strict";

const $ = id => document.getElementById(id);
const token = $("token");
const voice = $("voice");
const voicePrompt = $("voicePrompt");
const statusLine = $("status");
const remote = $("remote");
const conversation = $("conversation");
let current, generation = 0;
// Keep IDs across reconnects: the new generation must not reapply a replayed command.
const seenControls = new Set();
const foregroundRequired = "Return to Train voice with microphone access to activate audio.";

const unavailable = !window.Train?.start ? "Open this page in the Train app."
  : !navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection
    ? "Microphone access or WebRTC is unavailable in this WebView." : "";

function voiceChoice(name, description) {
  if (name !== "custom") {
    if (!Array.from(voice.options).some(option => option.value === name)) return null;
    return {voice: name, voicePrompt: ""};
  }
  if (typeof description !== "string") return null;
  const prompt = description.trim();
  // Reject lone surrogates before the bridge can replace them and create a different voice.
  if (!prompt || prompt.length > 500 || /[\uD800-\uDFFF]/u.test(prompt)) return null;
  return {voice: "", voicePrompt: prompt};
}

function selectedVoice() {
  return voiceChoice(voice.value, voicePrompt.value);
}

function sameVoice(call, choice) {
  return call.voice === choice?.voice && call.voicePrompt === choice?.voicePrompt;
}

function controls() {
  const muted = current?.mic?.enabled === false;
  token.disabled = !!current || !!unavailable;
  const saved = !!window.Train?.hasToken?.();
  if (!saved && !current) $("settings").open = true;
  if (saved && current) $("settings").open = false;
  $("forget").hidden = !saved;
  $("forget").disabled = token.disabled;
  $("update").disabled = !!current || !window.Train?.checkUpdate;
  $("foreground").hidden = current?.background !== false;
  $("hint").textContent = saved
    ? "Token saved on this phone. Leave blank to use it, or enter a replacement before calling."
    : "Saved on Call in private app storage, without encryption. Backups disabled.";
  const choice = selectedVoice();
  const connected = current?.connected && current.answered && !current.stopping;
  const changed = connected && !sameVoice(current, choice);
  voice.disabled = voicePrompt.disabled = !!unavailable || (!!current && !connected);
  $("custom").hidden = voice.value !== "custom";
  $("reconnect").hidden = !changed;
  $("reconnect").disabled = !changed || !choice || !saved || !!current.pending;
  let hint = changed ? "Reconnecting ends this call and starts a new one." : "";
  if (voice.value === "custom") {
    const limit = !choice ? "Enter 1–500 characters. " : "";
    hint = limit + "Original adult voices only. OpenAI receives your description and saves new voices "
      + "(100 per organization). Creation is free. Normal call rates apply. " + hint;
  }
  if ($("voiceHint").textContent !== hint) $("voiceHint").textContent = hint;
  $("call").textContent = voice.value === "custom" ? "Apply & call" : "Call";
  $("call").disabled = token.disabled || !choice || !(token.value ? /^[0-9a-f]{32}$/.test(token.value) : saved);
  $("stop").disabled = !current || current.stopping;
  $("mute").disabled = !current?.answered || current.stopping;
  $("mute").textContent = current?.answered && muted ? "Unmute" : "Mute";
  $("mic").textContent = !current?.mic ? "Mic off" : muted ? "Mic muted" : "Mic on";
  $("connection").textContent = !current ? "Idle" : current.stopping ? "Stopping…"
    : current.connected ? "Connected" : "Connecting…";
}

function active(call) {
  return current === call && !call.stopping;
}

function stopTracks(stream) {
  for (const track of stream?.getTracks() || []) track.stop();
}

function finish(call, message) {
  if (current !== call) return;
  current = null;
  statusLine.textContent = message;
  controls();
}

function release(call) {
  call.stopping = true;
  clearTimeout(call.setupTimer);
  call.finishIce?.();
  stopTracks(call.stream);
  call.mic = null;
  remote.onerror = null;
  remote.pause();
  stopTracks(remote.srcObject);
  remote.srcObject = null;
  call.channel?.close();
  call.peer?.close();
}

function end(call, message, fromNative = false) {
  if (!active(call)) return;
  // Cancel an in-flight acceptance before Stop can reserve the relay for a replacement call.
  if (!fromNative && call.pending?.choice) report(call, call.pending.id, "failed");
  release(call);
  if (!fromNative) window.Train.stop(call.generation);
  finish(call, message);
}

function canActivate() {
  if (window.Train.canActivate()) return true;
  statusLine.textContent = foregroundRequired;
  return false;
}

function setMuted(call, muted) {
  if (!active(call) || !call.answered || (!muted && !canActivate())) return false;
  call.mic.enabled = !muted;
  controls();
  return true;
}

function canReconnect(call) {
  return active(call) && call.connected && window.Train.hasToken() && canActivate();
}

function reconnect(call, choice, controlId = "") {
  if (!choice || !canReconnect(call) || sameVoice(call, choice)) return false;
  if (controlId) {
    voice.value = choice.voicePrompt ? "custom" : choice.voice;
    voicePrompt.value = choice.voicePrompt;
  }
  dial(call, choice, controlId);
  return true;
}

function report(call, id, phase) {
  window.Train.controlResult(call.generation, id, phase, call.mic?.enabled === false);
}

// A paused renderer can outlive the relay's ten-second command window while native polling continues.
function expired(receivedAt) {
  const age = Date.now() - receivedAt;
  return !Number.isSafeInteger(receivedAt) || age < 0 || age >= 10000;
}

function control(call, event, receivedAt) {
  const {id, action} = event;
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return;
  if (seenControls.has(id.toLowerCase())) return;
  seenControls.add(id.toLowerCase());
  const fail = () => report(call, id, "failed");
  const complete = () => report(call, id, "complete");
  const keys = Object.keys(event);
  if (expired(receivedAt) || keys.some(key => !["type", "id", "action", "voice", "voicePrompt"].includes(key))
      || (action !== "voice" && keys.length !== 3) || (!call.connected && action !== "end")) return fail();
  if (action === "status") return complete();
  if (action === "mute" || action === "unmute") {
    return setMuted(call, action === "mute") ? complete() : fail();
  }
  if (call.pending) return fail();
  let choice;
  if (action === "voice") {
    if ("voice" in event && "voicePrompt" in event) return fail();
    if ("voice" in event && (typeof event.voice !== "string" || !event.voice || event.voice === "custom")) return fail();
    choice = "voicePrompt" in event ? voiceChoice("custom", event.voicePrompt)
      : voiceChoice(event.voice === "default" ? "" : event.voice ?? "");
    if (!choice) return fail();
    if (sameVoice(call, choice)) return complete();
    if (!canReconnect(call)) return fail();
  } else if (action !== "end") return fail();
  call.pending = {id, choice, receivedAt};
  controls();
  report(call, id, "accepted");
}

window.onTrainAccepted = (generation, id, ok) => {
  const call = current;
  if (!call || call.generation !== generation || call.pending?.id !== id) return;
  const {choice, receivedAt} = call.pending;
  call.pending = null;
  controls();
  if (!ok || (choice && expired(receivedAt))) {
    if (choice) report(call, id, "failed");
    statusLine.textContent = "Could not confirm the command. Call unchanged.";
    return;
  }
  if (!choice) return end(call, "Call stopped.");
  if (!reconnect(call, choice, id)) report(call, id, "failed");
};

window.onTrainEvent = async (event, generation, receivedAt) => {
  const call = current;
  if (!call || call.generation !== generation || !event) return;
  const {type, sdp, speaker, text} = event;
  if (type === "closed" || type === "error") {
    const message = type === "closed" ? "Call ended." : text || "Call failed.";
    return end(call, message, true);
  }
  if (call.stopping) return;
  if (type === "control") {
    control(call, event, receivedAt);
  } else if (type === "status") {
    statusLine.textContent = text;
  } else if (type === "reply" || type === "transcript") {
    const line = document.createElement("p");
    const label = document.createElement("strong");
    label.textContent = (type === "reply" ? "Pi" : speaker) + ": ";
    line.append(label, text);
    conversation.prepend(line);
  } else if (type === "answer" && call.started && !call.answering) {
    call.answering = true;
    try {
      await call.peer.setRemoteDescription({type: "answer", sdp});
      if (!active(call)) return;
      call.answered = true;
      if (!setMuted(call, call.startMuted)) return end(call, foregroundRequired);
      connected(call);
    } catch {
      end(call, "Invalid audio answer.");
    }
  }
};

// The bridge sends one offer, without trickled ICE candidates.
function waitForIce(call) {
  const peer = call.peer;
  if (peer.iceGatheringState === "complete") return;
  return new Promise(resolve => {
    call.finishIce = () => {
      clearTimeout(timer);
      peer.onicegatheringstatechange = null;
      call.finishIce = null;
      resolve();
    };
    const timer = setTimeout(call.finishIce, 3000);
    peer.onicegatheringstatechange = () => {
      if (peer.iceGatheringState === "complete") call.finishIce();
    };
  });
}

function connected(call) {
  if (!call.answered || call.peer.connectionState !== "connected" || call.connected) return;
  clearTimeout(call.setupTimer);
  call.connected = true;
  window.Train.connected(call.generation);
  statusLine.textContent = "Call active.";
  controls();
  if (call.controlId) report(call, call.controlId, "complete");
}

async function connect(call) {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({audio: true, video: false});
    // Permission may arrive after Stop or even after a new call has begun.
    if (!active(call)) return stopTracks(stream);
    call.stream = stream;
    call.mic = stream.getAudioTracks()[0];
    call.mic.enabled = false;
    statusLine.textContent = "Setting up audio…";
    controls();

    const peer = call.peer = new RTCPeerConnection();
    const audioFailed = () => end(call, "Audio connection lost.");
    call.mic.onended = audioFailed;
    peer.onconnectionstatechange = peer.oniceconnectionstatechange = () => {
      if (!active(call)) return;
      const failed = ["failed", "disconnected", "closed"];
      if (failed.includes(peer.connectionState) || failed.includes(peer.iceConnectionState)) return audioFailed();
      connected(call);
    };
    peer.ontrack = async ({track}) => {
      if (!active(call)) return track.stop();
      if (track.kind !== "audio") {
        track.stop();
        return audioFailed();
      }
      try {
        track.onended = remote.onerror = audioFailed;
        remote.srcObject = new MediaStream([track]);
        await remote.play();
      } catch {
        end(call, "Cannot play audio. Check playback permissions.");
      }
    };
    peer.addTrack(call.mic, stream);
    call.channel = peer.createDataChannel("oai-events");
    call.channel.onerror = call.channel.onclose = audioFailed;
    const offer = await peer.createOffer();
    if (!active(call)) return;
    await peer.setLocalDescription(offer);
    if (!active(call)) return;
    await waitForIce(call);
    if (!active(call)) return;
    const sdp = peer.localDescription?.sdp;
    if (!sdp) return end(call, "No local audio offer.");
    call.started = true;
    if (call.voicePrompt) statusLine.textContent = "Preparing custom voice…";
    window.Train.start(call.generation, sdp, token.value, call.voice, call.voicePrompt, call.controlId);
    token.value = "";
  } catch {
    end(call, "Cannot start call. Check microphone access and connection.");
  }
}

voice.onchange = voicePrompt.oninput = token.oninput = () => {
  controls();
  if (current) return;
  const message = !selectedVoice() ? "Check your voice description."
    : $("call").disabled ? "Enter your pairing code in Settings." : "Ready to call.";
  if (statusLine.textContent !== message) statusLine.textContent = message;
};

function dial(previous, choice, controlId = "") {
  if (!choice) return;
  // Snapshot mute and voice before releasing the old media. A switch must not unmute the caller.
  const startMuted = previous?.mic?.enabled === false;
  if (previous) release(previous);
  current = {...choice, controlId, startMuted, stopping: false, generation: ++generation};
  conversation.replaceChildren();
  statusLine.textContent = previous ? "Reconnecting…" : "Waiting for microphone permission…";
  controls();
  window.Train.prepare(generation, previous?.generation || 0, !!choice.voicePrompt);
}
$("call").onclick = () => {
  if (!current && !$("call").disabled) dial(null, selectedVoice());
};
$("reconnect").onclick = () => {
  if (current && !$("reconnect").disabled) reconnect(current, selectedVoice());
};
window.onTrainReady = (generation, background, setupMillis) => {
  const call = current;
  if (!call || call.generation !== generation || call.background !== undefined) return;
  if (!window.Train.canActivate()) return end(call, foregroundRequired);
  call.background = background;
  controls();
  call.setupTimer = setTimeout(() => end(call, "Call setup timed out."), setupMillis);
  connect(call);
};
$("update").onclick = () => {
  if (!current) window.Train.checkUpdate();
};
$("mute").onclick = () => {
  if (current?.answered) setMuted(current, current.mic.enabled);
};
$("stop").onclick = () => {
  if (current) end(current, "Call stopped.");
};
window.addEventListener("pagehide", () => {
  token.value = voice.value = voicePrompt.value = "";
  conversation.replaceChildren();
  if (current) end(current, "Call stopped.");
  controls();
});
$("forget").onclick = () => {
  if (current) return;
  if (!window.Train.forgetToken()) {
    statusLine.textContent = "Could not remove the saved token.";
    return;
  }
  token.value = voice.value = voicePrompt.value = "";
  token.oninput();
};
token.oninput();
if (unavailable) statusLine.textContent = unavailable;

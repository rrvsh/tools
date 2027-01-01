import type { Row } from "./data.js";
import { button, node } from "./reader.js";

const relay = "https://nemesis.tail26e972.ts.net:8455";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const seenControls = new Set<string>();
let target: Pick<Row, "id" | "runtime"> | undefined;
let current: Call | undefined;

const phone = button("", () => {
  if (!target || phone.hidden || current || !foreground(target.id)) return;
  current = new Call(target.id, target.runtime);
  void current.start();
});
const bar = node("div", "", "row");
const status = node("span");
const setup = node("a", "set up calls");
const mute = button("mute", () => current?.setMuted(!current.muted));
const end = button("end call", () => current?.end("call ended"));

export function mountVoice(resume: HTMLElement) {
  phone.id = "call";
  phone.hidden = true;
  phone.setAttribute("aria-label", "call this session");
  phone.innerHTML = `<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3h5l2 5-3 2q2 5 7 7l2-3 5 2v5C11 22 2 13 3 3Z"/></svg>`;
  resume.before(phone);
  bar.id = "voice";
  bar.hidden = true;
  status.setAttribute("role", "status");
  setup.href = relay + "/setup";
  setup.target = "_blank";
  setup.rel = "noopener noreferrer";
  bar.append(status, setup, mute, end);
  resume.parentElement!.append(bar);
  window.addEventListener("pagehide", () => current?.end("call ended"));
}

export function syncVoice(row?: Row) {
  if (row?.id === target?.id && row?.runtime === target?.runtime) return;
  current?.end("");
  target = row && { id: row.id, runtime: row.runtime };
  phone.hidden =
    !target || !uuid.test(target.runtime) ||
    (location.origin !== "https://nemesis.tail26e972.ts.net:8452" &&
      !["localhost", "127.0.0.1"].includes(location.hostname));
  show("");
}

function show(message: string, needsSetup = false) {
  phone.disabled = !!current;
  bar.hidden = !message;
  status.textContent = message;
  setup.hidden = !needsSetup;
  end.hidden = mute.hidden = !current;
  mute.disabled = !current?.answered;
  mute.textContent = current?.muted ? "unmute" : "mute";
}

function foreground(id: string) {
  return !document.hidden && location.hash === "#nemesis/" + id;
}

function stopTracks(stream?: MediaStream | null) {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

type VoiceEvent = {
  type: string;
  id?: string;
  action?: string;
  sdp?: string;
  text?: string;
};

class Call {
  readonly id = crypto.randomUUID();
  readonly remote = node("audio");
  stream?: MediaStream;
  mic?: MediaStreamTrack;
  peer?: RTCPeerConnection;
  channel?: RTCDataChannel;
  finishIce?: () => void;
  started = false;
  answered = false;
  connected = false;
  timer = window.setTimeout(() => this.end("call setup timed out"), 30000);

  constructor(
    readonly session: string,
    readonly runtime: string,
  ) {}

  get muted() {
    return this.mic?.enabled === false;
  }

  setMuted(muted: boolean) {
    if (
      current !== this ||
      !this.answered ||
      !this.mic ||
      (!muted && !foreground(this.session))
    )
      return false;
    this.mic.enabled = !muted;
    show(muted ? "mic muted" : this.connected ? "call active" : "connecting…");
    return true;
  }

  request(
    path: "status" | "send" | "events",
    body?: object,
    keepalive = false,
  ) {
    return fetch(`${relay}/web/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "X-Voice-Call": this.id,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      keepalive,
    });
  }

  stop() {
    // Page teardown may prevent delivery; the relay also expires unpolled calls.
    void this.request("send", { type: "stop" }, true).catch(() => {});
  }

  end(message: string, needsSetup = false) {
    if (current !== this) return;
    current = undefined;
    clearTimeout(this.timer);
    this.finishIce?.();
    stopTracks(this.stream);
    this.remote.pause();
    stopTracks(this.remote.srcObject as MediaStream | null);
    this.remote.srcObject = null;
    this.channel?.close();
    this.peer?.close();
    if (this.started) this.stop();
    show(message, needsSetup);
  }

  async control(event: VoiceEvent, requested: number) {
    const { id, action } = event;
    if (
      typeof id !== "string" ||
      !uuid.test(id) ||
      seenControls.has(id.toLowerCase())
    )
      return;
    seenControls.add(id.toLowerCase());
    // A suspended tab can resume with commands older than the relay's window.
    const age = Date.now() - requested;
    let phase = "failed";
    if (age >= 0 && age < 10000 && Object.keys(event).length === 3) {
      if (action === "end") phase = "accepted";
      else if (this.connected && action === "status") phase = "complete";
      // Only a local tap may reopen a muted microphone. A delayed command
      // can already have expired at the relay by the time we poll it.
      else if (this.connected && action === "mute") {
        if (this.setMuted(true)) phase = "complete";
      }
    }
    const result = await this.request("send", {
      type: "controlResult",
      id,
      ok: phase !== "failed",
      phase,
      ...(phase === "complete" ? { muted: this.muted, voice: "default" } : {}),
    });
    if (result.ok && phase === "accepted") this.end("call ended");
  }

  checkConnection() {
    if (current !== this || !this.peer) return;
    const failed = ["failed", "disconnected", "closed"];
    if (
      failed.includes(this.peer.connectionState) ||
      failed.includes(this.peer.iceConnectionState)
    )
      return this.end("audio connection lost");
    if (
      this.answered &&
      this.peer.connectionState === "connected" &&
      !this.connected
    ) {
      clearTimeout(this.timer);
      this.connected = true;
      show(this.muted ? "mic muted" : "call active");
    }
  }

  async poll() {
    let last = Date.now();
    while (current === this) {
      const requested = Date.now();
      if (requested - last >= 15000) return this.end("call expired");
      const response = await this.request("events");
      if (!response.ok) return this.end("call unavailable");
      const events: VoiceEvent[] = await response.json();
      if (Date.now() - last >= 15000) return this.end("call expired");
      last = requested;
      for (const event of events) {
        if (current !== this) return;
        if (event.type === "closed" || event.type === "error") {
          this.started = false;
          return this.end(
            event.type === "closed" ? "call ended" : "call failed",
          );
        }
        if (event.type === "control") await this.control(event, requested);
        if (event.type === "status" && event.text) show(event.text);
        if (event.type === "answer" && !this.answered) {
          await this.peer!.setRemoteDescription({
            type: "answer",
            sdp: event.sdp,
          });
          if (current !== this) return;
          this.answered = true;
          if (!this.setMuted(false))
            return this.end("return to this session to call");
          this.checkConnection();
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  // The agent receives one complete offer, not trickled candidates.
  async waitForIce(peer: RTCPeerConnection) {
    if (peer.iceGatheringState === "complete") return;
    await new Promise<void>((resolve) => {
      this.finishIce = () => {
        clearTimeout(timer);
        peer.onicegatheringstatechange = null;
        this.finishIce = undefined;
        resolve();
      };
      const timer = setTimeout(this.finishIce, 3000);
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === "complete") this.finishIce?.();
      };
    });
  }

  async start() {
    show("checking calls…");
    try {
      const response = await this.request("status");
      if (!response.ok) return this.end("calls unavailable");
      const { configured } = await response.json();
      if (current !== this) return;
      if (configured === false)
        return this.end("set up, then tap call again", true);
      if (configured !== true || !foreground(this.session))
        return this.end("calls unavailable");
      if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection)
        return this.end("microphone or WebRTC unavailable");
      show("waiting for microphone…");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false,
      });
      // Permission may arrive after hanging up or even after another call starts.
      if (current !== this) return stopTracks(stream);
      this.stream = stream;
      if (!foreground(this.session))
        return this.end("return to this session to call");
      this.mic = stream.getAudioTracks()[0];
      this.mic.enabled = false;
      show("connecting…");
      const peer = (this.peer = new RTCPeerConnection());
      const failed = () => this.end("audio connection lost");
      this.mic.onended = failed;
      peer.onconnectionstatechange = peer.oniceconnectionstatechange = () =>
        this.checkConnection();
      peer.ontrack = async ({ track }) => {
        if (current !== this || track.kind !== "audio") {
          track.stop();
          return failed();
        }
        try {
          track.onended = this.remote.onerror = failed;
          this.remote.srcObject = new MediaStream([track]);
          await this.remote.play();
        } catch {
          this.end("allow audio playback to call");
        }
      };
      peer.addTrack(this.mic, stream);
      this.channel = peer.createDataChannel("oai-events");
      this.channel.onerror = this.channel.onclose = failed;
      const offer = await peer.createOffer();
      if (current !== this) return;
      await peer.setLocalDescription(offer);
      if (current !== this) return;
      await this.waitForIce(peer);
      if (current !== this) return;
      const sdp = peer.localDescription?.sdp;
      if (!sdp || !foreground(this.session))
        return this.end("could not start call");
      this.started = true;
      const start = await this.request("send", {
        type: "start",
        sdp,
        target: this.session,
        runtime: this.runtime,
      });
      if (!start.ok)
        return this.end("call unavailable · check this session and retry");
      // A stop sent while start was in flight may have reached the relay first.
      if (current !== this) return this.stop();
      await this.poll();
    } catch {
      this.end("call failed · check microphone access and connection");
    }
  }
}

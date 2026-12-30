import type { Socket } from "node:net";
import { requestText } from './mobile.cjs';
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type VoiceTurn = { role: "user" | "assistant"; text: string };
type Request = { socket: Socket; key: string; text: string; speech?: string; accepted: boolean; interleaved: boolean };

// Voice crosses a different disclosure boundary than the web UI. Read only prose,
// never rendered fallbacks, tool arguments/results, provider metadata or private blocks.
function voiceText(message: AgentMessage) {
  if (message.role !== "user" && message.role !== "assistant") return;
  if (message.role === "assistant" && (message.stopReason !== "stop" || message.errorMessage)) return;
  const parts: string[] = [];
  if (typeof message.content === "string") parts.push(message.content);
  else for (const block of message.content) {
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type !== "thinking") return;
  }
  const text = parts.join("\n");
  // Pi also stores expanded skills, file attachments and internal notices as user text.
  if (/[<`]|~~~|^(?: {4}|\t|\$ )/m.test(text) || /\[context-breadcrumbs\]/i.test(text) ||
      text.includes("This session moved hosts.") ||
      /The conversation history before this point was compacted|The following is a summary of a branch/i.test(text)) return;
  return text;
}

function voiceHistory(ctx: ExtensionContext) {
  const history: VoiceTurn[] = [];
  const entries = ctx.sessionManager.getBranch();
  const buffer = Buffer.alloc(4000);
  let bytes = buffer.length;
  for (let i = entries.length - 1; i >= 0 && bytes && history.length < 8; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const { role } = entry.message;
    if (role !== "user" && role !== "assistant") continue;
    const text = voiceText(entry.message);
    if (!text) continue;
    // Only history may be clipped. Buffer.write stops before a partial UTF-8 character.
    const length = buffer.write(text.trim(), 0, bytes);
    if (!length) continue;
    history.push({ role, text: buffer.toString("utf8", 0, length) });
    bytes -= length;
  }
  return history.reverse();
}

function matches(message: AgentMessage | undefined, request: Request) {
  if (message?.role !== "custom" || message.customType !== "voice-request" ||
      message.display !== false || message.content !== request.text) return false;
  const { details } = message;
  return typeof details === "object" && details !== null && "key" in details && details.key === request.key;
}

export function createVoiceBridge(pi: ExtensionAPI, ctx: ExtensionContext, valid: () => boolean, busy: () => boolean) {
  const sockets = new Set<Socket>();
  const consumed = new Set<string>();
  const speech = new WeakMap<Socket, { key: string; text: string }[]>();
  let typed: string | undefined;
  let direct: string | undefined;
  let generation = 0;
  let pending: Request | undefined;
  let idleAfter = 0;
  let check: NodeJS.Timeout | undefined;

  function invalidate() {
    clearInterval(check);
    check = undefined;
    generation++;
    typed = direct = undefined;
    pending = undefined;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  }

  function current() {
    try {
      if (valid()) return true;
    } catch { /* Pi can revoke the extension context on replacement. */ }
    invalidate();
    return false;
  }

  function write(socket: Socket, frame: object) {
    if (socket.destroyed || !current()) return;
    if (socket.writableLength > 65536) return socket.destroy();
    socket.write(JSON.stringify(frame) + "\n");
  }

  function finish(text?: string) {
    if (!pending) return;
    const { socket, key } = pending;
    pending = undefined;
    write(socket, text ? { type: "result", key, text } : { type: "uncertain", key });
  }

  function submit(socket: Socket, line: string) {
    const { type, key, text, speaker, timestamp } = JSON.parse(line);
    if ((type !== "submit" && type !== "transcript") || typeof key !== "string" || !/^[a-f0-9]{32}$/i.test(key) ||
        typeof text !== "string" || !text.trim() || text.length > 8000 || !text.isWellFormed()) return socket.destroy();
    if (!current()) return;
    const duplicate = consumed.has(key.toLowerCase());
    consumed.add(key.toLowerCase());
    if (type === "transcript") {
      if (duplicate) return;
      if ((speaker !== "Rafiq" && speaker !== "Live") || !Number.isSafeInteger(timestamp) ||
          timestamp < 0 || timestamp > 8.64e15) return socket.destroy();
      // Explicit false buffers during streaming. Omitting triggerTurn would steer Pi.
      pi.sendMessage({
        customType: "voice-transcript",
        content: JSON.stringify({ speaker, at: new Date(timestamp).toISOString(), id: key, speech: text }),
        details: { key, speaker, timestamp },
        display: true,
      }, { triggerTurn: false });
      if (speaker === 'Rafiq') {
        const parts = speech.get(socket) ?? [];
        parts.push({ key, text });
        speech.set(socket, parts.slice(-8));
        // New speech may correct an earlier request. Don't act on the old one.
        if (pending) pending.speech = undefined;
      }
      return;
    }
    if (duplicate || pending || performance.now() < idleAfter || busy()) return write(socket, { type: "rejected", key });
    // Authorize only the complete, ordered batch from this connected caller. Never
    // look up transcript IDs in history, or treat the model's own speech as input.
    const parts = speech.get(socket) ?? [];
    speech.delete(socket);
    const matched = parts.length && text === requestText(parts.map(part => part.key));
    pending = { socket, key, text, speech: matched ? parts.map(part => part.text).join(' ') : undefined,
      accepted: false, interleaved: false };
    // No await or queue between the idle fence and Pi: sendMessage steers if busy.
    try {
      pi.sendMessage({ customType: "voice-request", content: text, details: { key }, display: false }, { triggerTurn: true });
    } catch { finish(); }
  }

  // A failed asynchronous preflight can return to idle without any lifecycle events.
  // Forget attribution, not the key; never resubmit or cancel a disconnected run.
  function checkSession() {
    if (!pending && !sockets.size) {
      clearInterval(check);
      check = undefined;
    } else if (current() && pending && !pending.accepted && ctx.isIdle()) finish();
  }

  return {
    get generation() { return generation; },
    current,
    input(text?: string) {
      typed = text;
      direct = undefined;
      if (pending) pending.speech = undefined;
    },
    beforeStart(prompt?: string) {
      direct = prompt === typed ? typed : undefined;
      typed = undefined;
    },
    takeControlRequest() {
      if (!pending) {
        const prompt = direct;
        direct = undefined;
        return prompt;
      }
      if (!pending.accepted || pending.interleaved || pending.socket.destroyed) return;
      const request = pending.speech;
      pending.speech = undefined;
      return request;
    },
    connect(socket: Socket, history: boolean, branch: number) {
      if (branch !== generation || !current()) return socket.destroy();
      sockets.add(socket);
      check ??= setInterval(checkSession, 1000).unref();
      socket.once("close", () => sockets.delete(socket));
      socket.setTimeout(0);
      write(socket, { type: "ready", history: history ? voiceHistory(ctx) : [] });
      let data = "";
      socket.on("data", chunk => {
        if (socket.destroyed || branch !== generation) return socket.destroy();
        data += chunk;
        try {
          let end: number;
          while ((end = data.indexOf("\n")) >= 0) {
            if (end > 65536) return socket.destroy();
            submit(socket, data.slice(0, end));
            if (socket.destroyed) return;
            data = data.slice(end + 1);
          }
          if (data.length > 65536) socket.destroy();
        } catch { socket.destroy(); }
      });
    },
    messageStart(message: AgentMessage) {
      if (!pending || !current()) return;
      // Normal Pi adds repository guidance after tool reads. It is not a competing request.
      if (message.role === 'custom' && (message.customType === 'context-breadcrumbs' || message.customType === 'voice-transcript')) return;
      if (!pending.accepted && matches(message, pending)) {
        pending.accepted = true;
        write(pending.socket, { type: "accepted", key: pending.key });
      } else if (message.role === "user" || message.role === "custom") pending.interleaved = true;
    },
    agentStart() { idleAfter = Infinity; },
    agentEnd(messages: readonly AgentMessage[]) {
      idleAfter = Infinity;
      typed = direct = undefined;
      if (!pending || !current()) return;
      const last = messages.at(-1);
      // Pi 1.10 prepends a system prompt or tool declaration on fresh runs.
      // Skip only this metadata, never another request or extension message.
      const first = messages[0]?.role === "system" ? 1 : 0;
      if (!pending.accepted || pending.interleaved || !matches(messages[first], pending) ||
          messages.slice(first + 1).some(m => m.role !== "assistant" && m.role !== "toolResult" && !(m.role === 'custom' && (m.customType === 'context-breadcrumbs' || m.customType === 'voice-transcript'))) ||
          last?.role !== "assistant") return finish();
      // A clipped answer could omit a qualification or reverse its meaning.
      const text = voiceText(last);
      finish(text && text.isWellFormed() && Buffer.byteLength(text) <= 1400 ? text.trim() : undefined);
    },
    settled() {
      // Pi 1.10 reports idle *during* settled handlers, when sends would be deferred.
      // Keep a grace period for other hooks; ZMX publication is fenced separately.
      idleAfter = performance.now() + 3000;
      finish();
    },
    invalidate,
  };
}

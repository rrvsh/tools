import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createConnection, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

export default function wetware(pi: ExtensionAPI) {
  let channel: Socket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let pulse: ReturnType<typeof setInterval> | undefined;
  let redraw: ReturnType<typeof setTimeout> | undefined;
  let context: ExtensionContext | undefined;
  let runtime = "";
  let live = "";
  let blocked = false;
  let compacting = false;
  let starting = false;

  function publish() {
    if (!context || !channel?.writable || channel.connecting || channel.writableNeedDrain) return;
    const turns: {role: string; text: string; streaming?: boolean}[] = [];
    let remaining = 240000;
    const branch = context.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0 && remaining > 0 && turns.length < 100; i--) {
      const entry = branch[i];
      if (entry.type !== "message") continue;
      const {role, content} = entry.message;
      const output = role === "toolResult" && entry.message.toolName === "bash";
      if (role !== "assistant" && role !== "user" && !output) continue;
      const text = typeof content === "string" ? content :
        content.map(part => part.type === "text" ? part.text : "").join("");
      if (!text.trim()) continue;
      if (role === "user" && /^(?:<task-notification>|<pi_subagents_|\[context-breadcrumbs\]|The conversation history before this point was compacted)/.test(text.trim())) continue;
      turns.push({role:output ? "output" : role, text: text.slice(0, remaining)});
      remaining -= text.length;
    }
    turns.reverse();
    if (live) turns.push({role:"assistant", text:live.slice(0,64000), streaming:true});
    const status = blocked || compacting ? "waiting" : starting || !context.isIdle() || context.hasPendingMessages() ? "working" : "idle";
    channel.write(JSON.stringify({runtime, status, turns}) + "\n");
  }

  function connect() {
    const socket = createConnection(process.env.WETWARE_SOCKET!);
    channel = socket;
    socket.on("connect", publish);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (channel === socket && context) retry = setTimeout(connect, 1500);
    });
    // readline re-emits socket errors, including ECONNREFUSED during a daemon restart.
    const lines = createInterface({input:socket});
    lines.on("error", () => socket.destroy());
    lines.on("line", line => {
      if (channel !== socket || !context) return;
      try {
        const msg = JSON.parse(line);
        if (msg.runtime !== runtime || blocked || compacting || starting || !context.isIdle() ||
            context.hasPendingMessages() || !msg.text?.trim()) {
          socket.write("false\n");
          return;
        }
        // Web text is a prompt, never an extension command or template.
        starting = true;
        pi.sendUserMessage(msg.text, {expandPromptTemplates:false});
        socket.write("true\n");
        publish();
      } catch {
        starting = false;
        socket.write("false\n");
      }
    });
  }

  pi.on("session_start", (_,ctx) => {
    if (ctx.mode !== "tui" || !process.env.WETWARE_TERMINAL || process.env.ZMX_SESSION !== process.env.WETWARE_TERMINAL ||
        !process.env.WETWARE_SOCKET || ctx.sessionManager.getSessionId() !== process.env.WETWARE_ID) return;
    context = ctx;
    runtime = randomUUID();
    connect();
    pulse = setInterval(publish, 5000);
  });
  pi.on("agent_start", () => { starting = false; publish(); });
  pi.on("agent_settled", () => { starting = false; live = ""; publish(); });
  pi.on("message_update", event => {
    const delta = event.assistantMessageEvent;
    if (delta.type !== "text_delta") return;
    if (live.length < 64000) live += delta.delta;
    redraw ??= setTimeout(() => { redraw = undefined; publish(); }, 100);
  });
  pi.on("message_end", () => { live = ""; });
  pi.on("session_before_compact", () => { compacting = true; publish(); });
  pi.on("session_compact", () => { compacting = false; publish(); });
  pi.on("session_compact_failed", () => { compacting = false; publish(); });
  pi.on("ui_prompt_start", () => { blocked = true; publish(); });
  pi.on("ui_prompt_end", () => { blocked = false; publish(); });
  pi.on("session_shutdown", () => {
    context = undefined;
    clearInterval(pulse);
    clearTimeout(retry);
    clearTimeout(redraw);
    channel?.destroy();
  });
}

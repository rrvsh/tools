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

  let jobs = 0,
    agents = 0;
  const tools = new Map<string, string>();
  const consumed: string[] = [];
  type Item = {
    id: string;
    text: string;
    mode: "steer" | "followUp";
    submitted: boolean;
    failed: boolean;
  };
  const queue: Item[] = [];
  let resume: ReturnType<typeof setTimeout> | undefined;
  let waitForIdle = false;
  let startedAt = 0;

  // Pi rejects sends inside manual session_compact handlers. Wait for actual idle.
  function pump() {
    if (!context || compacting || blocked || starting) return;
    clearTimeout(resume);
    if (waitForIdle && !context.isIdle()) {
      resume = setTimeout(pump, 100);
      return;
    }
    waitForIdle = false;
    for (const item of queue) {
      if (item.submitted || item.failed) continue;
      starting = context.isIdle();
      startedAt = Date.now();
      item.submitted = true;
      try {
        pi.sendUserMessage(item.text, { deliverAs: item.mode, expandPromptTemplates: false });
      } catch {
        item.failed = true;
        starting = false;
      }
      if (starting) break;
    }
    publish();
  }

  function publish() {
    if (!context || !channel?.writable || channel.connecting || channel.writableNeedDrain) return;
    const turns: { role: string; text: string; streaming?: boolean; tool?: string }[] = [];
    let remaining = 240000;
    const branch = context.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0 && remaining > 0 && turns.length < 100; i--) {
      const entry = branch[i];
      if (entry.type !== "message") continue;
      const { role, content } = entry.message;
      const output = role === "toolResult";
      if (role !== "assistant" && role !== "user" && !output) continue;
      const text =
        typeof content === "string"
          ? content
          : content.map((part) => (part.type === "text" ? part.text : "")).join("");
      if (!text.trim()) continue;
      if (
        role === "user" &&
        /^(?:<task-notification>|<pi_subagents_|\[context-breadcrumbs\]|The conversation history before this point was compacted)/.test(
          text.trim(),
        )
      )
        continue;
      turns.push({
        role: output ? "output" : role,
        text: text.slice(0, remaining),
        ...(output ? { tool: entry.message.toolName } : {}),
      });
      remaining -= text.length;
    }
    turns.reverse();
    if (live) turns.push({ role: "assistant", text: live.slice(0, 64000), streaming: true });
    const status = compacting
      ? "compacting"
      : starting || blocked || !context.isIdle() || context.hasPendingMessages()
        ? "working"
        : "idle";
    channel.write(
      JSON.stringify({
        runtime,
        status,
        turns,
        controls: true,
        consumed,
        queue,
        activity: { jobs, agents, tools: [...tools.values()] },
      }) + "\n",
    );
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
    const lines = createInterface({ input: socket });
    lines.on("error", () => socket.destroy());
    lines.on("line", (line) => {
      if (channel !== socket || !context) return;
      try {
        const msg = JSON.parse(line);
        if (
          msg.runtime !== runtime ||
          context.sessionManager.getSessionId() !== process.env.WETWARE_ID
        ) {
          socket.write("false\n");
          return;
        }
        if (msg.mode === "abort") {
          if (compacting || context.isIdle()) {
            socket.write("false\n");
            return;
          }
          context.abort();
          socket.write("true\n");
          return;
        }
        const id = msg.id || randomUUID();
        if (
          typeof msg.text !== "string" ||
          !msg.text.trim() ||
          msg.text.length > 12000 ||
          typeof id !== "string" ||
          id.length > 80 ||
          !["steer", "followUp", "", undefined].includes(msg.mode)
        ) {
          socket.write("false\n");
          return;
        }
        if (!queue.some((item) => item.id === id) && !consumed.includes(id)) {
          if (queue.length >= 24) {
            socket.write("false\n");
            return;
          }
          queue.push({
            id,
            text: msg.text,
            mode: msg.mode || "steer",
            submitted: false,
            failed: false,
          });
          pump();
        }
        socket.write("true\n");
        publish();
      } catch {
        socket.write("false\n");
      }
    });
  }

  pi.on("session_start", (_, ctx) => {
    if (
      ctx.mode !== "tui" ||
      !process.env.WETWARE_TERMINAL ||
      process.env.ZMX_SESSION !== process.env.WETWARE_TERMINAL ||
      !process.env.WETWARE_SOCKET ||
      ctx.sessionManager.getSessionId() !== process.env.WETWARE_ID
    )
      return;
    context = ctx;
    runtime = randomUUID();
    connect();
    pulse = setInterval(() => {
      // Never replay a fire-and-forget send that did not produce a user turn.
      if (
        !blocked &&
        !compacting &&
        context?.isIdle() &&
        !context.hasPendingMessages() &&
        Date.now() - startedAt > 5000
      ) {
        starting = false;
        for (const item of queue) if (item.submitted) item.failed = true;
        pump();
      } else publish();
    }, 5000);
  });
  pi.events.on("wetware:activity", (data) => {
    const a = data as { jobs: number; agents: number };
    if (!a || !Number.isSafeInteger(a.agents) || !Number.isSafeInteger(a.jobs)) return;
    if (jobs === a.jobs && agents === a.agents) return;
    jobs = a.jobs;
    agents = a.agents;
    publish();
  });
  pi.on("tool_execution_start", (e) => {
    tools.set(e.toolCallId, e.toolName);
    publish();
  });
  pi.on("tool_execution_end", (e) => {
    tools.delete(e.toolCallId);
    publish();
  });
  pi.on("message_start", ({ message }) => {
    if (message.role !== "user") return;
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    const index = queue.findIndex((item) => item.submitted && item.text === text);
    if (index < 0) return;
    consumed.push(queue.splice(index, 1)[0].id);
    if (consumed.length > 100) consumed.shift();
    publish();
  });
  pi.on("agent_start", () => {
    starting = false;
    pump();
  });
  pi.on("agent_settled", () => {
    starting = false;
    live = "";
    pump();
  });
  pi.on("message_update", (event) => {
    const delta = event.assistantMessageEvent;
    if (delta.type !== "text_delta") return;
    const first = !live;
    if (live.length < 64000) live += delta.delta;
    if (first) publish();
    else
      redraw ??= setTimeout(() => {
        redraw = undefined;
        publish();
      }, 40);
  });
  pi.on("message_end", () => {
    live = "";
  });
  pi.on("session_before_compact", () => {
    waitForIdle = !!context?.isIdle();
    compacting = true;
    publish();
  });
  const finishCompaction = () => {
    compacting = false;
    publish();
    pump();
  };
  pi.on("session_compact", finishCompaction);
  pi.on("session_compact_failed", finishCompaction);
  pi.on("ui_prompt_start", () => {
    blocked = true;
    publish();
  });
  pi.on("ui_prompt_end", () => {
    blocked = false;
    pump();
  });
  pi.on("session_shutdown", () => {
    context = undefined;
    clearInterval(pulse);
    clearTimeout(retry);
    clearTimeout(redraw);
    clearTimeout(resume);
    queue.length = consumed.length = 0;
    tools.clear();
    live = "";
    starting = blocked = compacting = waitForIdle = false;
    channel?.destroy();
  });
}

import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type Command = {
  op: string;
  session: string;
  request: string;
  runtime: string;
  turn?: string;
  leaf?: string;
  text: string;
  mode: "steer" | "followUp";
  before?: string;
};
type Part = { type: string; text?: string };
type Message = {
  role: string;
  content: string | Part[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  errorMessage?: string;
};
function visible(m: Message) {
  const parts =
    typeof m.content === "string"
      ? [{ type: "text", text: m.content }]
      : m.content;
  return {
    text:
      parts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n") ||
      m.errorMessage ||
      "",
  };
}
export default function wetware(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  // One socket per Pi process, even if the extension is loaded twice.
  const marker = Symbol.for("wetware.v05.active");
  const owner = globalThis as typeof globalThis & { [marker]?: string };
  const root = homedir() + "/.local/state/wetware-v05";
  let ctx: ExtensionContext | undefined,
    runtime = "",
    socket = "",
    turn = "",
    aborting = "",
    streaming = "",
    compacting = false,
    waiting = false,
    blocked = false,
    starting = false;
  let jobs = 0,
    agents = 0,
    seq = 0;
  const watchers = new Set<Socket>(),
    tools = new Map<string, { name: string; start: number }>(),
    elapsed = new Map<string, number>();
  const queue = new Map<
    string,
    Command & { submitted?: boolean; failed?: boolean }
  >();
  // A later Stop must not replay a request cancelled by Escape in a previous run.
  let submittedThisRun = new WeakSet<Command>();
  let update: NodeJS.Timeout | undefined, pulse: NodeJS.Timeout | undefined;
  function status() {
    const sm = ctx!.sessionManager;
    return {
      pid: process.pid,
      id: sm.getSessionId(),
      name:
        sm.getSessionName() ||
        process.env.WW_START_NAME ||
        process.env.ZMX_SESSION ||
        sm.getSessionId(),
      runtime,
      turn,
      seq,
      leaf: sm.getLeafId(),
      terminal: process.env.ZMX_SESSION,
      state: compacting
        ? "compacting"
        : blocked
          ? "prompt"
          : starting || !ctx!.isIdle()
            ? "working"
            : jobs || agents
              ? "background"
              : "idle",
      jobs,
      agents,
      tools: [...tools.values()],
    };
  }
  function snapshot(before?: string) {
    const branch = ctx!.sessionManager.getBranch();
    const end = before
      ? branch.findIndex((e) => e.id === before)
      : branch.length;
    const entries = [];
    let total = 0;
    for (
      let i = end - 1;
      i >= 0 && entries.length < 100 && total < 700000;
      i--
    ) {
      const entry = branch[i];
      if (
        entry.type === "custom_message" &&
        entry.customType === "wetware.prompt"
      ) {
        const text = typeof entry.content === "string" ? entry.content : "";
        const request = (entry.details as { request?: string })?.request;
        if (request) queue.delete(request);
        entries.push({
          id: entry.id,
          parent: entry.parentId,
          time: entry.timestamp,
          role: "user",
          text,
          request,
        });
        total += text.length;
        continue;
      }
      if (entry.type !== "message") continue;
      const m = entry.message as Message;
      if (!["user", "assistant", "toolResult"].includes(m.role)) continue;
      const { text } = visible(m);
      if (!text && m.role !== "toolResult") continue;
      total += text.length;
      entries.push({
        id: entry.id,
        parent: entry.parentId,
        time: entry.timestamp,
        role: m.role,
        text: text.slice(0, 500000),
        truncated: text.length > 500000,
        tool: m.toolName,
        failed: m.isError,
        duration: elapsed.get(m.toolCallId || ""),
      });
    }
    return {
      ...status(),
      entries: entries.reverse(),
      streaming,
      queue: [...queue.values()],
    };
  }
  function changed() {
    seq++;
    if (!ctx || !watchers.size || update) return;
    update = setTimeout(() => {
      update = undefined;
      if (!ctx) return;
      const line = JSON.stringify(snapshot()) + "\n";
      for (const w of watchers)
        if (w.writableLength > 4000000) w.destroy();
        else w.write(line);
    }, 45);
  }
  function pump() {
    if (
      !ctx ||
      aborting ||
      blocked ||
      compacting ||
      starting ||
      (waiting && !ctx.isIdle())
    )
      return;
    waiting = false;
    for (const item of queue.values()) {
      if (item.submitted || item.failed) continue;
      item.submitted = true;
      submittedThisRun.add(item);
      starting = ctx.isIdle();
      // Pi normalises text parts. A custom entry keeps the receipt outside model-visible text.
      try {
        pi.sendMessage(
          {
            customType: "wetware.prompt",
            content: item.text,
            display: true,
            details: { request: item.request },
          },
          { deliverAs: item.mode, triggerTurn: true },
        );
      } catch {
        item.failed = true;
        starting = false;
      }
      changed();
      if (starting) break;
    }
  }
  const server = createServer((s) => {
    let input = "";
    s.on("error", () => s.destroy());
    s.on("close", () => watchers.delete(s));
    s.setEncoding("utf8");
    s.on("data", (chunk) => {
      input += chunk;
      if (input.length > 100000) {
        s.destroy();
        return;
      }
      if (!input.includes("\n")) return;
      s.removeAllListeners("data");
      const reply = (v: unknown) => s.end(JSON.stringify(v) + "\n");
      try {
        const cmd = JSON.parse(input) as Command;
        if (!ctx) {
          s.destroy();
          return;
        }
        if (cmd.op === "status") {
          reply(status());
          return;
        }
        if (cmd.op === "snapshot") {
          reply(snapshot(cmd.before));
          return;
        }
        if (cmd.op === "watch") {
          watchers.add(s);
          s.write(JSON.stringify(snapshot()) + "\n");
          return;
        }
        if (
          cmd.runtime !== runtime ||
          cmd.session !== ctx.sessionManager.getSessionId()
        ) {
          reply({ state: "rejected" });
          return;
        }
        if (
          cmd.op === "send" &&
          typeof cmd.text === "string" &&
          cmd.text.trim() &&
          cmd.text.length <= 32000 &&
          queue.size < 24 &&
          ["steer", "followUp"].includes(cmd.mode)
        ) {
          if (
            cmd.leaf &&
            !ctx.sessionManager.getBranch().some((e) => e.id === cmd.leaf)
          ) {
            reply({ state: "rejected" });
            return;
          }
          queue.set(cmd.request, cmd);
          reply({ state: "queued" });
          changed();
          pump();
          return;
        }
        if (cmd.op === "rename") {
          pi.setSessionName(cmd.text);
          changed();
        } else if (cmd.op === "abort" && cmd.turn && turn === cmd.turn) {
          aborting = turn;
          try {
            ctx.abort();
          } catch (error) {
            aborting = "";
            throw error;
          }
        } else if (
          cmd.op === "stop" &&
          ctx.isIdle() &&
          !starting &&
          !compacting &&
          !blocked &&
          !jobs &&
          !agents &&
          ![...queue.values()].some((item) => !item.failed)
        ) {
          setTimeout(() => {
            if (
              ctx?.isIdle() &&
              cmd.runtime === runtime &&
              ![...queue.values()].some((item) => !item.failed)
            )
              ctx.shutdown();
          }, 150);
        } else {
          reply({ state: "rejected" });
          return;
        }
        reply({ state: "accepted" });
      } catch {
        s.destroy();
      }
    });
  });
  server.on("error", () => {
    for (const w of watchers) w.destroy();
  });
  pi.on("session_start", (_, c) => {
    if (c.mode !== "tui" || owner[marker]) return;
    ctx = c;
    runtime = randomUUID();
    owner[marker] = runtime;
    process.env.WETWARE_SESSION_ID = c.sessionManager.getSessionId();
    process.env.WETWARE_RUNTIME = runtime;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    socket = root + "/" + runtime.slice(0, 16) + ".pi";
    server.listen(socket);
    pulse = setInterval(() => {
      if (!ctx) return;
      if (ctx.isIdle() && !ctx.hasPendingMessages() && !compacting) {
        if (starting) {
          starting = false;
          for (const item of queue.values())
            if (item.submitted) item.failed = true;
        }
        pump();
      }
    }, 3500);
  });
  pi.on("session_shutdown", () => {
    if (!ctx) return;
    if (owner[marker] === runtime) {
      delete owner[marker];
      delete process.env.WETWARE_SESSION_ID;
      delete process.env.WETWARE_RUNTIME;
    }
    ctx = undefined;
    clearInterval(pulse);
    clearTimeout(update);
    update = undefined;
    for (const w of watchers) w.destroy();
    watchers.clear();
    if (server.listening) server.close();
    if (socket) rmSync(socket, { force: true });
    queue.clear();
    submittedThisRun = new WeakSet();
    tools.clear();
    aborting = turn = streaming = "";
    waiting = starting = compacting = blocked = false;
  });
  pi.on("agent_start", () => {
    turn = randomUUID();
    starting = false;
    changed();
    pump();
  });
  pi.on("agent_settled", ({ aborted }) => {
    // Stop can discard Pi's queue. message_start already removed delivered requests.
    if (
      aborting &&
      aborting === turn &&
      aborted &&
      ctx?.isIdle() &&
      !ctx.hasPendingMessages()
    ) {
      for (const item of queue.values())
        if (submittedThisRun.has(item) && !item.failed) item.submitted = false;
    }
    submittedThisRun = new WeakSet();
    aborting = "";
    turn = streaming = "";
    starting = false;
    changed();
    pump();
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "custom" && message.customType === "wetware.prompt") {
      const id = (message.details as { request: string }).request;
      queue.delete(id);
    }
    changed();
  });
  pi.on("message_update", ({ assistantMessageEvent: e }) => {
    if (e.type === "text_delta") {
      streaming += e.delta;
      changed();
    }
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant") streaming = "";
    changed();
  });
  pi.on("session_before_compact", () => {
    compacting = true;
    waiting = ctx?.isIdle() ?? true;
    changed();
  });
  const compacted = () => {
    compacting = false;
    changed();
    setTimeout(pump, 120);
  };
  pi.on("session_compact", compacted);
  pi.on("session_compact_failed", compacted);
  pi.on("ui_prompt_start", () => {
    blocked = true;
    changed();
  });
  pi.on("ui_prompt_end", () => {
    blocked = false;
    changed();
    pump();
  });
  pi.on("session_tree", () => changed());
  pi.on("session_info_changed", () => changed());
  pi.on("tool_execution_start", (e) => {
    tools.set(e.toolCallId, { name: e.toolName, start: Date.now() });
    changed();
  });
  pi.on("tool_execution_end", (e) => {
    const t = tools.get(e.toolCallId);
    if (t) elapsed.set(e.toolCallId, Date.now() - t.start);
    tools.delete(e.toolCallId);
    changed();
  });
  pi.events.on("wetware:activity", (data) => {
    const d = data as { jobs: number; agents: number };
    if (Number.isInteger(d?.jobs) && Number.isInteger(d.agents)) {
      jobs = d.jobs;
      agents = d.agents;
      changed();
    }
  });
}

import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Turn = {
  label: string; text: string; id?: string; start?: number; end?: number;
  tool?: boolean; pending?: boolean; failed?: boolean;
};
type Block = { type: string; text?: string; name?: string };
type Content = string | readonly Block[];
const limit = 16000;

// A lone surrogate survives JSON.stringify but cannot be decoded by serde_json.
function bounded(text: string, max: number) {
  const end = text.length > max && /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
  return text.slice(0, end).toWellFormed();
}

function display(content: Content) {
  const text = typeof content === "string" ? content : content.map(block => {
    switch (block.type) {
      case "text": return block.text;
      case "image": return "[image]";
      case "toolCall": return "";
      case "thinking": case "redactedThinking": return "";
      default: return "[unsupported content]";
    }
  }).filter(Boolean).join("\n");
  return bounded(text, limit) + (text.length > limit ? "\n[truncated]" : "");
}

// Project UI content only. Never forward event objects, arguments, details or private blocks.
export function conversation(ctx: ExtensionContext, count: number) {
  const turns: Turn[] = [];
  const entries = ctx.sessionManager.getBranch();
  // Walking backwards encounters the result before its call. Keep one disclosure per ID.
  const results = new Map<string, Turn>();
  let budget = 350000;
  let i = entries.length;
  while (i && turns.length < count && budget > 0) {
    const e = entries[--i];
    const at = Date.parse(e.timestamp) || undefined;
    let turn: Turn | undefined;
    if (e.type === "message") {
      const m = e.message;
      if (m.role === "user" || m.role === "assistant") {
        const text = display(m.content);
        if (m.role === "user" && /^(<pi_subagents_|<task-notification>|\[context-breadcrumbs\]|The conversation history before this point was compacted)/.test(text.trim())) continue;
        if (m.role === "assistant" && Array.isArray(m.content)) {
          for (const block of [...m.content].reverse()) {
            if (block.type !== "toolCall") continue;
            const result = results.get(block.id);
            if (result) {
              result.start = at;
              results.delete(block.id);
            } else if (turns.length < count) {
              turns.push({ id: block.id, label: "> " + bounded(block.name, 100), text: "",
                tool: true, start: at, pending: true });
            }
          }
          if (turns.length >= count && text) { i++; break; }
        }
        turn = { label: m.role === "user" ? "You" : "Pi", text };
      } else if (m.role === "toolResult") {
        turn = { id: m.toolCallId, label: "> " + bounded(m.toolName, 100),
          text: display(m.content) || "[no output]", tool: true, failed: m.isError };
        results.set(m.toolCallId, turn);
      } else if (m.role === "bashExecution") {
        turn = { label: "> bash", text: display(m.output) };
      }
    } else if (e.type === "custom_message" && e.display) {
      turn = { label: "> " + bounded(e.customType, 100), text: display(e.content) };
    } else if (e.type === "compaction" || e.type === "branch_summary") {
      turn = { label: "Session", text: e.type === "compaction" ? "Compacted" : "Branch summary" };
    }
    if (turn?.text) {
      budget -= turn.text.length;
      turn.id ??= e.id;
      turn.start ??= at;
      turn.end = at;
      turns.push(turn);
    }
  }
  return { messages: turns.reverse(), more: i > 0 && budget > 0 && count < 256 };
}

type WebMessage = {
  text: string;
  mode: "steer" | "followUp";
  submitted?: boolean;
  failed?: boolean;
};

export function registerChat(pi: ExtensionAPI, blocked: () => boolean) {
  let close: (() => void) | undefined;
  let update: ((liveOnly: boolean) => void) | undefined;
  let live = "";
  let surface: { id: string; session: string; action: string; path?: string; label?: string } | undefined;
  let currentSession: string | undefined;
  pi.registerTool({
    name: "conversation_surface",
    label: "Conversation surface",
    description: "Show or hide this conversation’s Pi Web pane. Show takes an absolute HTML or media path in a dedicated ~/Agents/artifacts subdirectory. HTML shares supported files beneath its directory. Never use a directory containing private data. Cannot pin, forget or control global surfaces.",
    parameters: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: ["show", "hide"] },
        path: { type: "string", description: "Absolute artifact path for show" },
        label: { type: "string", description: "Optional short title for show" },
      },
    },
    executionMode: "sequential",
    async execute(_id, params, signal, _progress, ctx) {
      const { action, path, label } = params as { action: string; path?: string; label?: string };
      const session = ctx.sessionManager.getSessionId();
      if (signal?.aborted || ctx.signal?.aborted || !update || currentSession !== session)
        throw Error("No active web bridge for this conversation.");
      if (action === "show") {
        const prefix = join(homedir(), "Agents/artifacts") + "/";
        const parts = path?.slice(prefix.length).split("/");
        if (!path?.startsWith(prefix) || !parts || parts.length < 2 ||
            parts.some(part => !part || part.startsWith(".")) || Buffer.byteLength(path) > 4096 ||
            !/\.(html?|png|jpe?g|webp|gif|avif|flac|mp3|m4a|wav|ogg|opus|mp4|webm|mov)$/i.test(path))
          throw Error("Use a supported file in a dedicated artifact directory.");
        const info = lstatSync(path);
        if (!info.isFile() || info.nlink !== 1 || realpathSync(path) !== path)
          throw Error("Expected a regular artifact, not a link.");
      } else if (action !== "hide" || path !== undefined || label !== undefined) {
        throw Error("Hide takes only an action.");
      }
      surface = { id: randomUUID(), session, action, path, label: label && bounded(label.trim(), 100) };
      update(false);
      return { content: [{ type: "text", text: "Requested " + action + " for this conversation. Browser display is not confirmed." }], details: {} };
    },
  });
  let compacting = false;
  let starting = false;
  let waitForIdle = false;
  let pump: (() => void) | undefined;
  const queue: WebMessage[] = [];
  pi.on("message_start", ({ message }) => {
    if (message.role !== "user") return;
    const text = display(message.content);
    // Match Pi's own queue consumption order for repeated text.
    let index = queue.findIndex(item => item.submitted && item.mode === "steer" && item.text === text);
    if (index < 0) index = queue.findIndex(item => item.submitted && item.text === text);
    if (index >= 0) {
      queue.splice(index, 1);
      update?.(false);
    }
  });
  pi.on("message_update", e => {
    if (!update || e.message.role !== "assistant") return;
    live = display(e.message.content);
    update(true);
  });
  for (const event of ["message_end", "agent_start", "agent_settled", "session_tree", "session_compact",
    "session_compact_failed", "ui_prompt_end", "ui_prompt_start", "session_before_compact"] as const) {
    pi.on(event, result => {
      if (event === "session_before_compact") compacting = true;
      if (event === "session_compact" || event === "session_compact_failed") {
        compacting = false;
        // Pi awaits every extension before releasing its manual compaction guard.
        // A single setImmediate can still run before the remaining hooks finish.
        waitForIdle = result.reason === "manual";
      }
      if (event === "agent_start") waitForIdle = false;
      if (event === "agent_start" || event === "agent_settled") starting = false;
      if (event !== "message_end" && pump) setImmediate(pump);
      if (event === "message_end" || event === "session_tree" || event === "agent_settled") live = "";
      update?.(false);
    });
  }

  return {
    stop() {
      close?.();
      close = update = pump = undefined;
      currentSession = surface = undefined;
      live = "";
      starting = compacting = waitForIdle = false;
      queue.length = 0;
    },
    start(ctx: ExtensionContext, name: string) {
      if (ctx.mode !== "tui" || !ctx.hasUI || process.env.PI_WEB_DISABLE === "1") return;
      const dir = join(homedir(), ".local/state/zmx-threads/chat");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077))
        throw Error("Unsafe chat directory");
      const path = join(dir, process.pid + ".sock");
      rmSync(path, { force: true });
      const runtime = randomUUID();
      const session = ctx.sessionManager.getSessionId();
      currentSession = session;
      const sent = new Map<string, string>();
      const clients = new Set<Socket>();
      const viewers = new Map<Socket, number>();
      let active = true;
      let timer: NodeJS.Timeout | undefined;
      let full = false;
      let revision = 0;
      const valid = () => active && ctx.sessionManager.getSessionId() === session;
      const busy = () => blocked() || compacting || !ctx.isIdle() || ctx.hasPendingMessages();
      const snapshot = (count: number) => ({
        ...conversation(ctx, count), busy: busy(), live, revision, surface,
        queue: queue.map(({ text, mode, failed }) => ({ text, mode, failed })),
      });

      // Pi's terminal buffers input during compaction, but the extension API rejects it.
      // Keep that buffer with the runtime, independent of open browser connections.
      let check: NodeJS.Timeout | undefined;
      let resume: NodeJS.Timeout | undefined;
      pump = () => {
        if (!valid() || compacting || starting) return;
        clearTimeout(resume);
        if (waitForIdle && !ctx.isIdle()) {
          resume = setTimeout(pump!, 100);
          resume.unref();
          return;
        }
        waitForIdle = false;
        for (const item of queue) {
          if (item.submitted || item.failed) continue;
          const idle = ctx.isIdle();
          if (idle && blocked()) return;
          item.submitted = true;
          starting = idle;
          try {
            pi.sendUserMessage(item.text, { deliverAs: item.mode, expandPromptTemplates: false });
          } catch {
            item.failed = true;
            starting = false;
          }
          // One idle prompt starts the run; submit the rest once it is streaming.
          if (starting) break;
        }
        update?.(false);
        clearTimeout(check);
        if (queue.some(item => item.submitted && !item.failed)) {
          // The extension API is fire-and-forget. Never silently resubmit an
          // unconfirmed message after an abort or an asynchronous input failure.
          check = setTimeout(() => {
            if (!valid() || compacting || busy()) return;
            starting = false;
            for (const item of queue) if (item.submitted) item.failed = true;
            pump?.();
          }, 5000);
          check.unref();
        }
      };

      // Don't await a browser or make a slow reader part of the model's critical path.
      update = liveOnly => {
        if (!viewers.size) return;
        full ||= !liveOnly;
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (!valid()) return;
          revision++;
          const frames = new Map<number, string>();
          for (const [client, count] of viewers) {
            try {
              if (client.writableLength > 4_000_000) { client.destroy(); continue; }
              if (!frames.has(count)) frames.set(count, JSON.stringify(full ? snapshot(count) : { live, revision }) + "\n");
              client.write(frames.get(count)!);
            } catch { client.destroy(); }
          }
          full = false;
        }, 80);
        timer.unref();
      };

      const server = createServer(socket => {
        clients.add(socket);
        socket.once("close", () => { clients.delete(socket); viewers.delete(socket); });
        socket.on("error", () => socket.destroy());
        socket.setTimeout(4000, () => socket.destroy());
        let data = "";
        socket.setEncoding("utf8");
        socket.on("data", chunk => {
          data += chunk;
          if (data.length > 65536) return socket.destroy();
          if (!data.includes("\n")) return;
          socket.removeAllListeners("data");
          const reply = (result: object) => socket.end(JSON.stringify(result) + "\n");
          try {
            const req = JSON.parse(data);
            if (!valid()) return socket.destroy();
            if (req.op === "identify") return reply({ name, runtime, session });
            if (req.runtime !== runtime) return socket.destroy();
            if (req.op === "watch") {
              const count = req.count;
              if (!Number.isInteger(count) || count < 1 || count > 256) return socket.destroy();
              socket.setTimeout(0);
              viewers.set(socket, count);
              socket.write(JSON.stringify(snapshot(count)) + "\n");
              return;
            }
            const { key, text } = req;
            if (req.op !== "send" || typeof key !== "string" || !/^[a-f0-9]{32}$/.test(key) ||
                typeof text !== "string" || !text.trim() || text.length > 8000) return socket.destroy();
            const mode = req.mode ?? "steer";
            if (mode !== "steer" && mode !== "followUp") return socket.destroy();
            const fingerprint = JSON.stringify([mode, text]);
            if (sent.has(key)) return reply({ accepted: sent.get(key) === fingerprint });
            if (queue.length >= 32 || (req.mode === undefined && (busy() || queue.length)))
              return reply({ accepted: false });
            const item: WebMessage = { text, mode };
            const follow = queue.findIndex(entry => !entry.submitted && entry.mode === "followUp");
            if (mode === "steer" && follow >= 0) queue.splice(follow, 0, item);
            else queue.push(item);
            pump?.();
            if (item.failed) {
              queue.splice(queue.indexOf(item), 1);
              return reply({ accepted: false });
            }
            sent.set(key, fingerprint);
            if (sent.size > 128) sent.delete(sent.keys().next().value!);
            update?.(false);
            return reply({ accepted: true });
          } catch { socket.destroy(); }
        });
      });
      server.on("error", () => server.close());
      server.listen(path).unref();
      close = () => {
        active = false;
        clearTimeout(timer);
        clearTimeout(resume);
        clearTimeout(check);
        for (const client of clients) client.destroy();
        server.close();
      };
    },
  };
}

import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Only the harness runs without any extensions that could own child work.
export default function (pi: ExtensionAPI) {
  if (process.env.PI_RELOAD_SMOKE_DIR !== process.cwd()) return;
  const revision = "original";
  let turn = 0;
  let requested = false;

  pi.on("session_start", ({ reason }, ctx) => ctx.ui.notify(`${revision}:start:${reason}`));
  pi.on("session_shutdown", ({ reason }, ctx) => ctx.ui.notify(`${revision}:shutdown:${reason}`));
  pi.on("resources_discover", ({ reason }, ctx) => ctx.ui.notify(`${revision}:discover:${reason}`));

  pi.registerTool({
    name: "smoke_reload",
    label: "Request test reload",
    description: "Request reload after the run settles",
    parameters: Type.Object({}),
    async execute() {
      requested = true;
      // Don't terminate: Pi still owes the model the tool result.
      return { content: [{ type: "text", text: "requested" }], details: {} };
    },
  });
  pi.on("agent_before_settle", (event) => {
    if (turn !== 2) return;
    return {
      entries: [...event.entries, {
        type: "custom_message", customType: "smoke", content: "continue once", display: false,
      }],
      continue: true,
    };
  });
  pi.on("agent_settled", ({ aborted }, ctx) => {
    if (!requested) return;
    requested = false;
    if (aborted || !ctx.isIdle() || ctx.hasPendingMessages()) return;
    pi.sendUserMessage("/smoke-reload", { expandPromptTemplates: true });
  });
  pi.registerCommand("smoke-reload", {
    handler: async (_args, ctx) => {
      if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Unexpected work at reload");
      await ctx.reload();
    },
  });

  // Script the model in process; no transport, credentials or external service.
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  pi.registerProvider("smoke", {
    api: "smoke",
    baseUrl: "https://smoke.invalid",
    apiKey: "unused",
    models: [{
      id: "script",
      name: "Script",
      reasoning: false,
      input: ["text"],
      cost,
      contextWindow: 64000,
      maxTokens: 128,
    }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant",
        api: model.api,
        model: model.id,
        provider: model.provider,
        timestamp: Date.now(),
        stopReason: "pending",
        content: [],
        usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
      };
      stream.push({ type: "start", partial: message });
      if (++turn === 1) {
        const toolCall = {
          type: "toolCall" as const,
          id: "request",
          name: "smoke_reload",
          arguments: {},
        };
        message.content.push(toolCall);
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
        message.stopReason = "toolUse";
      } else {
        const text = turn === 2 ? "post-tool reply" : "continuation";
        message.content.push({ type: "text", text });
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
        message.stopReason = "stop";
      }
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}

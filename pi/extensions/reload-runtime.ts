import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { readActiveSubagents } from "./zmx-status.ts";

// Only the replacement runtime may resume. Keep the handoff out of child environments and history.
const resumeKey = Symbol.for("tools.pi.reload-runtime.resume");
const runtime = globalThis as typeof globalThis & { [resumeKey]?: string };

const idle = (ctx: ExtensionContext) =>
  ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.signal?.aborted;

export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  type Request = {
    sessionId: string;
    signal?: AbortSignal;
    phase: "requested" | "armed" | "checking";
  };
  let request: Request | undefined;
  const cancel = () => {
    request = undefined;
  };
  pi.on("agent_start", cancel);
  pi.on("session_shutdown", cancel);

  pi.registerTool({
    name: "reload_runtime",
    label: "Reload Pi",
    description:
      "Request a Pi reload and resume once after replacement. Wait for every child completion receipt first. " +
      "The active count is only a snapshot, not an atomic guard. Call this tool alone; do not launch concurrent work.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    executionMode: "sequential",
    async execute(_id, _params, signal, _onUpdate, ctx) {
      if (signal?.aborted || ctx.signal?.aborted || ctx.hasPendingMessages()) {
        cancel();
        throw new Error("Reload skipped: aborted or messages pending.");
      }
      request = { sessionId: ctx.sessionManager.getSessionId(), signal, phase: "requested" };
      return {
        content: [{ type: "text", text: "Reload requested, not confirmed. End this turn now." }],
        details: {},
        terminate: true,
      };
    },
  });

  pi.on("agent_settled", (event, ctx) => {
    if (!request) return;
    if (event.aborted || request.signal?.aborted || !idle(ctx)) {
      cancel();
      return;
    }
    if (request.phase !== "requested") return;
    request.phase = "armed";
    // Only commands can reload. Pi dispatches this after all settled handlers finish.
    pi.sendUserMessage("/reload-runtime", { expandPromptTemplates: true });
  });

  pi.registerCommand("reload-runtime", {
    description: "Complete a settled reload_runtime request",
    async handler(_args, ctx) {
      if (request?.phase !== "armed") return;
      const current = request;
      current.phase = "checking";
      if (!idle(ctx) || current.signal?.aborted) {
        cancel();
        return;
      }
      const active = await readActiveSubagents(pi.events).catch(() => undefined);
      if (request !== current) return;
      cancel();
      if (
        active !== 0 ||
        current.signal?.aborted ||
        !idle(ctx) ||
        current.sessionId !== ctx.sessionManager.getSessionId()
      ) {
        ctx.ui.notify("Reload skipped: Pi busy, aborted, or child status not confirmed clear.", "warning");
        return;
      }
      runtime[resumeKey] = current.sessionId;
      try {
        await ctx.reload();
      } finally {
        // A failed reload or missing replacement must not arm a later manual reload.
        delete runtime[resumeKey];
      }
    },
  });

  pi.on("session_start", ({ reason }, ctx) => {
    const sessionId = runtime[resumeKey];
    delete runtime[resumeKey];
    if (reason !== "reload" || !sessionId || sessionId !== ctx.sessionManager.getSessionId()) return;
    if (!idle(ctx)) return;
    pi.sendMessage(
      {
        customType: "reload-complete",
        content: "Pi reloaded. Continue the previously authorized task.",
        display: true,
      },
      { triggerTurn: true },
    );
  });
}

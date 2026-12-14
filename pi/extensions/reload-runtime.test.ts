import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import reloadRuntime from "./reload-runtime.ts";

const originalChild = process.env.PI_SUBAGENT_CHILD;
test.beforeEach(() => {
  delete process.env.PI_SUBAGENT_CHILD;
});
test.afterEach(() => {
  if (originalChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = originalChild;
});

const status = (totalActive: unknown) => ({ success: true, data: { fleet: { totalActive } } });

function harness(extension = reloadRuntime) {
  const bus = new EventEmitter();
  const handlers = new Map<string, (event: unknown, context: unknown) => void>();
  const messages: unknown[] = [];
  const commands: unknown[] = [];
  const state = { sessionId: "one", idle: true, pending: false, reloads: 0 };
  const controller = new AbortController();
  const ctx = {
    sessionManager: { getSessionId: () => state.sessionId },
    ui: { notify() {} },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pending,
    async reload() {
      state.reloads++;
    },
  };
  type Tool = {
    name: string;
    execute: (
      id: string,
      params: object,
      signal: AbortSignal,
      update: undefined,
      context: typeof ctx,
    ) => Promise<{ terminate: boolean }>;
  };
  type Command = { handler: (args: string, context: typeof ctx) => Promise<void> };
  let tool: Tool;
  let command: Command;
  extension({
    events: {
      on(name: string, handler: (data: unknown) => void) {
        bus.on(name, handler);
        return () => bus.off(name, handler);
      },
      emit: bus.emit.bind(bus),
    },
    on: handlers.set.bind(handlers),
    registerTool(definition: Tool) {
      assert.equal(definition.name, "reload_runtime");
      tool = definition;
    },
    registerCommand(name: string, definition: Command) {
      assert.equal(name, "reload-runtime");
      command = definition;
    },
    sendUserMessage: (...args: unknown[]) => commands.push(args),
    sendMessage: (...args: unknown[]) => messages.push(args),
  } as unknown as ExtensionAPI);
  const emit = (name: string, event = {}) => handlers.get(name)!(event, ctx);
  const reply = (response: unknown) => {
    bus.once("subagents:rpc:v1:request", ({ requestId, method }) => {
      assert.equal(method, "status");
      bus.emit(`subagents:rpc:v1:reply:${requestId}`, response);
    });
  };
  return {
    bus,
    state,
    ctx,
    controller,
    messages,
    commands,
    emit,
    reply,
    request: () => tool.execute("id", {}, controller.signal, undefined, ctx),
    dispatch: () => command.handler("", ctx),
  };
}

test("only the replacement runtime resumes the settled request, exactly once", async () => {
  const old = harness();
  await old.dispatch();
  assert.equal(old.state.reloads, 0);
  assert.equal((await old.request()).terminate, true);
  assert.deepEqual(old.commands, []);
  old.emit("agent_settled", { aborted: false });
  old.emit("agent_settled", { aborted: false });
  assert.deepEqual(old.commands, [["/reload-runtime", { expandPromptTemplates: true }]]);
  old.reply(status(0));
  old.ctx.reload = async () => {
    old.state.reloads++;
    old.emit("session_shutdown", { reason: "reload" });
    const module = new URL("./reload-runtime.ts?replacement", import.meta.url);
    const replacement = harness((await import(module.href)).default);
    replacement.emit("session_start", { reason: "reload" });
    replacement.emit("session_start", { reason: "reload" });
    assert.deepEqual(replacement.messages, [
      [
        {
          customType: "reload-complete",
          content: "Pi reloaded. Continue the previously authorized task.",
          display: true,
        },
        { triggerTurn: true },
      ],
    ]);
  };
  await old.dispatch();
  await old.dispatch();
  assert.equal(old.state.reloads, 1);
  assert.deepEqual(old.messages, []);
});

test("active, malformed, failed and missing child status cancel the request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const response of [
    status(1),
    status(-1),
    status("0"),
    status(undefined),
    null,
    { ...status(0), success: false },
    undefined,
  ]) {
    const pi = harness();
    await pi.request();
    pi.emit("agent_settled");
    if (response !== undefined) pi.reply(response);
    const checking = pi.dispatch();
    t.mock.timers.tick(3_000);
    await checking;
    assert.deepEqual(pi.bus.eventNames(), []);
    await pi.dispatch();
    assert.equal(pi.state.reloads, 0);
  }
});

test("pending messages or cancellation block requests and settlement", async () => {
  const pi = harness();
  pi.state.pending = true;
  await assert.rejects(pi.request(), /pending/);
  pi.state.pending = false;
  await pi.request();
  pi.emit("agent_settled", { aborted: true });
  await pi.request();
  pi.state.pending = true;
  pi.emit("agent_settled");
  pi.state.pending = false;
  pi.emit("agent_settled");
  pi.controller.abort();
  await assert.rejects(pi.request(), /aborted/);
  assert.deepEqual(pi.commands, []);
});

test("rechecks idle, pending, abort and session ownership after the child snapshot", async () => {
  for (const change of ["busy", "pending", "abort", "session", "agent_start", "session_shutdown"]) {
    const pi = harness();
    await pi.request();
    pi.emit("agent_settled");
    pi.reply(status(0));
    const checking = pi.dispatch();
    if (change === "busy") pi.state.idle = false;
    else if (change === "pending") pi.state.pending = true;
    else if (change === "abort") pi.controller.abort();
    else if (change === "session") pi.state.sessionId = "two";
    else pi.emit(change);
    await checking;
    assert.equal(pi.state.reloads, 0, change);
  }
});

test("only a matching, idle reload may consume the resume handoff", async () => {
  for (const reason of ["startup", "resume", "fork", "new", "wrong session", "pending"]) {
    const pi = harness();
    const next = harness();
    await pi.request();
    pi.emit("agent_settled");
    pi.reply(status(0));
    pi.ctx.reload = async () => {
      if (reason === "wrong session") next.state.sessionId = "two";
      if (reason === "pending") next.state.pending = true;
      const event = reason === "wrong session" || reason === "pending" ? "reload" : reason;
      next.emit("session_start", { reason: event });
      next.state.sessionId = "one";
      next.state.pending = false;
      next.emit("session_start", { reason: "reload" });
    };
    await pi.dispatch();
    assert.deepEqual(next.messages, [], reason);
  }
});

test("failed or missing replacements cannot resume on a later manual reload", async () => {
  for (const failed of [true, false]) {
    const pi = harness();
    await pi.request();
    pi.emit("agent_settled");
    pi.reply(status(0));
    if (failed) {
      pi.ctx.reload = async () => {
        throw new Error("reload failed");
      };
      await assert.rejects(pi.dispatch(), /reload failed/);
    } else {
      await pi.dispatch();
    }
    const next = harness();
    next.emit("session_start", { reason: "reload" });
    assert.deepEqual(next.messages, []);
  }
});

test("child runtimes register nothing", () => {
  process.env.PI_SUBAGENT_CHILD = "1";
  reloadRuntime({} as ExtensionAPI);
});

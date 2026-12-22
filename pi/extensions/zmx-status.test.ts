import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  clearZmxStatus,
  createZmxStatusExtension,
  publishZmxStatus,
  readActiveSubagents,
  type ZmxPiState,
} from "./zmx-status.ts";

type Handler = (...args: never[]) => unknown;
type EventHandler = (data: unknown) => void;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const createEventBus = () => {
  const handlers = new Map<string, Set<EventHandler>>();
  return {
    on(event: string, handler: EventHandler) {
      const eventHandlers = handlers.get(event) ?? new Set<EventHandler>();
      eventHandlers.add(handler);
      handlers.set(event, eventHandlers);
      return () => eventHandlers.delete(handler);
    },
    emit(event: string, data: unknown) {
      for (const handler of handlers.get(event) ?? []) handler(data);
    },
  };
};

const register = (extension: ReturnType<typeof createZmxStatusExtension>) => {
  const handlers = new Map<string, Handler>();
  const events = createEventBus();
  extension({
    registerTool() {},
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    events,
  } as unknown as ExtensionAPI);
  return { handlers, events };
};

const invoke = async (handlers: Map<string, Handler>, event: string, data = {}) => {
  await handlers.get(event)?.(data as never, {} as never);
  await flush();
};

test("publishes and clears canonical ZMX labels", async () => {
  const invocations: Array<{ args: string[]; prefix: string | undefined }> = [];
  const runner = async (args: string[], options: { env: NodeJS.ProcessEnv }) => {
    invocations.push({ args, prefix: options.env.ZMX_SESSION_PREFIX });
    return {};
  };

  await publishZmxStatus("work-api", "working", 1234, 5678, 2, 3, true, runner);
  await clearZmxStatus("work-api", runner);

  assert.deepEqual(invocations, [
    {
      args: [
        "set",
        "work-api",
        "pi_state=working",
        "pi_pid=1234",
        "pi_heartbeat=5678",
        "pi_subagents=2",
        "pi_bg_tasks=3",
        "pi_compacting=1",
        "pi_prompt=0",
      ],
      prefix: "",
    },
    {
      args: ["set", "work-api", "pi_state=", "pi_pid=", "pi_heartbeat=", "pi_subagents=", "pi_bg_tasks=", "pi_compacting=", "pi_prompt="],
      prefix: "",
    },
  ]);
});

test("reads the active subagent count through RPC", async () => {
  const events = createEventBus();
  events.on("subagents:rpc:v1:request", (raw) => {
    const request = raw as { requestId: string; method: string };
    assert.equal(request.method, "status");
    events.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
      success: true,
      data: { fleet: { totalActive: 3 } },
    });
  });

  assert.equal(await readActiveSubagents(events, 100), 3);
});

test("tracks working, prompts, settlement, heartbeats, and shutdown", async () => {
  const originalSession = process.env.ZMX_SESSION;
  process.env.ZMX_SESSION = "work-api";
  const updates: Array<{
    state: ZmxPiState;
    pid: number;
    heartbeat: number;
    activeSubagents: number;
  }> = [];
  const cleared: string[] = [];
  let intervalCallback: (() => void) | undefined;
  let intervalMs = 0;
  let intervalCleared = false;
  let now = 12_345_000;

  const { handlers } = register(
    createZmxStatusExtension({
      publish: async (_session, state, pid, heartbeat, activeSubagents) =>
        updates.push({ state, pid, heartbeat, activeSubagents }),
      clear: async (session) => {
        cleared.push(session);
      },
      readActiveSubagents: async () => 0,
      now: () => now,
      pid: 4321,
      isSubagentChild: false,
      setInterval: (callback, milliseconds) => {
        intervalCallback = callback;
        intervalMs = milliseconds;
        return { unref() {} } as ReturnType<typeof setInterval>;
      },
      clearInterval: () => {
        intervalCleared = true;
      },
    }),
  );

  try {
    await invoke(handlers, "session_start");
    assert.deepEqual(updates.at(-1), {
      state: "waiting",
      pid: 4321,
      heartbeat: 12_345,
      activeSubagents: 0,
    });
    assert.equal(intervalMs, 10_000);

    await invoke(handlers, "agent_start");
    assert.equal(updates.at(-1)?.state, "working");

    await invoke(handlers, "ui_prompt_start");
    assert.equal(updates.at(-1)?.state, "working");

    await invoke(handlers, "ui_prompt_end");
    assert.equal(updates.at(-1)?.state, "working");

    now = 12_355_000;
    intervalCallback?.();
    await flush();
    assert.deepEqual(updates.at(-1), {
      state: "working",
      pid: 4321,
      heartbeat: 12_355,
      activeSubagents: 0,
    });

    await invoke(handlers, "agent_settled");
    assert.equal(updates.at(-1)?.state, "waiting");

    await invoke(handlers, "ui_prompt_end");
    assert.equal(updates.at(-1)?.state, "waiting");

    await invoke(handlers, "session_shutdown");
    assert.equal(intervalCleared, true);
    assert.deepEqual(cleared, ["work-api"]);
  } finally {
    if (originalSession === undefined) delete process.env.ZMX_SESSION;
    else process.env.ZMX_SESSION = originalSession;
  }
});

test("refreshes registry snapshots across settlement, silent stops and missed notifications", async () => {
  const originalSession = process.env.ZMX_SESSION;
  process.env.ZMX_SESSION = "work-api";
  let running = 0;
  let heartbeat: (() => void) | undefined;
  const updates: [ZmxPiState, number, number][] = [];
  const { handlers, events } = register(
    createZmxStatusExtension({
      isSubagentChild: false,
      readActiveSubagents: async () => 1,
      publish: async (_, state, _pid, _heartbeat, agents, tasks) => {
        updates.push([state, agents, tasks]);
      },
      clear: async () => {},
      setInterval: (callback) => {
        heartbeat = callback;
        return { unref() {} } as ReturnType<typeof setInterval>;
      },
      clearInterval: () => {},
    }),
  );
  events.on("bg-tasks:status-request", () => events.emit("bg-tasks:status", { running }));
  try {
    await invoke(handlers, "session_start");
    await invoke(handlers, "agent_start");
    running = 3;
    await invoke(handlers, "tool_execution_end", { toolName: "bash" });
    assert.deepEqual(updates.at(-1), ["working", 1, 3]);
    await invoke(handlers, "agent_settled");
    assert.deepEqual(updates.at(-1), ["waiting", 1, 3]);
    running = 2;
    await invoke(handlers, "message_end", {
      message: { role: "custom", customType: "bg-task-notification" },
    });
    assert.deepEqual(updates.at(-1), ["waiting", 1, 2]);
    running = 1;
    await invoke(handlers, "tool_execution_end", { toolName: "bg_stop" });
    events.emit("bg-tasks:status", { running: -1 });
    await flush();
    assert.deepEqual(updates.at(-1), ["waiting", 1, 1]);
    running = 0;
    heartbeat?.();
    await flush();
    assert.deepEqual(updates.at(-1), ["waiting", 1, 0]);
    await invoke(handlers, "session_shutdown");
    running = 2;
    await invoke(handlers, "session_start");
    assert.deepEqual(updates.at(-1), ["waiting", 1, 2]);
  } finally {
    await invoke(handlers, "session_shutdown");
    if (originalSession === undefined) delete process.env.ZMX_SESSION;
    else process.env.ZMX_SESSION = originalSession;
  }
});

test("compaction preserves the underlying state and clears on every terminal event", async () => {
  const originalSession = process.env.ZMX_SESSION;
  process.env.ZMX_SESSION = "work-api";
  const updates: [ZmxPiState, boolean][] = [];
  const { handlers } = register(
    createZmxStatusExtension({
      isSubagentChild: false,
      readActiveSubagents: async () => 0,
      publish: async (_, state, _pid, _heartbeat, _agents, _tasks, compacting) => {
        updates.push([state, compacting]);
      },
      clear: async () => {},
    }),
  );
  try {
    await invoke(handlers, "session_start");
    await invoke(handlers, "session_before_compact", { reason: "manual" });
    assert.deepEqual(updates.at(-1), ["waiting", true]);
    await invoke(handlers, "session_compact");
    assert.deepEqual(updates.at(-1), ["waiting", false]);
    await invoke(handlers, "agent_start");
    for (const aborted of [true, false]) {
      await invoke(handlers, "session_before_compact", { reason: "overflow" });
      assert.deepEqual(updates.at(-1), ["working", true]);
      await invoke(handlers, "session_compact_failed", { aborted });
      assert.deepEqual(updates.at(-1), ["working", false]);
    }
    await invoke(handlers, "session_before_compact", { reason: "threshold" });
    await invoke(handlers, "session_shutdown");
    await invoke(handlers, "session_start");
    assert.deepEqual(updates.at(-1), ["waiting", false]);
  } finally {
    await invoke(handlers, "session_shutdown");
    if (originalSession === undefined) delete process.env.ZMX_SESSION;
    else process.env.ZMX_SESSION = originalSession;
  }
});

test("refreshes the active subagent count when jobs change", async () => {
  const originalSession = process.env.ZMX_SESSION;
  process.env.ZMX_SESSION = "work-api";
  const counts: number[] = [];
  let nextCount = 1;
  let refreshCallback: (() => void) | undefined;
  const { handlers, events } = register(
    createZmxStatusExtension({
      publish: async (_session, _state, _pid, _heartbeat, activeSubagents) => {
        counts.push(activeSubagents);
      },
      clear: async () => {},
      readActiveSubagents: async () => nextCount,
      isSubagentChild: false,
      setInterval: () => ({ unref() {} }) as ReturnType<typeof setInterval>,
      clearInterval: () => {},
      setTimeout: (callback) => {
        refreshCallback = callback;
        return { unref() {} } as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {},
    }),
  );

  try {
    await invoke(handlers, "session_start");
    assert.equal(counts.at(-1), 1);

    nextCount = 2;
    events.emit("subagent:jobs-changed", { version: 1 });
    refreshCallback?.();
    await flush();
    assert.equal(counts.at(-1), 2);
  } finally {
    await invoke(handlers, "session_shutdown");
    if (originalSession === undefined) delete process.env.ZMX_SESSION;
    else process.env.ZMX_SESSION = originalSession;
  }
});

test("subagent children do not register shared status handlers", () => {
  const { handlers } = register(createZmxStatusExtension({ isSubagentChild: true }));
  assert.equal(handlers.size, 0);
});

test("does nothing outside ZMX", async () => {
  const originalSession = process.env.ZMX_SESSION;
  delete process.env.ZMX_SESSION;
  let publishes = 0;
  let clears = 0;
  const { handlers } = register(
    createZmxStatusExtension({
      publish: async () => {
        publishes += 1;
      },
      clear: async () => {
        clears += 1;
      },
      readActiveSubagents: async () => 0,
      isSubagentChild: false,
    }),
  );

  try {
    await invoke(handlers, "session_start");
    await invoke(handlers, "agent_start");
    await invoke(handlers, "agent_settled");
    await invoke(handlers, "session_shutdown");
    assert.equal(publishes, 0);
    assert.equal(clears, 0);
  } finally {
    if (originalSession === undefined) delete process.env.ZMX_SESSION;
    else process.env.ZMX_SESSION = originalSession;
  }
});

test("monitoring failures do not escape lifecycle handlers", async () => {
  const originalSession = process.env.ZMX_SESSION;
  process.env.ZMX_SESSION = "work-api";
  const { handlers } = register(
    createZmxStatusExtension({
      publish: async () => {
        throw new Error("unavailable");
      },
      clear: async () => {
        throw new Error("unavailable");
      },
      readActiveSubagents: async () => {
        throw new Error("unavailable");
      },
      isSubagentChild: false,
    }),
  );

  try {
    await invoke(handlers, "session_start");
    await invoke(handlers, "agent_start");
    await invoke(handlers, "agent_settled");
    await invoke(handlers, "session_shutdown");
  } finally {
    if (originalSession === undefined) delete process.env.ZMX_SESSION;
    else process.env.ZMX_SESSION = originalSession;
  }
});

test("shutdown prevents an older queued update from restoring status", async () => {
  const originalSession = process.env.ZMX_SESSION;
  process.env.ZMX_SESSION = "work-api";
  const updates: ZmxPiState[] = [];
  let release: (() => void) | undefined;
  let first = true;
  const { handlers } = register(
    createZmxStatusExtension({
      publish: async (_session, state) => {
        if (first) {
          first = false;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        updates.push(state);
      },
      clear: async () => {},
      readActiveSubagents: async () => 0,
      isSubagentChild: false,
    }),
  );

  try {
    const starting = handlers.get("session_start")?.({} as never, {} as never) as Promise<void>;
    await flush();
    const working = handlers.get("agent_start")?.({} as never, {} as never) as Promise<void>;
    const stopping = handlers.get("session_shutdown")?.({} as never, {} as never) as Promise<void>;
    release?.();
    await Promise.all([starting, working, stopping]);
    assert.deepEqual(updates, ["waiting"]);
  } finally {
    if (originalSession === undefined) delete process.env.ZMX_SESSION;
    else process.env.ZMX_SESSION = originalSession;
  }
});

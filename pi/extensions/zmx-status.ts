import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { registerChat } from "./zmx-chat.ts";
import { listenForMove } from "./zmx-move.ts";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const heartbeatIntervalMs = 10_000;
const requestTimeoutMs = 3_000;
const maxOutputBytes = 4_096;
const subagentRefreshDelayMs = 250;
const subagentRpcRequestEvent = "subagents:rpc:v1:request";
const subagentRpcReplyPrefix = "subagents:rpc:v1:reply:";
const subagentChangeEvents = [
  "subagents:rpc:v1:ready",
  "subagent:jobs-changed",
  "subagent:child-status",
  "subagent:async-started",
  "subagent:async-complete",
  "subagent:process-terminal",
] as const;

export type ZmxPiState = "working" | "waiting";
type Timer = ReturnType<typeof setInterval> & { unref?: () => void };
type Timeout = ReturnType<typeof setTimeout> & { unref?: () => void };
type EventBus = {
  on: (event: string, handler: (data: unknown) => void) => () => void;
  emit: (event: string, data: unknown) => void;
};
type ZmxRunner = (
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<unknown>;

type Dependencies = {
  publish?: (
    session: string,
    state: ZmxPiState,
    pid: number,
    heartbeat: number,
    activeSubagents: number,
    activeBackgroundTasks: number,
    compacting: boolean,
  ) => Promise<void>;
  clear?: (session: string) => Promise<void>;
  readActiveSubagents?: (events: EventBus) => Promise<number>;
  now?: () => number;
  pid?: number;
  isSubagentChild?: boolean;
  setInterval?: (callback: () => void, milliseconds: number) => Timer;
  clearInterval?: (timer: Timer) => void;
  setTimeout?: (callback: () => void, milliseconds: number) => Timeout;
  clearTimeout?: (timer: Timeout) => void;
};

const runZmx: ZmxRunner = (args, options) =>
  new Promise((resolve, reject) => {
    execFile("zmx", args, { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stderr }));
        return;
      }
      resolve({ stdout });
    });
  });

const zmxOptions = () => ({
  env: { ...process.env, ZMX_SESSION_PREFIX: "" },
  timeout: requestTimeoutMs,
  maxBuffer: maxOutputBytes,
});

export const publishZmxStatus = async (
  session: string,
  state: ZmxPiState,
  pid: number,
  heartbeat: number,
  activeSubagents: number,
  activeBackgroundTasks: number,
  compacting: boolean,
  runner: ZmxRunner = runZmx,
  prompting = false,
): Promise<void> => {
  await runner(
    [
      "set",
      session,
      `pi_state=${state}`,
      `pi_pid=${pid}`,
      `pi_heartbeat=${heartbeat}`,
      `pi_subagents=${activeSubagents}`,
      `pi_bg_tasks=${activeBackgroundTasks}`,
      `pi_compacting=${Number(compacting)}`,
      `pi_prompt=${Number(prompting)}`,
    ],
    zmxOptions(),
  );
};

export const clearZmxStatus = async (session: string, runner: ZmxRunner = runZmx): Promise<void> => {
  await runner(
    ["set", session, "pi_state=", "pi_pid=", "pi_heartbeat=", "pi_subagents=", "pi_bg_tasks=", "pi_compacting=", "pi_prompt="],
    zmxOptions(),
  );
};

export const readActiveSubagents = (
  events: EventBus,
  timeoutMs = requestTimeoutMs,
): Promise<number> =>
  new Promise((resolve, reject) => {
    // Independently loaded extensions may request status in the same millisecond.
    const requestId = randomUUID();
    const replyEvent = `${subagentRpcReplyPrefix}${requestId}`;
    let settled = false;
    let timeout: Timeout | undefined;
    const finish = (result: { count: number } | { error: Error }) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      unsubscribe();
      if ("error" in result) reject(result.error);
      else resolve(result.count);
    };
    const unsubscribe = events.on(replyEvent, (raw) => {
      const reply = raw as {
        success?: unknown;
        data?: { fleet?: { totalActive?: unknown } };
        error?: { message?: unknown };
      };
      const count = reply?.data?.fleet?.totalActive;
      if (
        reply?.success === true &&
        typeof count === "number" &&
        Number.isSafeInteger(count) &&
        count >= 0
      ) {
        finish({ count });
        return;
      }
      const message = typeof reply?.error?.message === "string" ? reply.error.message : "invalid response";
      finish({ error: new Error(`pi-subagents status failed: ${message}`) });
    });
    timeout = setTimeout(
      () => finish({ error: new Error("pi-subagents status timed out") }),
      timeoutMs,
    );
    timeout.unref?.();
    events.emit(subagentRpcRequestEvent, {
      version: 1,
      requestId,
      method: "status",
      params: {},
    });
  });

export const createZmxStatusExtension = (dependencies: Dependencies = {}) => {
  const clear = dependencies.clear ?? clearZmxStatus;
  const readSubagents = dependencies.readActiveSubagents ?? readActiveSubagents;
  const now = dependencies.now ?? (() => Date.now());
  const pid = dependencies.pid ?? process.pid;
  const isSubagentChild = dependencies.isSubagentChild ?? process.env.PI_SUBAGENT_CHILD === "1";
  const schedule = dependencies.setInterval ?? setInterval;
  const cancel = dependencies.clearInterval ?? clearInterval;
  const scheduleTimeout = dependencies.setTimeout ?? setTimeout;
  const cancelTimeout = dependencies.clearTimeout ?? clearTimeout;

  return (pi: ExtensionAPI) => {
    if (isSubagentChild) return;
    let session: string | undefined;
    let state: ZmxPiState = "waiting";
    let running = false;
    let activeSubagents = 0;
    let activeBackgroundTasks = 0;
    let compacting = false;
    let prompting = false;
    let closeControl: (() => void) | undefined;
    const tools = new Map<string, string>();
    let timer: Timer | undefined;
    let refreshTimer: Timeout | undefined;
    let generation = 0;
    let subagentRefreshGeneration = 0;
    let unsubscribers: Array<() => void> = [];
    let writes = Promise.resolve();

    const enqueue = (action: () => Promise<void>, currentGeneration = generation) => {
      writes = writes
        .catch(() => {})
        .then(async () => {
          if (currentGeneration !== generation) return;
          try {
            await action();
          } catch {
            // Monitoring must never interrupt Pi.
          }
        });
      return writes;
    };

    const update = (nextState: ZmxPiState) => {
      state = nextState;
      if (!session) return Promise.resolve();
      const currentSession = session;
      const heartbeat = Math.floor(now() / 1_000);
      const args = [currentSession, nextState, pid, heartbeat, activeSubagents, activeBackgroundTasks, compacting] as const;
      const open = prompting;
      return enqueue(() => dependencies.publish
        ? dependencies.publish(...args)
        : publishZmxStatus(...args, runZmx, open));
    };

    const refreshBackgroundTasks = () => {
      if (session) pi.events.emit("bg-tasks:status-request", {});
    };

    const refreshSubagents = async () => {
      const currentGeneration = generation;
      const currentRefresh = ++subagentRefreshGeneration;
      try {
        const count = await readSubagents(pi.events as EventBus);
        if (currentGeneration !== generation || currentRefresh !== subagentRefreshGeneration) return;
        activeSubagents = count;
        await update(state);
      } catch {
        // Keep the last known count through transient pi-subagents failures.
      }
    };

    const scheduleSubagentRefresh = () => {
      if (!session || refreshTimer) return;
      refreshTimer = scheduleTimeout(() => {
        refreshTimer = undefined;
        void refreshSubagents();
      }, subagentRefreshDelayMs);
      refreshTimer.unref?.();
    };

    const chat = registerChat(pi, () => running || compacting || prompting);

    const stop = async () => {
      chat.stop();
      closeControl?.();
      closeControl = undefined;
      tools.clear();
      generation += 1;
      subagentRefreshGeneration += 1;
      if (timer) cancel(timer);
      if (refreshTimer) cancelTimeout(refreshTimer);
      timer = undefined;
      refreshTimer = undefined;
      for (const unsubscribe of unsubscribers) unsubscribe();
      unsubscribers = [];
      const previousSession = session;
      session = undefined;
      running = false;
      activeSubagents = 0;
      activeBackgroundTasks = 0;
      compacting = false;
      prompting = false;
      await writes.catch(() => {});
      if (!previousSession) return;
      try {
        await clear(previousSession);
      } catch {
        // A stale heartbeat expires even when cleanup cannot reach ZMX.
      }
    };

    const start = async () => {
      await stop();
      session = process.env.ZMX_SESSION;
      if (!session) return;
      state = "waiting";
      const currentGeneration = generation;
      unsubscribers = subagentChangeEvents.map((event) =>
        (pi.events as EventBus).on(event, scheduleSubagentRefresh),
      );
      unsubscribers.push(pi.events.on("bg-tasks:status", (data) => {
        const count = (data as { running?: unknown } | undefined)?.running;
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return;
        if (count === activeBackgroundTasks) return;
        activeBackgroundTasks = count;
        void update(state);
      }));
      refreshBackgroundTasks();
      await update(state);
      void refreshSubagents();
      timer = schedule(() => {
        refreshBackgroundTasks();
        void update(state);
      }, heartbeatIntervalMs);
      timer.unref?.();
      if (currentGeneration !== generation && timer) {
        cancel(timer);
        timer = undefined;
      }
    };

    // Manual compaction can start while waiting; automatic compaction can interrupt a run.
    const finishCompaction = () => {
      compacting = false;
      return update(state);
    };

    // --fork points to the parent. Only the active session manager knows the new file.
    pi.on("session_start", async (_event, ctx) => {
      await start();
      if (!session || !ctx?.sessionManager) return;
      try {
        chat.start(ctx, session);
      } catch {
        // Web access is optional; never disable move/checkpoint support.
      }
      try {
        closeControl = listenForMove(pi, ctx, () => ({
          running, compacting, background: activeBackgroundTasks, subagents: activeSubagents,
        }), tools);
      } catch {
        // A missing control endpoint must not prevent local use or idle moves.
      }
      await enqueue(() => new Promise<void>(resolve => {
        const args = ["track", ctx.sessionManager.getSessionFile() ?? "", String(pid)];
        execFile("zmx-thread", args, zmxOptions(), () => resolve());
      }));
    });
    pi.on("session_before_compact", () => {
      compacting = true;
      return update(state);
    });
    pi.on("session_compact", finishCompaction);
    pi.on("session_compact_failed", finishCompaction);
    pi.on("tool_execution_start", ({ toolName, toolCallId }) => {
      tools.set(toolCallId, toolName);
    });
    pi.on("tool_execution_end", ({ toolName, toolCallId }) => {
      tools.delete(toolCallId);
      if (toolName === "bash" || toolName === "bg_stop") refreshBackgroundTasks();
    });
    pi.on("message_end", ({ message }) => {
      if (message.role === "custom" && message.customType === "bg-task-notification") {
        refreshBackgroundTasks();
      }
    });
    pi.on("agent_start", () => {
      running = true;
      return update("working");
    });
    // An in-flight turn still needs move confirmation while it waits for input.
    const prompt = (open: boolean) => {
      prompting = open;
      return update(running ? "working" : "waiting");
    };
    pi.on("ui_prompt_start", () => prompt(true));
    pi.on("ui_prompt_end", () => prompt(false));
    pi.on("agent_settled", () => {
      running = false;
      refreshBackgroundTasks();
      return update("waiting");
    });
    pi.on("session_shutdown", stop);
  };
};

export default createZmxStatusExtension();

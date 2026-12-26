import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { activity, route, persist, loadDraft } from "./assets/client.js";
import wetware from "./extension.ts";

test("category-aware identity and background-only work", () => {
  assert.equal(route("alpha"), "hosts/alpha");
  assert.equal(route("project:alpha"), "projects/alpha");
  assert.equal(activity({ state: "idle", activity: { agents: 2, jobs: 1 } }), "2 agents · 1 job");
  assert.equal(activity({ state: "working", activity: { jobs: 3 } }), "working · 3 jobs");
  assert.equal(activity("compacting"), "compacting");
  assert.equal(activity(""), "unavailable");
});

test("drafts stay separate and reload never replays a pending send", () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(k),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  persist("project:alpha", {
    text: "next",
    pending: [{ id: "1", state: "sending", text: "first" }],
  });
  assert.equal(loadDraft("alpha").text, "");
  const restored = loadDraft("project:alpha");
  assert.equal(restored.text, "next");
  assert.equal(restored.pending[0].state, "uncertain");
  persist("project:alpha", { text: "", pending: [] });
  assert.equal(store.size, 0);
  delete globalThis.localStorage;
});

test(
  "real bridge: steer, follow-up, acknowledgment, abort, compaction and stale runtime",
  { timeout: 4000 },
  async (t) => {
    const dir = mkdtempSync("/tmp/ww-");
    const server = createServer();
    const events = new EventEmitter(),
      handlers = {},
      sent = [];
    let idle = false,
      aborts = 0;
    Object.assign(process.env, {
      WETWARE_SOCKET: dir + "/pi",
      WETWARE_TERMINAL: "qa",
      ZMX_SESSION: "qa",
      WETWARE_ID: "test",
    });
    server.listen(process.env.WETWARE_SOCKET);
    await once(server, "listening");
    wetware({
      events,
      on: (name, fn) => (handlers[name] = fn),
      sendUserMessage: (s, opts) => sent.push([s, opts]),
    });
    handlers.session_start(null, {
      mode: "tui",
      sessionManager: { getSessionId: () => "test", getBranch: () => [] },
      isIdle: () => idle,
      hasPendingMessages: () => false,
      abort: () => aborts++,
    });
    const [socket] = await once(server, "connection");
    t.after(() => {
      handlers.session_shutdown();
      socket.destroy();
      server.close();
      rmSync(dir, { recursive: true });
    });
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const read = async (predicate) => {
      for (;;) {
        const value = JSON.parse((await lines.next()).value);
        if (predicate(value)) return value;
      }
    };
    const { runtime } = await read((s) => s.controls);
    const send = async (msg) => {
      socket.write(JSON.stringify({ runtime, text: "test", ...msg }) + "\n");
      return read((s) => typeof s === "boolean");
    };
    assert.equal(await send({ id: "a", mode: "steer", runtime: "wrong" }), false);
    assert.equal(await send({ id: "a", mode: "steer" }), true);
    await send({ id: "a", mode: "steer" });
    await send({ id: "b", mode: "followUp" });
    assert.deepEqual(
      sent.map((x) => x[1].deliverAs),
      ["steer", "followUp"],
    );
    handlers.message_start({ message: { role: "user", content: "test" } });
    assert.equal((await read((s) => s.consumed?.includes("a"))).queue[0].id, "b");
    await send({ mode: "abort" });
    assert.equal(aborts, 1);
    idle = true;
    handlers.session_before_compact();
    idle = false;
    await send({ id: "c", mode: "followUp" });
    handlers.session_compact();
    assert.equal(sent.length, 2);
    idle = true;
    events.emit("wetware:activity", { jobs: 3, agents: 1 });
    await read((s) => s.activity?.jobs === 3 && s.queue?.some((q) => q.id === "c" && q.submitted));
    assert.equal(sent.length, 3);
  },
);

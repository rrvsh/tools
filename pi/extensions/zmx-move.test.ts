import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { listenForMove } from "./zmx-move.ts";

function fixture(t: import("node:test").TestContext) {
  const old = process.env.HOME;
  const home = realpathSync(mkdtempSync("/tmp/pi-move-"));
  process.env.HOME = home;
  const file = join(home, "session.jsonl");
  writeFileSync(file, "");
  const events = new EventEmitter();
  const messages: string[] = [];
  const state = { running: false, background: 0, subagents: 0, compacting: false };
  const tools = new Map<string,string>();
  const ctx = {
    sessionManager: { getSessionFile: () => file },
    abort() { state.running = false; tools.clear(); },
    isIdle: () => !state.running,
    compact: (arg: any) => { compact = arg; },
    ui: { notify() {} },
  };
  let compact: any;
  const close = listenForMove({
    events: {
      on(key: string, handler: (...args: any[]) => void) {
        events.on(key, handler);
        return () => events.off(key, handler);
      },
      emit: events.emit.bind(events),
    },
    sendUserMessage: (message: string) => messages.push(message),
  } as never, ctx as never, () => state, tools);
  t.after(() => {
    close();
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  const call = (action: string, extra = {}) => new Promise<any>((resolve, reject) => {
    const socket = connect(join(home, ".local/state/zmx-threads/control", process.pid + ".sock"));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(JSON.stringify({action, file, ...extra}) + "\n"));
    let data = "";
    socket.on("data", chunk => { data += chunk; });
    socket.on("end", () => resolve(JSON.parse(data)));
  });
  return { call, events, messages, state, tools, compact: () => compact };
}

test("rejects stale files and busy destination without aborting", async t => {
  const {call, state} = fixture(t);
  state.running = true;
  assert.match((await call("prepare", {file:"wrong"})).error, /changed/);
  assert.match((await call("continue")).error, /busy/);
  assert.match((await call("check")).error, /started work/);
  assert.ok(state.running);
});

test("records interrupted calls and stops only active child runs and registry jobs", async t => {
  const {call, state, events, tools} = fixture(t);
  Object.assign(state, {running:true, background:1, subagents:1});
  tools.set("tool-1","read");
  const stopped: string[] = [];
  events.on("bg-tasks:prepare-move", ({tasks,stops}) => {
    tasks.push({id:"job",toolCallId:"original"});
    stops.push(Promise.resolve().then(() => { state.background = 0; }));
  });
  events.on("subagents:rpc:v1:request", ({requestId,method,params}) => {
    if (method === "stop") {
      stopped.push(params.id);
      state.subagents = 0;
    }
    events.emit("subagents:rpc:v1:reply:" + requestId, {success:true, data:{
      fleet:{entries:[{agent:"reviewer", goal:"check tests"}]},
      asyncSnapshot:{omitted:{runs:0}, runs:[
        {id:"done", state:"complete"}, {id:"current", state:"running", progressText:"reading"},
      ]},
    }});
  });
  const {handoff} = await call("prepare");
  assert.deepEqual(stopped, ["current"]);
  assert.equal(handoff.children[0].goal, "check tests");
  assert.equal(handoff.runs[0].progressText, "reading");
  assert.deepEqual(handoff.tools, ["read:tool-1"]);
  assert.equal(handoff.tasks[0].toolCallId, "original");
  assert.equal(state.running, false);
});

test("incomplete child inventory blocks interruption", async t => {
  const {call,state,events} = fixture(t);
  state.running = true;
  state.subagents = 1;
  events.on("subagents:rpc:v1:request", ({requestId}) =>
    events.emit("subagents:rpc:v1:reply:" + requestId, {success:true,data:{}}));
  assert.match((await call("prepare")).error, /inventory/);
  assert.ok(state.running);
});

for (const result of ["onComplete","onError"]) {
  test("compaction precedes one continuation: " + result, async t => {
    const {call,messages,compact} = fixture(t);
    const args = {handoff:{compacting:true,source:"example"}};
    assert.ok((await call("continue",args)).ok);
    assert.equal(messages.length,0);
    compact()[result]();
    compact().onComplete();
    assert.match((await call("continue",args)).error, /busy/);
    assert.equal(messages.length,1);
    assert.match(messages[0], /Do not duplicate/);
  });
}

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { conversation, registerChat } from "./zmx-chat.ts";

test("only project visible messages on the active branch", () => {
  const entries = [
    { type: "custom", data: "secret" },
    { type: "custom_message", display: false, content: "secret" },
    { type: "custom_message", display: true, customType: "demo", content: "visible" },
    { type: "message", message: { role: "system", content: "secret" } },
    { type: "message", message: { role: "assistant", content: [
      { type: "thinking", thinking: "secret" },
      { type: "text", text: "answer" },
      { type: "toolCall", name: "read", arguments: { path: "secret" } },
    ] } },
    { type: "message", message: { role: "toolResult", toolName: "read",
      details: "secret", content: [{ type: "image", data: "secret" }] } },
  ];
  const ctx = { sessionManager: { getBranch: () => entries } } as unknown as ExtensionContext;
  assert.deepEqual(conversation(ctx, 32).messages.map(t => t.text), ["visible","answer","[image]"]);
  assert.equal(conversation(ctx, 1).more, true);
});

test("projection never splits supplementary characters at the wire limit", () => {
  for (const length of [15998, 15999, 16000]) {
    const prefix = "x".repeat(length);
    const entries = [{ type: "message", message: { role: "assistant", content: prefix + "🎧more" } },
      { type: "message", message: { role: "toolResult", toolName: "x".repeat(99) + "🎧", content: "\ud800" } }];
    const ctx = { sessionManager: { getBranch: () => entries } } as unknown as ExtensionContext;
    const [answer, tool] = conversation(ctx, 32).messages;
    assert.equal(answer.text, prefix + (length === 15998 ? "🎧" : "") + "\n[truncated]");
    assert.ok(tool.label.isWellFormed());
    assert.equal(tool.text, "�");
  }
});

test("calls keep stable IDs as results arrive without disclosing arguments or thinking", () => {
  const entries: object[] = [{ type: "message", timestamp: "2026-01-01T00:00:00Z",
    message: { role: "assistant", content: [
      { type: "text", text: "Checking." }, { type: "thinking", thinking: "secret" },
      { type: "toolCall", name: "read", id: "c", arguments: { key: "secret" } },
    ] } }];
  const ctx = { sessionManager: { getBranch: () => entries } } as unknown as ExtensionContext;
  const before = conversation(ctx, 32).messages;
  assert.equal(before[1].pending, true);
  assert.equal(before[0].text, "Checking.");
  entries.push({ type: "message", timestamp: "2026-01-01T00:00:03Z", message: {
    role: "toolResult", toolName: "read", toolCallId: "c", isError: true, content: "missing" } });
  const after = conversation(ctx, 32).messages;
  assert.equal(after.length, 2);
  assert.equal(after[1].id, before[1].id);
  assert.equal(after[1].end! - after[1].start!, 3000);
  assert.equal(after[1].failed, true);
  assert.ok(!JSON.stringify(after).includes("secret"));
});

test("live bridge fences replacements, deduplicates and flushes large turns", async t => {
  const home = process.env.HOME!;
  const root = realpathSync(mkdtempSync("/tmp/zmx-chat-"));
  process.env.HOME = root;
  const sent: unknown[] = [];
  const events = new Map<string, (event: unknown) => void>();
  let tool!: {name:string; execute:(id:string, args:object, signal:undefined, progress:undefined, ctx:ExtensionContext)=>Promise<unknown>};
  const pi = { registerTool(definition:typeof tool) { tool = definition; }, on(name: string, handler: (event: unknown) => void) { events.set(name, handler); }, sendUserMessage(...args: unknown[]) { sent.push(args); } } as unknown as ExtensionAPI;
  let current = "first";
  let busy = false;
  const ctx = {
    mode: "tui", hasUI: true, isIdle: () => !busy, hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => current,
      getBranch: () => Array(32).fill({type:"message",message:{role:"user",content:"界".repeat(8000)}}),
    },
  } as unknown as ExtensionContext;
  const bridge = registerChat(pi, () => false);
  t.after(() => {
    bridge.stop();
    process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
  });
  const path = join(root,".local/state/zmx-threads/chat",process.pid + ".sock");
  async function request(data: object) {
    const socket = createConnection(path);
    socket.setTimeout(3000, () => socket.destroy());
    await once(socket, "connect");
    const lines = createInterface({input:socket});
    socket.write(JSON.stringify(data) + "\n");
    try {
      for await (const line of lines) return JSON.parse(line);
    } finally { socket.destroy(); }
  }
  bridge.start(ctx,"demo");
  const {runtime, session} = await request({op:"identify"});
  assert.equal(session, current);
  const history = await request({op:"watch",runtime,count:32});
  assert.equal(history.messages.length,32);
  assert.equal(history.messages.at(-1).text.length,8000);
  assert.equal(tool.name,"conversation_surface");
  const execute = (args:object) => tool.execute("id", args, undefined, undefined, ctx);
  const dir = join(root,"Agents/artifacts/demo");
  mkdirSync(dir,{recursive:true});
  const entry = join(dir,"index.html");
  writeFileSync(entry,"demo");
  await assert.rejects(execute({action:"show",path:join(root,"Downloads/index.html")}));
  await assert.rejects(execute({action:"hide",path:entry}));
  await execute({action:"show",path:entry,label:"Demo"});
  const watch = {op:"watch",runtime,count:1};
  const shown = (await request(watch)).surface;
  assert.equal(shown.session,current);
  assert.equal(shown.path,entry);
  assert.equal((await request(watch)).surface.id,shown.id);
  await execute({action:"hide"});
  const hidden = (await request(watch)).surface;
  assert.notEqual(hidden.id,shown.id);
  assert.equal(hidden.path,undefined);
  const send = {op:"send",runtime,text:"/reload",key:"a".repeat(32)};
  busy = true;
  assert.equal((await request(send)).accepted,false);
  busy = false;
  assert.equal((await request(send)).accepted,true);
  assert.equal((await request(send)).accepted,true);
  assert.equal((await request({...send,text:"reused"})).accepted,false);
  assert.equal((await request({...send,key:"b".repeat(32)})).accepted,false);
  busy = true;
  events.get("agent_start")!({});
  events.get("message_start")!({message:{role:"user",content:"/reload"}});
  const steer = {...send,mode:"steer",key:"b".repeat(32),text:"change"};
  assert.equal((await request(steer)).accepted,true);
  assert.equal((await request({...steer,mode:"followUp"})).accepted,false);
  events.get("session_before_compact")!({});
  const follow = {...send,mode:"followUp",key:"c".repeat(32),text:"later"};
  assert.equal((await request(follow)).accepted,true);
  assert.equal((await request(follow)).accepted,true);
  assert.equal(sent.length,2);
  assert.deepEqual((await request({op:"watch",runtime,count:1})).queue,
    [{mode:"steer",text:"change"},{mode:"followUp",text:"later"}]);
  events.get("session_compact")!({reason:"manual"});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length,2);
  busy = false;
  await new Promise(resolve => setTimeout(resolve,150));
  assert.equal(sent.length,3);
  events.get("message_start")!({message:{role:"user",content:"change"}});
  assert.deepEqual((await request({op:"watch",runtime,count:1})).queue,[{mode:"followUp",text:"later"}]);
  current = "second";
  await assert.rejects(execute({action:"hide"}));
  assert.equal(await request(send),undefined);
  bridge.stop();
  bridge.start(ctx,"demo");
  const next = (await request({op:"identify"})).runtime;
  assert.notEqual(next,runtime);
  assert.equal((await request({...watch,runtime:next})).surface,undefined);
  assert.equal(await request(send),undefined);
  assert.deepEqual(sent,[
    ["/reload",{deliverAs:"steer",expandPromptTemplates:false}],
    ["change",{deliverAs:"steer",expandPromptTemplates:false}],
    ["later",{deliverAs:"followUp",expandPromptTemplates:false}],
  ]);
});

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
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
  assert.deepEqual(conversation(ctx, 32).messages.map(t => t.text), ["visible","answer\n> read","[image]"]);
  assert.equal(conversation(ctx, 1).more, true);
});

test("live bridge fences replacements, deduplicates and flushes large turns", async t => {
  const home = process.env.HOME!;
  const root = mkdtempSync("/tmp/zmx-chat-");
  process.env.HOME = root;
  const sent: unknown[] = [];
  const pi = { on() {}, sendUserMessage(...args: unknown[]) { sent.push(args); } } as unknown as ExtensionAPI;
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
  const {runtime} = await request({op:"identify"});
  const history = await request({op:"watch",runtime,count:32});
  assert.equal(history.messages.length,32);
  assert.equal(history.messages.at(-1).text.length,8000);
  const send = {op:"send",runtime,text:"/reload",key:"a".repeat(32)};
  busy = true;
  assert.equal((await request(send)).accepted,false);
  busy = false;
  assert.equal((await request(send)).accepted,true);
  assert.equal((await request(send)).accepted,true);
  assert.equal((await request({...send,text:"reused"})).accepted,false);
  assert.equal((await request({...send,key:"b".repeat(32)})).accepted,false);
  current = "second";
  assert.equal(await request(send),undefined);
  bridge.stop();
  bridge.start(ctx,"demo");
  assert.notEqual((await request({op:"identify"})).runtime,runtime);
  assert.equal(await request(send),undefined);
  assert.deepEqual(sent,[["/reload",{expandPromptTemplates:false}]]);
});

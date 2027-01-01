import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import wetware from "../pi/bridge.ts";

for (const scenario of ["stop", "normal", "pending", "escape"]) {
  test(`steer recovery: ${scenario}`, async (t) => {
    const home = mkdtempSync(`${tmpdir()}/ww-`);
    const env = { ...process.env };
    process.env.HOME = home;
    delete process.env.PI_SUBAGENT_CHILD;
    const pi = new EventEmitter();
    t.after(() => {
      pi.emit("session_shutdown");
      for (const key of [
        "HOME",
        "PI_SUBAGENT_CHILD",
        "WETWARE_SESSION_ID",
        "WETWARE_RUNTIME",
      ]) {
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key];
      }
      rmSync(home, { recursive: true, force: true });
    });
    const sent: string[] = [];
    wetware(
      Object.assign(pi, {
        events: new EventEmitter(),
        sendMessage: ({ content }: { content: string }) => sent.push(content),
      }) as unknown as ExtensionAPI,
    );
    let idle = false;
    let stopped = false;
    pi.emit(
      "session_start",
      {},
      {
        mode: "tui",
        sessionManager: {
          getSessionId: () => "test",
          getSessionName: () => "test",
          getLeafId: () => null,
          getBranch: () => [],
        },
        isIdle: () => idle,
        hasPendingMessages: () => scenario === "pending",
        abort: () => (stopped = true),
      },
    );
    pi.emit("agent_start");
    const runtime = process.env.WETWARE_RUNTIME!;
    const path = `${home}/.local/state/wetware-v05/${runtime.slice(0, 16)}.pi`;
    async function command(op: string, text?: string, turn?: string) {
      const socket = createConnection(path);
      socket.write(
        JSON.stringify({
          op,
          session: "test",
          runtime,
          turn,
          text,
          request: text,
          mode: "steer",
        }) + "\n",
      );
      let reply = "";
      for await (const chunk of socket) reply += chunk;
      return JSON.parse(reply);
    }
    await command("send", "received");
    await command("send", "dropped");
    if (scenario !== "escape") {
      const { turn } = await command("status");
      assert.equal((await command("abort", undefined, turn)).state, "accepted");
      assert.ok(stopped);
    }
    pi.emit("message_start", {
      message: {
        role: "custom",
        customType: "wetware.prompt",
        details: { request: "received" },
      },
    });
    if (scenario === "stop") await command("send", "later");
    assert.deepEqual(sent, ["received", "dropped"]);
    idle = true;
    pi.emit("agent_settled", { aborted: scenario !== "normal" });
    if (scenario === "stop") {
      assert.deepEqual(sent, ["received", "dropped", "dropped"]);
      idle = false;
      pi.emit("agent_start");
      idle = true;
    }
    if (scenario === "escape") {
      idle = false;
      pi.emit("agent_start");
      await command("send", "current");
      const { turn } = await command("status");
      assert.equal((await command("abort", undefined, turn)).state, "accepted");
      idle = true;
      pi.emit("agent_settled", { aborted: true });
      assert.deepEqual(sent, ["received", "dropped", "current", "current"]);
      return;
    }
    pi.emit("agent_settled", { aborted: true });
    assert.deepEqual(
      sent,
      scenario === "stop"
        ? ["received", "dropped", "dropped", "later"]
        : ["received", "dropped"],
    );
  });
}

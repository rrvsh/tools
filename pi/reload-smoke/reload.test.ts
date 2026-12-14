import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Pi reloads edited code only after the tool result, reply and continuation", async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pi-reload-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = readFileSync(new URL("fixture.ts", import.meta.url), "utf8");
  const fixture = join(root, "fixture.ts");
  writeFileSync(fixture, source);

  const pi = spawn("pi", [
    "--mode", "rpc", "--no-session", "--offline", "--no-approve", "--no-context-files",
    "--no-extensions", "--no-skills", "--no-themes", "--no-prompt-templates", "--no-mcp",
    "--no-builtin-tools", "-e", fixture, "--model", "smoke/script",
  ], {
    cwd: root,
    // Never forward the caller's Pi session, provider variables or terminal identity.
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      PI_CODING_AGENT_DIR: join(root, "agent"),
      PI_OFFLINE: "1",
      PI_RELOAD_SMOKE_DIR: root,
    },
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  const closed = new Promise((resolve) => pi.on("close", resolve));
  let failure: Error | undefined;
  pi.on("error", (error) => { failure = error; });
  pi.stdin.on("error", (error) => { failure = error; });
  let stderr = "";
  pi.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const trace: string[] = [];
  let pending = "";
  try {
    pi.stdin.write('{"type":"get_state"}\n');
    for await (const chunk of pi.stdout.setEncoding("utf8")) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.type === "extension_error" || event.success === false) assert.fail(event.error);
        if (event.type === "response" && event.command === "get_state") {
          assert.equal(event.data.model?.provider, "smoke");
          assert.equal(event.data.model.id, "script");
          assert.equal(event.data.sessionFile, undefined);
          writeFileSync(fixture, source.replace('"original"', '"updated"'));
          pi.stdin.write('{"type":"prompt","message":"test reload"}\n');
        } else if (event.type === "tool_execution_end") {
          assert.equal(event.isError, false);
          trace.push(event.toolName);
        } else if (event.type === "message_end" && event.message.role === "assistant") {
          if (event.message.stopReason === "error") assert.fail(event.message.errorMessage);
          if (event.message.stopReason === "stop") trace.push(event.message.content[0].text);
        } else if (event.type === "agent_settled") {
          assert.equal(event.aborted, false);
          trace.push("settled");
        } else if (event.type === "extension_ui_request" && event.method === "notify") {
          trace.push(event.message);
          if (event.message.endsWith(":discover:reload")) pi.stdin.write('{"type":"get_messages"}\n');
        } else if (event.type === "response" && event.command === "get_messages") {
          const messages = event.data.messages.filter((msg: { role: string }) => msg.role !== "system");
          assert.deepEqual(messages.map((msg: { role: string }) => msg.role), [
            "user", "assistant", "toolResult", "assistant", "custom", "assistant",
          ]);
          assert.equal(messages[2].content[0].text, "requested");
          assert.equal(messages[5].content[0].text, "continuation");
          trace.push("history retained");
          pi.stdin.end();
        }
      }
    }
  } finally {
    pi.stdin.end();
    await closed;
  }
  if (failure) throw failure;
  assert.equal(pi.exitCode, 0, `Pi exited (${pi.signalCode ?? pi.exitCode}): ${stderr}\n${trace.join(" → ")}`);
  assert.equal(pending, "", "incomplete RPC record");
  assert.deepEqual(trace, [
    "original:start:startup", "original:discover:startup", "smoke_reload", "post-tool reply",
    "continuation", "settled", "original:shutdown:reload", "updated:start:reload",
    "updated:discover:reload", "history retained", "updated:shutdown:quit",
  ]);
});

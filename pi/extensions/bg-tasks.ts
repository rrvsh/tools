/* Adapted from pi-bg-tasks 0.1.4 extensions/bg-tasks/index.ts.
 * Keep registration and shutdown in sync when bumping the npm pin.
 * MIT License
 *
 * Copyright (c) 2026 patty.io
 * Copyright (c) 2026 cyzlmh
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { BgRegistry, sweepStaleLogs } from "@bgTasks@/registry.ts";
import { detectNonInteractive, terminateJobSilently } from "@bgTasks@/lifecycle.ts";
import { registerBashTool } from "@bgTasks@/tools-bash.ts";
import { registerTaskTools } from "@bgTasks@/tools-tasks.ts";
import { registerUi } from "@bgTasks@/ui.ts";

export default function (pi: ExtensionAPI) {
  const reg = new BgRegistry();
  registerBashTool(pi, reg, createBashToolDefinition(process.cwd()));
  registerTaskTools(pi, reg);
  registerUi(pi, reg);

  // Foreground commands share this registry until they finish or are promoted.
  pi.events.on("bg-tasks:status-request", () => {
    let running = 0;
    for (const job of reg.jobs.values()) {
      if (job.isBackgrounded && job.status === "running") running++;
    }
    pi.events.emit("bg-tasks:status", { running });
  });

  pi.events.on("bg-tasks:prepare-move", (raw) => {
    const { tasks, stops } = raw as {
      tasks: { id: string; toolCallId: string }[];
      stops: Promise<void>[];
    };
    for (const job of reg.jobs.values()) {
      if (job.status !== "running" || !job.isBackgrounded) continue;
      tasks.push({ id: job.id, toolCallId: job.toolCallId });
      stops.push(terminateJobSilently(reg, job, "session_shutdown"));
    }
  });

  pi.on("input", (event) => {
    if (event.streamingBehavior !== "steer") return;
    for (const slot of reg.foreground.values()) slot.requestPause("steer");
    reg.foreground.clear();
  });

  pi.on("session_start", () => {
    reg.nonInteractive = detectNonInteractive(process.argv, Boolean(process.stdin.isTTY));
    sweepStaleLogs();
  });

  pi.on("session_shutdown", async () => {
    const kills: Promise<void>[] = [];
    for (const job of reg.jobs.values()) {
      if (job.status === "running") kills.push(terminateJobSilently(reg, job, "session_shutdown"));
    }
    await Promise.all(kills);
  });
}

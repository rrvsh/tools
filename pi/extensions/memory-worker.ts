import { watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MEMORY_DIRECTORY } from "./observe-memory.ts";
import { optionalFile, reconcile } from "./memory-sync.ts";

process.umask(0o077);
const [host, ...peers] = process.argv.slice(2);
const root = DEFAULT_MEMORY_DIRECTORY;
const exchange = join(homedir(), "Agents", "pi-memory-sync");
const marker = join(root, ".git", "pi-memory-host");

// No repository initialization or migration on login. Start watching only after cutover.
while ((await optionalFile(marker)) === undefined) {
  await new Promise((resolve) => setTimeout(resolve, 30_000));
}
await mkdir(exchange, { recursive: true, mode: 0o700 });
let running = false;
let pending = false;
let stopping = false;
// A normal service restart must not strand the shared transaction lock.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (!running) process.exit(0);
    stopping = true;
  });
}
const sync = async () => {
  if (running) {
    pending = true;
    return;
  }
  running = true;
  try {
    const blocked = await reconcile(root, exchange, host, peers);
    if (blocked.length) console.error(`Pi memory: inspect peer bundles or conflicts for ${blocked.join(", ")}`);
  } catch {
    console.error("Pi memory: checkout busy or needs review; retrying later");
  } finally {
    running = false;
    if (stopping) process.exit(0);
    if (pending) {
      pending = false;
      schedule();
    }
  }
};
let debounce: ReturnType<typeof setTimeout>;
const schedule = () => {
  clearTimeout(debounce);
  debounce = setTimeout(sync, 250);
};
for (const directory of [exchange, join(root, ".git", "refs", "heads")]) {
  watch(directory, schedule);
}
// Recover missed filesystem events, packed refs, contention and interrupted transfers.
setInterval(sync, 60_000);
await sync();

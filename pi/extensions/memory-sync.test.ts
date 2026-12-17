import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, watch, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { reconcile } from "./memory-sync.ts";
import { observeMemory, withMemoryLock } from "./observe-memory.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const note = (root: string, name: string, content = name) =>
  observeMemory(
    root,
    {
      name,
      description: name,
      metadata: { type: "project" },
      content,
      replace: true,
    },
    content,
  );

async function fleet(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "memory-fleet-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const exchange = join(home, "exchange");
  const seed = join(home, "seed");
  await note(seed, "Seed");
  git(seed, "rm", "--cached", "MEMORY.md");
  git(seed, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "Untrack index");
  const hosts = ["alpha", "kikir", "nemesis"];
  for (const host of hosts) {
    const path = join(home, host);
    git(home, "clone", "-q", seed, path);
    git(path, "branch", "-m", host);
    await appendFile(join(path, ".git/info/exclude"), "\n/MEMORY.md\n");
    await writeFile(join(path, ".git/pi-memory-host"), host);
  }
  return {
    alpha: join(home, "alpha"),
    kikir: join(home, "kikir"),
    nemesis: join(home, "nemesis"),
    exchange,
    sync: (host: string) => reconcile(join(home, host), exchange, host, hosts),
  };
}

test("offline writes converge through bundles without merge ping-pong", async (t) => {
  const { alpha, kikir, nemesis, exchange, sync } = await fleet(t);
  await Promise.all([note(alpha, "A"), note(kikir, "B")]);
  assert.equal(git(alpha, "ls-files", "MEMORY.md"), "");
  assert.match(await readFile(join(alpha, "MEMORY.md"), "utf8"), /a.md/);
  for (const host of ["alpha", "kikir", "alpha", "nemesis"]) assert.deepEqual(await sync(host), []);
  const index = await readFile(join(alpha, "MEMORY.md"), "utf8");
  assert.match(index, /b.md/);
  assert.match(index, /seed.md/);
  const tips = [alpha, kikir, nemesis].map((path) => git(path, "rev-parse", "HEAD"));
  const bundle = await readFile(join(exchange, "alpha.bundle"));
  for (const host of ["alpha", "nemesis", "kikir", "alpha"]) assert.deepEqual(await sync(host), []);
  assert.deepEqual(await readFile(join(exchange, "alpha.bundle")), bundle);
  for (const [i, path] of [alpha, kikir, nemesis].entries()) {
    assert.equal(git(path, "status", "--porcelain"), "");
    assert.equal(git(path, "rev-parse", "HEAD"), tips[i]);
    assert.equal(await readFile(join(path, "MEMORY.md"), "utf8"), index);
  }
  await note(kikir, "After merge 🌸");
  await sync("kikir");
  assert.deepEqual(await sync("alpha"), []);
  assert.match(await readFile(join(alpha, "MEMORY.md"), "utf8"), /after-merge.md/);
});

test("conflicts stay off the live branch and do not block another peer or observe", async (t) => {
  const { alpha, kikir, nemesis, sync } = await fleet(t);
  await note(alpha, "Seed", "ours");
  await note(kikir, "Seed", "theirs");
  await note(nemesis, "Independent");
  await sync("kikir");
  await sync("nemesis");
  assert.deepEqual(await sync("alpha"), ["kikir"]);
  assert.match(await readFile(join(alpha, "seed.md"), "utf8"), /ours/);
  assert.match(await readFile(join(alpha, "independent.md"), "utf8"), /Independent/);
  assert.equal(git(alpha, "status", "--porcelain"), "");
  assert.equal(git(alpha, "rev-parse", "refs/remotes/peers/kikir"), git(kikir, "rev-parse", "HEAD"));
  await note(alpha, "Still writable");
});

test("legacy, dirty, locked and wrong-owner checkouts are not migrated or overwritten", async (t) => {
  const { alpha, exchange, sync } = await fleet(t);
  await mkdir(exchange);
  await writeFile(join(exchange, "kikir.bundle"), "truncated");
  assert.deepEqual(await sync("alpha"), ["kikir"]);
  await withMemoryLock(alpha, async () => {
    await assert.rejects(sync("alpha"), /busy/);
    await assert.rejects(note(alpha, "Busy"), /busy/);
  });
  await writeFile(join(alpha, "seed.md"), "manual");
  await assert.rejects(sync("alpha"), /review/);
  assert.equal(await readFile(join(alpha, "seed.md"), "utf8"), "manual");
  await assert.rejects(reconcile(alpha, exchange, "kikir", []), /host/);
  await rm(join(alpha, ".git/pi-memory-host"));
  assert.deepEqual(await sync("alpha"), []);
});

test("a stale bundle cannot rewind a peer and an unsafe tree cannot reach disk", async (t) => {
  const { alpha, kikir, exchange, sync } = await fleet(t);
  await sync("kikir");
  const bundle = join(exchange, "kikir.bundle");
  const stale = await readFile(bundle);
  await note(kikir, "New");
  await sync("kikir");
  assert.deepEqual(await sync("alpha"), []);
  const tip = git(alpha, "rev-parse", "HEAD");
  await writeFile(bundle, stale);
  assert.deepEqual(await sync("alpha"), ["kikir"]);
  assert.equal(git(alpha, "rev-parse", "peers/kikir"), tip);
  await writeFile(join(kikir, "bad.md"), "not a memory");
  git(kikir, "add", "bad.md");
  git(kikir, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "Malformed");
  git(kikir, "bundle", "create", bundle, "refs/heads/kikir");
  assert.deepEqual(await sync("alpha"), ["kikir"]);
  assert.equal(git(alpha, "rev-parse", "HEAD"), tip);
  assert.equal(git(alpha, "ls-files", "bad.md"), "");
});

test("worker watches local commits and publishes without a Pi session", { timeout: 15000 }, async (t) => {
  const { alpha } = await fleet(t);
  const home = dirname(alpha);
  const root = join(home, "Agents", "pi-memory");
  const exchange = join(home, "Agents", "pi-memory-sync");
  await mkdir(exchange, { recursive: true });
  await rename(alpha, root);
  const events = watch(exchange, { signal: AbortSignal.timeout(12000) });
  const worker = spawn(
    process.execPath,
    ["--experimental-strip-types", join(import.meta.dirname, "memory-worker.ts"), "alpha"],
    {
      env: { ...process.env, HOME: home },
      stdio: "ignore",
    },
  );
  const closed = once(worker, "close");
  try {
    let initial = "";
    for await (const { filename } of events) {
      if (filename !== "alpha.bundle") continue;
      const oid = git(root, "bundle", "list-heads", join(exchange, filename)).split(" ")[0];
      if (!initial) {
        initial = oid;
        await note(root, "Local");
      } else if (oid !== initial) {
        assert.equal(oid, git(root, "rev-parse", "HEAD"));
        break;
      }
    }
  } finally {
    worker.kill();
    await closed;
  }
});

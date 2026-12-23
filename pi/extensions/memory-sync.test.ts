import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, watch, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { reconcile } from "./memory-sync.ts";
import { observeMemory, parseSessions, withMemoryLock } from "./observe-memory.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const note = (root: string, name: string, content = name, path?: string) =>
  observeMemory(
    root,
    {
      name,
      path,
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

test("a killed lock holder releases the OS lock without deleting a live writer's lock", async (t) => {
  const { alpha, sync } = await fleet(t);
  const holder = spawn(process.execPath, [
    "--experimental-strip-types",
    "--input-type=module",
    "-e",
    `import { withMemoryLock } from ${JSON.stringify(new URL("./observe-memory.ts", import.meta.url))};
     await withMemoryLock(process.argv[1], () => {
       console.log("locked");
       return new Promise(() => setInterval(() => {}, 1000));
     });`,
    alpha,
  ]);
  const closed = once(holder, "close");
  try {
    assert.equal(
      String((await once(holder.stdout, "data", { signal: AbortSignal.timeout(5000) }))[0]).trim(),
      "locked",
    );
    await assert.rejects(sync("alpha"), /busy/);
  } finally {
    holder.kill("SIGKILL");
    await closed;
  }
  await note(alpha, "After crash");
  assert.deepEqual(await sync("alpha"), []);
});

test("case and Unicode aliases are rejected before committing or blocking future exports", async (t) => {
  const { alpha, kikir, sync } = await fleet(t);
  await note(alpha, "Topic", "first", "projects");
  await note(alpha, "Another", "first", "café");
  const before = git(alpha, "rev-parse", "HEAD");
  await assert.rejects(note(alpha, "Topic", "second", "Projects"), /conflicting/);
  await assert.rejects(note(alpha, "Another", "second", "cafe\u0301"), /conflicting/);
  await assert.rejects(note(alpha, "Memory"), /conflicting/);
  assert.equal(git(alpha, "rev-parse", "HEAD"), before);
  assert.equal(git(alpha, "status", "--porcelain"), "");
  await note(alpha, "Unrelated");
  await sync("alpha");
  assert.deepEqual(await sync("kikir"), []);
  assert.match(await readFile(join(kikir, "MEMORY.md"), "utf8"), /unrelated.md/);
});

test("disjoint edits merge the session union with both versions of the prose", async (t) => {
  const { alpha, kikir, nemesis, sync } = await fleet(t);
  await note(alpha, "Seed", "first\nunchanged\nlast");
  await sync("alpha");
  await sync("kikir");
  await note(alpha, "Seed", "FIRST\nunchanged\nlast");
  await note(kikir, "Seed", "first\nunchanged\nLAST");
  for (const host of ["alpha", "kikir", "alpha", "nemesis"]) assert.deepEqual(await sync(host), []);
  for (const root of [alpha, kikir, nemesis]) {
    const entry = await readFile(join(root, "seed.md"), "utf8");
    assert.match(entry, /FIRST\nunchanged\nLAST/);
    assert.deepEqual(
      parseSessions(entry),
      ["Seed", "first\nunchanged\nlast", "FIRST\nunchanged\nlast", "first\nunchanged\nLAST"].sort(),
    );
  }
});

for (const offline of [false, true]) {
  test(`restore the owner's bundle before publication (new offline writes: ${offline})`, async (t) => {
    const { alpha, kikir, sync } = await fleet(t);
    await note(alpha, "Published");
    await sync("alpha");
    await note(kikir, "Remote");
    await sync("kikir");
    await rm(alpha, { recursive: true });
    git(dirname(alpha), "clone", "-q", "seed", "alpha");
    git(alpha, "branch", "-m", "alpha");
    await appendFile(join(alpha, ".git/info/exclude"), "\n/MEMORY.md\n");
    await writeFile(join(alpha, ".git/pi-memory-host"), "alpha");
    if (offline) await note(alpha, "Offline");
    assert.deepEqual(await sync("alpha"), []);
    assert.deepEqual(await sync("kikir"), []);
    for (const root of [alpha, kikir]) {
      const index = await readFile(join(root, "MEMORY.md"), "utf8");
      assert.match(index, /published.md/);
      assert.match(index, /remote.md/);
      if (offline) assert.match(index, /offline.md/);
      assert.equal(git(root, "status", "--porcelain"), "");
    }
  });
}

test("regenerate missing and corrupt owned bundles without dropping import history", async (t) => {
  const { alpha, kikir, exchange, sync } = await fleet(t);
  await note(alpha, "Local");
  await sync("alpha");
  await note(kikir, "Remote");
  await sync("kikir");
  await sync("alpha");
  const bundle = join(exchange, "alpha.bundle");
  await rm(bundle);
  await sync("alpha");
  const expected = git(alpha, "rev-parse", "HEAD");
  const intact = await readFile(bundle);
  for (const damaged of [intact.subarray(0, -32), Buffer.from("broken header")]) {
    await writeFile(bundle, damaged);
    assert.deepEqual(await sync("alpha"), []);
    assert.equal(git(alpha, "bundle", "list-heads", bundle), expected + " refs/heads/alpha");
    assert.ok((await readFile(bundle)).length > damaged.length);
  }
  assert.equal((await readdir(join(alpha, ".git"))).filter((p) => p.startsWith("pi-damaged-")).length, 2);
  assert.deepEqual(await sync("kikir"), []);
  assert.equal(git(kikir, "rev-parse", "peers/alpha"), expected);
});

test("never replace a damaged bundle without a trusted prior export", async (t) => {
  const { exchange, sync } = await fleet(t);
  await mkdir(exchange);
  const path = join(exchange, "alpha.bundle");
  await writeFile(path, "unknown");
  await assert.rejects(sync("alpha"));
  assert.equal(await readFile(path, "utf8"), "unknown");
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

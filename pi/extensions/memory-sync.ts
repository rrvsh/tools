import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  GIT_AUTHOR_EMAIL,
  GIT_AUTHOR_NAME,
  INDEX_HEADING,
  indexItemFor,
  parseSessions,
  validateMemoryPaths,
  withMemoryLock,
} from "./observe-memory.ts";

const regularFile = async (path: string) => {
  try {
    if (!(await lstat(path)).isFile()) throw new Error("Expected a regular file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

export const optionalFile = async (path: string) => ((await regularFile(path)) ? readFile(path, "utf8") : undefined);

const atomicWrite = async (path: string, data: string, staging = dirname(path)) => {
  const temporary = join(staging, `pi-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
};

// Runs only in the background worker. Never forward Git output (private topics) to service logs.
export const reconcile = async (root: string, exchange: string, host: string, peers: string[]) => {
  const metadata = join(root, ".git");
  const owner = await optionalFile(join(metadata, "pi-memory-host"));
  if (owner === undefined) return [];
  if (owner.trim() !== host || ![host, ...peers].every((name) => /^[a-z][a-z0-9-]*$/.test(name))) {
    throw new Error("Invalid memory host");
  }
  return withMemoryLock(root, async () => {
    const run = (args: string[], input?: string, indexFile?: string) =>
      execFileSync(
        "git",
        [
          "--no-optional-locks",
          "-c",
          `user.name=${GIT_AUTHOR_NAME}`,
          "-c",
          `user.email=${GIT_AUTHOR_EMAIL}`,
          "-c",
          "commit.gpgSign=false",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "maintenance.auto=false",
          ...args,
        ],
        {
          cwd: root,
          input,
          encoding: "utf8",
          stdio: "pipe",
          maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: indexFile },
        },
      );
    const git = (...args: string[]) => run(args);
    const branch = `refs/heads/${host}`;
    const clean = () => {
      if (git("symbolic-ref", "HEAD").trim() !== branch || git("status", "--porcelain", "-z", "-uall")) {
        throw new Error("Memory checkout needs review");
      }
      git("check-ignore", "-q", "--", "MEMORY.md");
    };
    clean();
    let head = git("rev-parse", "HEAD").trim();
    // Inspect committed blobs before checkout. Reject symlinks, Git control files,
    // case collisions and malformed metadata rather than exposing a partial index.
    const render = (tree: string) => {
      const lines = [INDEX_HEADING, ""];
      const entries = git("ls-tree", "-rz", tree)
        .split("\0")
        .filter(Boolean)
        .map((record) => {
          const match = record.match(/^100644 blob ([a-f0-9]+)\t([^\x00-\x1f]+\.md)$/);
          if (!match) throw new Error("Invalid memory tree");
          const [, oid, path] = match;
          return { oid, path };
        });
      validateMemoryPaths(entries.map(({ path }) => path));
      // One Git process for all blobs, including on periodic idle checks. Batch sizes are bytes.
      const blobs = Buffer.from(run(["cat-file", "--batch"], entries.map(({ oid }) => oid + "\n").join("")));
      let offset = 0;
      for (const { oid, path } of entries) {
        const end = blobs.indexOf(10, offset);
        const [id, type, size] = blobs.toString("ascii", offset, end).split(" ");
        if (id !== oid || type !== "blob" || !/^\d+$/.test(size)) throw new Error("Invalid memory blob");
        offset = end + 1 + Number(size);
        if (blobs[offset] !== 10) throw new Error("Incomplete memory blob");
        const entry = blobs.toString("utf8", end + 1, offset);
        offset++;
        parseSessions(entry);
        const header = entry.slice(4, entry.indexOf("\n---\n", 4));
        const fields = ["name", "description"].map((field) => {
          const value = JSON.parse(header.match(new RegExp(`^${field}: (.+)$`, "m"))?.[1] ?? "null");
          if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value))
            throw new Error("Invalid memory field");
          return value;
        });
        lines.push(indexItemFor(path, fields[0], fields[1]).indexItem);
      }
      return `${lines.join("\n")}\n`;
    };
    let index = render(head);
    await mkdir(exchange, { recursive: true, mode: 0o700 });
    const lastImport = join(metadata, "pi-memory-import");
    const bundle = join(exchange, `${host}.bundle`);
    // Only resolve ordinary three-way text conflicts. Give all three versions
    // the same union of session IDs, then let Git decide if the prose merges.
    const mergeTree = async (tip: string) => {
      let output: string;
      try {
        return git("merge-tree", "--write-tree", "-z", "--no-messages", head, tip).split("\0")[0];
      } catch (error) {
        if ((error as { status?: number }).status !== 1) throw error;
        output = (error as { stdout: string }).stdout;
      }
      const [tree, ...lines] = output.split("\0");
      const stages = new Map<string, string[]>();
      for (const line of lines) {
        if (!line) break;
        const match = line.match(/^100644 ([0-9a-f]+) ([123])\t(.+)$/);
        if (!match) throw new Error("Structural conflict");
        const [, oid, stage, path] = match;
        const blobs = stages.get(path) ?? [];
        if (Number(stage) !== blobs.length + 1) throw new Error("Structural conflict");
        blobs.push(oid);
        stages.set(path, blobs);
      }
      if (!stages.size) throw new Error("Unresolved merge");
      const scratch = await mkdtemp(join(metadata, "pi-merge-"));
      const indexFile = join(scratch, "index");
      try {
        run(["read-tree", tree], undefined, indexFile);
        for (const [path, ids] of stages) {
          if (ids.length !== 3) throw new Error("Structural conflict");
          const texts = ids.map((oid) => git("cat-file", "blob", oid));
          const sessions = [...new Set(texts.flatMap(parseSessions))].sort();
          const [base, ours, theirs] = texts.map((text) => {
            const normalized = text.replace(/^  sessions: .+$/m, () => "  sessions: " + JSON.stringify(sessions));
            return run(["hash-object", "-w", "--stdin"], normalized).trim();
          });
          const oid = git("merge-file", "--object-id", ours, base, theirs).trim();
          run(["update-index", "--cacheinfo", "100644", oid, path], undefined, indexFile);
        }
        return run(["write-tree"], undefined, indexFile).trim();
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    };
    const integrate = async (peer: string, tip: string) => {
      const base = git("merge-base", head, tip).trim();
      if (base === tip) return;
      // Never start a conflicted merge in the live checkout.
      const next =
        base === head
          ? tip
          : git(
              "commit-tree",
              await mergeTree(tip),
              "-p",
              head,
              "-p",
              tip,
              "-m",
              `memory(sync): integrate ${peer}`,
            ).trim();
      const candidate = render(next);
      clean();
      if (git("rev-parse", "HEAD").trim() !== head) throw new Error("Head changed");
      // A merge with our restored bundle may include unpublished local changes.
      if (peer !== host) await atomicWrite(lastImport, next);
      git("merge", "--ff-only", "--no-overwrite-ignore", next);
      head = next;
      index = candidate;
    };

    // Validate changed packs in an empty repository: bundle headers alone don't
    // prove the pack is intact, especially when we already have its objects.
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const loadBundle = async (peer: string) => {
      const file = join(exchange, `${peer}.bundle`);
      const receipt = join(metadata, `pi-bundle-${peer}`);
      const ref = `refs/heads/${peer}`;
      const remote = `refs/remotes/peers/${peer}`;
      const old = git("for-each-ref", "--format=%(objectname)", remote).trim();
      if (!(await regularFile(file))) return { old, hash: undefined };
      const bytes = await readFile(file);
      const hash = digest(bytes);
      if (old && (await optionalFile(receipt)) === `${old} ${hash}`) return { old, tip: old, hash };
      const scratch = await mkdtemp(join(metadata, "pi-bundle-"));
      try {
        const snapshot = join(scratch, "snapshot.bundle");
        const bare = join(scratch, "bare");
        await writeFile(snapshot, bytes, { mode: 0o600 });
        git("init", "--bare", "--quiet", bare);
        const fetch = [
          "-c",
          "fetch.fsckObjects=true",
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-auto-maintenance",
        ];
        try {
          git("-C", bare, ...fetch, snapshot, `${ref}:${ref}`);
        } catch (error) {
          // Repair only our own recorded export. Never discard an unknown
          // newer tip or the sole copy of an unverified bundle after reinstall.
          if (peer !== host || !old) throw error;
          let advertised: string | undefined;
          try {
            advertised = git("bundle", "list-heads", snapshot, ref).trim().split(" ")[0];
          } catch {
            // Preserve unreadable headers privately too; the recorded tip must still be available.
          }
          if (advertised !== undefined && advertised !== old) throw error;
          await rename(snapshot, join(metadata, `pi-damaged-${hash}.bundle`));
          return { old, hash };
        }
        const tip = git("-C", bare, "rev-parse", ref).trim();
        git(...fetch, bare, ref);
        if (old) git("merge-base", "--is-ancestor", old, tip);
        git("update-ref", remote, tip, old);
        await atomicWrite(receipt, `${tip} ${hash}`);
        return { old, tip, hash };
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    };

    // A reinstalled host can be behind its own published history. Recover it
    // first, retaining any new offline commits made since the seed was cloned.
    const { old, tip: published, hash: previousHash } = await loadBundle(host);
    const prior = published ?? old;
    if (prior) await integrate(host, prior);
    // Export before integrating peers. Re-exporting imports alone would cause
    // an endless exchange of merge commits. Missing exports must still heal.
    if (!published || (head !== published && head !== (await optionalFile(lastImport)))) {
      const temporary = join(exchange, `.pi-memory-${randomUUID()}.tmp`);
      try {
        git("bundle", "create", temporary, branch);
        await chmod(temporary, 0o600);
        if (git("bundle", "list-heads", temporary, branch).trim() !== `${head} ${branch}`)
          throw new Error("Head changed");
        const hash = digest(await readFile(temporary));
        const currentHash = (await regularFile(bundle)) ? digest(await readFile(bundle)) : undefined;
        if (currentHash !== previousHash) throw new Error("Bundle changed during reconciliation");
        await rename(temporary, bundle);
        git("update-ref", `refs/remotes/peers/${host}`, head, prior);
        await atomicWrite(join(metadata, `pi-bundle-${host}`), `${head} ${hash}`);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    const blocked: string[] = [];
    for (const peer of peers) {
      if (peer === host) continue;
      try {
        const { tip } = await loadBundle(peer);
        if (tip) await integrate(peer, tip);
      } catch {
        blocked.push(peer);
      }
    }
    clean();
    if (git("rev-parse", "HEAD").trim() !== head) throw new Error("Head changed");
    const path = join(root, "MEMORY.md");
    // A killed index refresh must not strand an untracked temp file in the checkout.
    if (index !== (await optionalFile(path))) await atomicWrite(path, index, metadata);
    return blocked;
  });
};

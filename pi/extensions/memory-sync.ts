import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  GIT_AUTHOR_EMAIL,
  GIT_AUTHOR_NAME,
  INDEX_HEADING,
  indexItemFor,
  parseSessions,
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

const atomicWrite = async (path: string, data: string) => {
  const temporary = `${path}.${randomUUID()}.tmp`;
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
    const run = (args: string[], input?: string) =>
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
          ...args,
        ],
        {
          cwd: root,
          input,
          encoding: "utf8",
          stdio: "pipe",
          maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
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
      const paths = new Set<string>();
      const lines = [INDEX_HEADING, ""];
      const entries = git("ls-tree", "-rz", tree)
        .split("\0")
        .filter(Boolean)
        .map((record) => {
          const match = record.match(/^100644 blob ([a-f0-9]+)\t([^\x00-\x1f]+\.md)$/);
          if (!match) throw new Error("Invalid memory tree");
          const [, oid, path] = match;
          const key = path.normalize("NFC").toLowerCase();
          if (key === "memory.md" || paths.has(key) || key.split("/").some((part) => part.startsWith("."))) {
            throw new Error("Invalid memory path");
          }
          paths.add(key);
          return { oid, path };
        });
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
    const advertised = (file: string, ref: string) => {
      const [oid, name] = git("bundle", "list-heads", file, ref).trim().split(" ");
      if (!oid || name !== ref) throw new Error("Wrong bundle branch");
      return oid;
    };
    // Export local commits before integrating peers. Re-exporting every merge would
    // cause two peers to create new merge commits forever, even with identical trees.
    if (head !== (await optionalFile(lastImport))) {
      const published = (await regularFile(bundle)) && advertised(bundle, branch);
      if (published && published !== head) git("merge-base", "--is-ancestor", published, head);
      if (published !== head) {
        const temporary = join(exchange, `.pi-memory-${randomUUID()}.tmp`);
        try {
          git("bundle", "create", temporary, branch);
          await chmod(temporary, 0o600);
          if (advertised(temporary, branch) !== head) throw new Error("Head changed");
          await rename(temporary, bundle);
        } finally {
          await rm(temporary, { force: true });
        }
      }
    }
    const blocked: string[] = [];
    for (const peer of peers) {
      if (peer === host) continue;
      try {
        const file = join(exchange, `${peer}.bundle`);
        if (!(await regularFile(file))) continue;
        const ref = `refs/heads/${peer}`;
        const remote = `refs/remotes/peers/${peer}`;
        const tip = advertised(file, ref);
        const old = git("for-each-ref", "--format=%(objectname)", remote).trim();
        if (tip !== old) {
          git(
            "-c",
            "fetch.fsckObjects=true",
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-auto-maintenance",
            file,
            ref,
          );
          if (old) git("merge-base", "--is-ancestor", old, tip);
          git("update-ref", remote, tip, old);
        }
        const base = git("merge-base", head, tip).trim();
        if (base === tip) continue;
        // merge-tree reports conflicts without ever starting a live merge.
        const next =
          base === head
            ? tip
            : git(
                "commit-tree",
                git("merge-tree", "--write-tree", head, tip).trim(),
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
        await atomicWrite(lastImport, next);
        git("merge", "--ff-only", "--no-overwrite-ignore", next);
        head = next;
        index = candidate;
      } catch {
        blocked.push(peer);
      }
    }
    clean();
    if (git("rev-parse", "HEAD").trim() !== head) throw new Error("Head changed");
    const path = join(root, "MEMORY.md");
    if (index !== (await optionalFile(path))) await atomicWrite(path, index);
    return blocked;
  });
};

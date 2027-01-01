# Pi observe memory

`pi/extensions/observe-memory.ts` gives Pi one global, plain-Markdown memory. It exposes a single `observe` tool and injects the complete `MEMORY.md` index into the system prompt before every request.

## Storage

Memory defaults to `~/Agents/pi-memory`. Set `PI_MEMORY_DIR` to use another directory, including for tests.

The directory is a dedicated Git repository:

```text
~/Agents/pi-memory/
├── .git/
├── MEMORY.md
├── feedback/
│   └── review-complete-diffs.md
└── user-preferences.md
```

`path` is an optional directory relative to the memory root. The extension derives a lowercase kebab-case filename from `name`. For example, `path: feedback` and `name: Review complete diffs` produce `feedback/review-complete-diffs.md`.

Each entry follows Claude Code's memory frontmatter shape:

```markdown
---
name: "Review complete diffs"
description: "Inspect every changed file before committing"
metadata:
  type: "feedback"
  sessions: ["019abcde-..."]
---

Review every changed file, including staged files.
```

The supported types are:

- `user`: the user's role, expertise, and working preferences
- `feedback`: corrections and confirmed approaches
- `project`: ongoing work and decisions that cannot be derived from code or Git
- `reference`: where to find information outside the current project

The extension records the current Pi session ID automatically. Replacing an entry retains its prior session IDs and adds the current one once.

## Observe tool

`observe` accepts:

- `path`: optional relative directory; it never contains the filename
- `name`: frontmatter name, index text, and filename source
- `description`: frontmatter and index description
- `metadata.type`: one of the four supported types
- `content`: Markdown body
- `replace`: optional permission to replace the entry at the derived path

A new observation creates its entry and adds a link to `MEMORY.md`. An existing entry is rejected unless `replace` is true. Replacement updates the same file and index item. The flag is operational and is not stored in frontmatter.

The extension does not prune, categorize, summarize, delete, or limit the index. Agents may choose folders through `path`; top-level files are also valid.

## Git history

Every successful `observe` call commits the topic and updates the local index. Standalone repositories also track `MEMORY.md` and initialize on first use. In bundle mode the index is generated, never committed.

Generated messages use these forms:

```text
memory(feedback): observe review complete diffs
memory(feedback): replace review complete diffs
```

A valid replacement creates a commit even when its resulting files are unchanged. This keeps one history record per successful operation.

The memory repository must be clean before `observe` runs. Staged, unstaged and non-ignored untracked changes block the call, even with `replace: true` or `status.showUntrackedFiles=no`. A dirty refusal creates no topic directory, files or commit.

### Recovering from an observe error

When `observe` execution throws, the same Pi tool error includes an `Agent:` comment. The agent handles routine recovery. There is no separate log, queue, fallback file or automatic retry. Pi schema checks before execution and prompt index reads are not save attempts.

1. **Check the outcome privately.** If the error says **outcome uncertain**, a commit may already exist. Do not repeat the call or report a failed save. Inspect local history, status and locks in the configured memory directory. If the commit exists, do not save it again. If you cannot determine the outcome safely, stop and escalate.
2. **Diagnose and manually fix safe local issues yourself.** For example, correct invalid input or wait for another writer to finish. If the memory repository is initialized, check `git status --short --untracked-files=normal` privately. Preserve unrelated work, including staged and untracked files. Never remove locks, bypass writer checks or write the observation directly. If an entry exists, use `replace: true` only for a deliberate update to that same memory.
3. **Verify before retrying.** Confirm the issue is fixed, the observation is still unsaved and any existing memory repository is clean. Only then retry through `observe` using the original input from this session with any necessary corrections. Report success only after verifying the commit.

Involve the user only for a genuine blocker, such as unclear ownership of edits or missing permission. State what is needed without quoting the observation, file names, Git output or other private details.

Pi runs `observe` sequentially. The extension checks staged content and verifies the commit's parent, tree and Git indexes before publishing. In bundle mode, the extension and worker also share a local transaction lock. Use only trusted hooks that do not change staging. Never sync a live checkout.

On a confirmed commit failure, the extension discards its temporary staging and only rolls back files still containing the bytes it wrote. If Git may have updated HEAD or the index changed unexpectedly, it leaves the files and any remaining lock for private review.

Inspect the history with ordinary Git commands:

```sh
git -C ~/Agents/pi-memory log --stat
git -C ~/Agents/pi-memory status
git -C ~/Agents/pi-memory show <commit>
```

## Sharing memory across machines

The development profile excludes `/pi-memory` from the Agents Syncthing folder. Each computer owns a local branch named after its host and one full Git bundle at `~/Agents/pi-memory-sync/<host>.bundle`. All three computers must be trusted: bundles include **all reachable history**, not just current topics. Do not share this folder with additional devices or publish bundles.

The systemd user service / launchd agent watches local branch changes and bundle arrivals, with a one-minute fallback. Local observations are visible on the next Pi request. Remote visibility depends on Syncthing delivery and a successful reconciliation. The worker runs independently of Pi and only handles the default path, not custom `PI_MEMORY_DIR` repositories.

On startup and whenever bundle bytes change, the worker verifies the pack in an empty repository before fetching new objects. On reinstall, let Syncthing restore the exchange directory **before** enabling the ownership marker. The worker integrates the owner's previous export first, including any compatible changes written offline. It can regenerate a missing bundle from the local branch and preserve a damaged, previously recognized export under `.git/pi-damaged-*.bundle` before replacing it. It refuses unknown damaged history and rewinds.

Each pass exports local commits by atomic rename before importing peers. A peer's tip is kept under `refs/remotes/peers/<host>`. The worker previews merges with `git merge-tree`, validates the result, fast-forwards the live checkout and regenerates `MEMORY.md` from committed frontmatter. It does not re-export an import alone, preventing endless merge exchanges. Branch tips can differ even when all topics agree. The next local commit includes the integrated history.

In bundle mode, paths must not collide after case and Unicode normalization. When two edits conflict in the session list, the worker combines session IDs and retries a three-way text merge of the topic. Overlapping prose edits still require manual review. Edit topics, not the disposable `MEMORY.md` index.

### Coordinated cutover

Activation changes the ignore rules but **does not migrate or repair memory**. A worker without `.git/pi-memory-host` waits. Until cutover, changes on an upgraded host stay local.

1. Stop all Pi writers and pause Agents sync everywhere. Back up each whole directory outside Syncthing, including Git metadata, untracked files and conflict copies. Keep the backups until all hosts are verified.
2. Reconcile all histories and loose files in a separate private checkout. Inspect conflict refs, reflogs and displaced topics; compare the index against every topic. Resolve conflicts deliberately. Do not bootstrap from one machine's HEAD alone.
3. In that clean seed, remove **only** the index from tracking with `git rm --cached -- MEMORY.md` and commit once. Use the same seed commit on every machine. The resulting tree should contain only regular UTF-8 Markdown topics with observe frontmatter. Keep the seed private.
4. Activate the updated profile on all computers. Verify `/pi-memory` in each Agents ignore file and confirm Syncthing has loaded it before replacing the old checkouts or resuming sync. Keep the exchange directory empty on first rollout. Do not delete existing bundles during a reinstall.
5. Put a fresh clone of the seed at `~/Agents/pi-memory` on each host. In the clone, with `host` set to the exact configured computer name, run:

   ```sh
   git branch -m "$host"
   printf '\\n/MEMORY.md\\n' >> .git/info/exclude
   git status --short
   # Only after verifying the checkout is clean and on the expected branch:
   printf '%s\\n' "$host" > .git/pi-memory-host
   ```

6. Verify the generated index, clean Git status and one valid bundle per computer. Resume Agents sync and start fresh Pi processes. Test a new observation in each direction and compare topic trees, not branch hashes. For rollback, stop workers and writers first; preserve post-cutover commits and bundles. Do not re-enable checkout sync.

### Troubleshooting

A dirty checkout stops local reconciliation. A bad bundle, history rewind or merge conflict blocks that peer, not the live checkout. Inspect worker logs, `git status`, `git branch -r` and `git log --graph --all` privately. To resolve a conflict, stop the worker and writers, merge the relevant `peers/<host>` branch manually, preserve session IDs, commit the resolution and restart. Later commits from the blocked peer wait for resolution. The OS automatically releases the advisory lock when its holder exits. Leave `.git/pi-memory.flock` in place: the file itself does not mean the lock is held. After an interruption, review any dirty files or Git index lock privately. The worker never deletes Git locks or discards unfinished edits.

Run isolated tests with `nix develop -c node --experimental-strip-types --test pi/extensions/{observe-memory,memory-sync}.test.ts`.

## Prompt behaviour

Before every agent request, the extension rereads `MEMORY.md` and adds a dedicated system-prompt section containing:

- the memory directory
- usage guidance
- the complete index

Topic files are not loaded automatically. The agent reads a linked file with its ordinary file tools when the index says it is relevant. There is no index size limit in this first iteration.

## Editing the extension

User-facing copy and defaults are constants at the top of `pi/extensions/observe-memory.ts`. They include the tool description, prompt guidance, default directory, index heading, and Git identity.

The extension is enabled declaratively from `nix/modules/pi-agent.nix`. The profile supplies Node, Git (including `merge-file --object-id`), and Python 3 for the advisory lock. No third-party Python or Node modules are needed by the worker.

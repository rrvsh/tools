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

Every successful `observe` call creates one commit containing the entry and `MEMORY.md`. The first call initializes the repository and creates the first commit without a separate bootstrap commit.

Generated messages use these forms:

```text
memory(feedback): observe review complete diffs
memory(feedback): replace review complete diffs
```

A valid replacement creates a commit even when its resulting files are unchanged. This keeps one history record per successful operation.

The memory repository must be clean before `observe` runs. This prevents an automatic observation from absorbing unrelated manual edits. If writing or committing fails, the extension restores the entry and index to their previous state.

Inspect the history with ordinary Git commands:

```sh
git -C ~/Agents/pi-memory log --stat
git -C ~/Agents/pi-memory status
git -C ~/Agents/pi-memory show <commit>
```

## Prompt behaviour

Before every agent request, the extension rereads `MEMORY.md` and adds a dedicated system-prompt section containing:

- the memory directory
- usage guidance
- the complete index

Topic files are not loaded automatically. The agent reads a linked file with its ordinary file tools when the index says it is relevant. There is no index size limit in this first iteration.

## Editing the extension

User-facing copy and defaults are constants at the top of `pi/extensions/observe-memory.ts`. They include the tool description, prompt guidance, default directory, index heading, and Git identity.

The extension is enabled declaratively from `nix/modules/pi-agent.nix`. It requires Pi, Node's standard library, and Git; Git is already provided by the declarative Tools environment.

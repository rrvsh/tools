---
name: zmx
description: Manage ZMX sessions. Use this when asked to kill yourself or the session, or when setting the session name.
---

# ZMX

`zmx` is the session manager I use.
You are not allowed to run any `zmx` commands unless explicitly instructed to.
Use `tmux` for anything requiring multiplexing or session management.

## Name the current live session

The top-level interactive agent owns the shared session title. Delegated subagents use the same ZMX session and must not set or clear its `title` for their own task. They may suggest a title to the top-level agent instead.

When explicitly instructed to name the current session, the top-level agent sets its `title` label to a short, descriptive lower-case kebab-case name:

```sh
ZMX_SESSION_PREFIX= zmx set . title=<short-descriptive-name>
```

The ZMX title extension displays this label in Pi's footer. This does not change Pi's generated thread title or the underlying timestamp-based ZMX session name.

## End only the current ZMX session

Only the top-level agent may do this, on explicit request. Run `scripts/kill-current.sh` without arguments relative to this skill directory.
If it fails, stop and report the error. Never signal a parent process or try to close the outer shell. The parent may be the user service manager.

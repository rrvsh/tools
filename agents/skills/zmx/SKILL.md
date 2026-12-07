---
name: zmx
description: Manage ZMX sessions. Use this when asked to kill yourself or the session.
---

# ZMX

`zmx` is the session manager I use.
You are not allowed to run any `zmx` commands unless explicitly instructed to.
Use `tmux` for anything requiring multiplexing or session management.

## Name the current live session

When explicitly instructed to name the current session, set its `title` label to a short, descriptive lower-case kebab-case name:

```sh
ZMX_SESSION_PREFIX= zmx set . title=<short-descriptive-name>
```

Verify the label afterward:

```sh
ZMX_SESSION_PREFIX= zmx get .
```

This changes the displayed title, not the underlying timestamp-based session name.

## Kill the current session and its containing shell

This is used when ending off a thread or `zmx` session.
This could be conditional e.g. after a task is complete.
Run `scripts/kill-current.sh` relative to this skill directory.

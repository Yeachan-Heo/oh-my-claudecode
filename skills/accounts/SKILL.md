---
name: accounts
description: "Manage the provider account pool: list, status, pin, auto, reset or next; inspect active accounts."
argument-hint: "[list | status | pin <id> [--strict] | auto | reset <id> | next]"
level: 2
disable-model-invocation: true
omc-on-demand: true
---

# Accounts Skill

Manages the provider account pool of the active provider profile with `provider-accounts.cjs`. The running gateway sees each change on its next request; no restart is needed.

## Commands

Run the command with Bash, from the plugin root:

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/provider/provider-accounts.cjs" <command>
```

If `CLAUDE_PLUGIN_ROOT` is not set, locate `scripts/provider/provider-accounts.cjs` under the active OMC plugin directory.

| Request | Command | Inside a session |
|---------|---------|------------------|
| no argument, `list`, `status` | `list` or `status` | runs |
| `status --json` | `status --json` | runs |
| `pin <id>` | `pin <id>` | runs; pins this session |
| `pin <id> --strict` | `pin <id> --strict` | runs; pins this session without rotation: while the account is benched the session gets the local answer |
| `auto` | `auto` | runs; removes this session's pin |
| `reset <id>` | `reset <id>` | runs; clears the benches of the account |
| `next` | `next` | runs; prints the account this session would get, changes nothing |
| `add ...`, `remove <id>` | `add` or `remove` | refused (exit 2); see below |

Do not add `--session`: inside a session the selector is the session itself. Do not add `--labels`: it is refused inside a session.

## Adding and removing accounts

`add` and `remove` change the profile file and, for `add`, store a token. They need a terminal. Inside a session they exit with code 2 and print a command. Show that command to the user and stop there. Do not run it from the session, and do not ask for a token in the session.

## Output rules

- Report the output of the command as given. It contains ids, types, states, reset times and reasons only.
- Never print or repeat account labels, key file paths, tokens or the contents of key files. If a request needs one of them, tell the user to run `provider-accounts.cjs list --labels` in a terminal.

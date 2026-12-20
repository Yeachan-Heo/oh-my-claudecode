# Session recovery

After a restart, a crash, or a shutdown, the Claude Code sessions that were running are interrupted. With `OMC_RECOVER=1`
OMC records where each session ran, and `omc recover` finds the interrupted sessions and resumes them.

The switch is off by default. With it off, no recovery file is written and no pending question is kept.

## What gets recorded

- `<omc state root>/state/sessions/<session id>/recover.json` at SessionStart: working directory, transcript path, boot
  time, permission mode, model, and the plugin root.
- `<global state root>/recover/projects.jsonl`: one row per project state root (no duplicates).
- `<omc state root>/state/sessions/<session id>/pending-ask.json` while an `AskUserQuestion` waits for an answer. It is
  removed by the answer (PostToolUse with the same tool use id), by an interrupt (Interrupt hook), or shown once on resume.

The global state root is `OMC_STATE_DIR` when set, otherwise `~/.omc`.

## Commands

```
omc recover list [--json]
omc recover resume <session-id...> [--max 10] [--prompt <text>] [--allow-bypass] [--dry-run]
omc recover auto
```

- `list` classifies the sessions whose run ledger has a start without an end, and whose boot time changed or whose
  transcript has been idle for ten minutes with no resumed `claude` process.
- `resume` starts `claude --resume <id>` in a detached tmux session named `omc-recover-<id>` in the saved directory.
  It needs `tmux` and `claude` on PATH. The plugin root is passed with `--plugin-dir` when it is outside the host's
  plugin folder. The bypass-permissions mode is not restored unless `--allow-bypass` is given.
- `auto` resumes every session whose boot time changed. It needs `OMC_RECOVER=1`. Install it as a user service that
  runs at login, for example a systemd user unit:

```
[Unit]
Description=Resume sessions interrupted by a restart

[Service]
Type=oneshot
Environment=OMC_RECOVER=1
ExecStart=/usr/bin/env omc recover auto

[Install]
WantedBy=default.target
```

`OMC_RECOVER_BOOT_TIME` (seconds since the epoch) replaces the current boot time. It exists for tests.

## Kinds

| Kind | Meaning |
| --- | --- |
| `interrupted_turn` | The session was running and stopped mid-turn. |
| `interrupted_prompt` | The last transcript row is a user prompt with no answer. |
| `degraded_history` | The transcript is missing or unreadable. It is never resumed. |

## Exit codes

- `0`: done.
- `1`: `tmux` or `claude` is not on PATH, or `auto` runs without `OMC_RECOVER=1`.
- `2`: the session is not interrupted, is `degraded_history`, or its saved directory no longer exists.
- `3`: the session was resumed three times within five minutes. An `operator_required` row is written to
  `<global state root>/recover/resumes.jsonl`; a person decides what to do next.

## Limits

- Background sessions (agent view) are treated like terminal sessions. `claude respawn <id>` for them is not verified.
- The herdr multiplexer is not used; resume always goes through tmux.
- How the host answers an unclosed `tool_use` on resume is not verified on a live host.

# Session recovery

After a restart, a crash, or a shutdown, the Claude Code sessions that were running are interrupted. With `OMC_RECOVER=1`
OMC records where each session ran and which claude process ran it. `omc recover` lists the interrupted sessions and
resumes them.

The switch is off by default. With it off, no recovery file is written and no pending question is kept. A SessionStart with it off clears the host fields of an existing record, so that session is not listed; it writes no new file.

## What gets recorded

- `<omc state root>/state/sessions/<session id>/recover.json` at SessionStart: working directory, transcript path, boot
  time, permission mode (when the host sends it), model, plugin root, config directory, and the claude host process (its
  pid and start time), the machine id, the host name and the pid namespace (Linux, when readable).
- `<global state root>/recover/projects.jsonl`: one row per project state root (no duplicates).
- `<omc state root>/state/sessions/<session id>/pending-ask.json` while an `AskUserQuestion` waits for an answer. It is
  removed by the answer (PostToolUse with the same tool use id), by an interrupt (Interrupt hook), or shown once on resume.

The global state root is `OMC_STATE_DIR` when set, otherwise `~/.omc`.

## What counts as interrupted

A session is listed only when all three hold:

1. Its run ledger has a start edge with no end edge. The ledger records the watched modes only: `ralph`, `autopilot`,
   `team` and `ultragoal`, when they are started through the OMC state tools. A session without one of these modes is
   not listed.
2. Its mode state for that run is still `active: true`. A mode switched off by a direct write leaves no end edge, so
   this is read from the state file.
3. Its recover record names the claude host process, and that process is gone, or its pid now belongs to another program
   (a start time more than five seconds off). A claude host still at the recorded pid always counts as alive. A record without a machine id or host name, a record from another machine (another machine id or host name), or one from another pid namespace is not proof either: the session is not listed. After a restart (same machine id, other boot time) the pid namespace is not compared, and the host start time decides.

A session without proof for the third point is not listed. A running session is not listed, however it was started, but see the exception below
(`claude`, `claude -r`, `claude --continue` or `claude --resume`). The host process is the first ancestor of the
SessionStart hook whose command is one of the host forms listed below. When none is found, the record is still written, without a host pid,
and the session is never listed. The one exception is a session resumed by hand without the OMC hooks (for example with `DISABLE_OMC=1`, or with the plugin not loaded): its hooks do not run, so its record keeps the host pid of an earlier start, and it is listed while it runs. The check reads the process table with `ps` (Linux and macOS), run with
the C locale and the UTC zone, so the start time reads the same whatever the hook or the CLI was started with. A process owned by another user, which cannot be signalled (EPERM), is read through `ps` the same way.

The host process is recognized by its command line: `claude`; `node` or `bun` running `claude-code/cli.js`; the app binary
`~/.claude/remote/ccd-cli/<version>`; and the native install `~/.local/share/claude/versions/<version>`. The remote server
(`~/.claude/remote/srv/<hash>/server`), MCP servers and shells never match.

## Commands

```
omc recover list [--json]
omc recover resume <session-id...> [--max 10] [--prompt <text>] [--allow-bypass] [--dry-run]
omc recover auto
```

- `list` shows each interrupted session with its kind and reason. Reason `boot-changed`: the machine restarted after the
  session was last started. Reason `host-exited`: its host process ended in the same boot, for example after a crash or
  a closed terminal.
- `resume` starts `claude --resume <id>` in a detached tmux session named `omc-recover-<first 8 letters or digits of the
  id>`, in the saved directory. It needs `tmux` and `claude` on PATH. The tmux session gets `OMC_RECOVER=1`, so the resumed session records its host again. The plugin root is passed with `--plugin-dir` when
  it is outside the plugin folder of the saved config directory. The saved config directory is set for the resumed session as `CLAUDE_CONFIG_DIR`; with none saved, that variable is removed from its environment. It is taken from `CLAUDE_CONFIG_DIR`, then `OMC_CLAUDE_CONFIG_DIR`, then the part of the transcript path before its last `/projects/`. A directory derived this way (from `OMC_CLAUDE_CONFIG_DIR` or the transcript) that is `~/.claude` is not saved, so the resume uses the default. The
  bypass-permissions mode is not restored unless `--allow-bypass` is given. Without a recorded bypassPermissions mode, `--allow-bypass` changes nothing. When no permission mode was recorded, the
  session resumes in the default mode and the output says so.
- `auto` resumes the sessions with reason `boot-changed`, at most 10 per run; the rest are reported as
  `skipped, over --max 10`. The limit is fixed for `auto`. Sessions with reason `host-exited` are left to `resume`. It
  needs `OMC_RECOVER=1`. Install it as a user service that runs at login:

```
[Unit]
Description=Resume sessions interrupted by a restart

[Service]
Type=oneshot
RemainAfterExit=yes
KillMode=process
Environment=OMC_RECOVER=1
ExecStart=/usr/bin/env omc recover auto

[Install]
WantedBy=default.target
```

`RemainAfterExit=yes` keeps the unit active after `auto` exits. `KillMode=process` makes stopping the unit signal only its
main process, which has already exited. Without these two lines systemd stops the unit right after `auto` and kills every
process in its cgroup, including the tmux server that `resume` started. `omc`, `tmux` and `claude` must be on the PATH of
the user manager. A user unit may not inherit the shell PATH, so use absolute paths or set `Environment=PATH=...`.

`OMC_RECOVER_BOOT_TIME` (seconds since the epoch) replaces the current boot time. It exists for tests.

## Kinds

| Kind | Meaning |
| --- | --- |
| `interrupted_turn` | The session was running and stopped mid-turn. |
| `interrupted_prompt` | The last transcript row is a user prompt with no answer. |
| `degraded_history` | The transcript is missing or unreadable. It is never resumed. |

`omc recover list` also prints `unknown  host-unreadable` for a session whose recorded host could not be read this time: the
process table read failed, the start time did not read, or (on Windows) SessionStart could not read the host when it wrote the
record. On Windows SessionStart writes the record with the host unread and returns at once; a detached, hidden process that the hook starts
reads the process table once and writes the host into the record of that start. Until it does, the session is unknown. A read that
fails (no PowerShell, a policy block, the time limit), or finds a link of the process chain missing (the runner's parent is gone or its pid
now belongs to another process), leaves the record unreadable, never a host of another process. Such a session is not listed as
interrupted, and `resume` and `auto` never resume it, with one exception: after a restart (the boot time changed by more than 120 s)
it is listed with reason `boot-changed` and `auto` resumes it, because the restart ended its host. A clock step of more than 120 s
reads as a restart too, and then a live session with an unreadable host is resumed as a duplicate. The scan does not compare the
transcript time against the boot time, so this limit stands. The JSON output lists only the interrupted sessions.

## Exit codes

- `0`: done.
- `1`: `tmux` or `claude` is not on PATH, or `auto` runs without `OMC_RECOVER=1`.
- `2`: the session is not an interrupted session (this includes a session whose host still runs), is `degraded_history`,
  or its saved directory no longer exists.
- `3`: the session was resumed three times within five minutes. An `operator_required` row is written to
  `<global state root>/recover/resumes.jsonl`; a person decides what to do next.

## Limits

- The host process is found by its command line, so a claude binary installed in another layout is not found, and its
  sessions are never listed. On Windows the detached host reader reads the process table once with `Get-CimInstance Win32_Process`
  (PowerShell), from the runner's parent (the claude process, passed down by run.cjs) or the hook's ancestors. It matches `claude.exe`, and `node.exe` or `bun.exe` running claude-code's `cli.js`.
  A Windows parent is accepted only when its start time reads and is not later than the child's, since a pid can be reused.
  Resume on Windows goes through tmux; whether psmux serves the same command is not verified on a live host.
- The permission mode is recorded only when the SessionStart input carries it. Whether the host sends it there is not
  verified on a live host.
- Background sessions (agent view) are treated like terminal sessions. `claude respawn <id>` for them is not verified.
- The herdr multiplexer is not used; resume always goes through tmux.
- How the host answers an unclosed `tool_use` on resume is not verified on a live host.
- A session resumed by hand without the OMC hooks (for example with `DISABLE_OMC=1`, or with the plugin not loaded) is listed while it runs, as described above. Not verified on a live host.
- A container restart (devcontainer, WSL2) keeps the machine id and gets a new pid namespace. That namespace is not compared after a boot-time change, so the host start time decides. The identifiers after a restart are not verified on a live container.
- Where `/etc/machine-id` cannot be read, the host name is the machine id; a host name change makes the records foreign, so they are not listed. Records written before this change have no machine id or host name and are not listed until the session starts again.

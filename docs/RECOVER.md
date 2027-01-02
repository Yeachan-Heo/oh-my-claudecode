# Session recovery

After a restart, a crash, or a shutdown, the Claude Code sessions that were running are interrupted. With `OMC_RECOVER=1`
OMC records where each session ran and which claude process ran it. `omc recover` lists the interrupted sessions and
resumes them.

The switch is off by default. With it off, no recovery file is written and no pending question is kept.

`omc service install recover` turns the switch on in settings.json (`OMC_RECOVER=1`) and installs a user service that runs `omc recover auto` at each login. See [Services](REFERENCE.md#services-omc-service). The recover service reads `OMC_RECOVER` from settings.json each time it starts; the unit does not hold it. `omc features disable recover` turns the switch off in settings.json, and the next start of the service then resumes nothing and exits with code 0. Sessions that are already open are covered after you restart them. A SessionStart with it off clears the host fields of an existing record, so that session is not listed; it writes no new file.

## What gets recorded

- `<omc state root>/state/sessions/<session id>/recover.json` at SessionStart: working directory, transcript path, boot
  time, permission mode (when the host sends it), model, plugin root, config directory, and the claude host process (its
  pid and start time), the machine id, the host name and the pid namespace (Linux, when readable).
- `<global state root>/recover/projects.jsonl`: one row per project state root (no duplicates).
- Nothing for a team worker: when `OMC_TEAM_WORKER` or `OMX_TEAM_WORKER` is set, SessionStart writes no record, and an existing record of the same session id keeps its files but loses its host fields, so a live worker is not listed. The team's leader is the session that is resumed.
- `<omc state root>/state/sessions/<session id>/pending-ask.json` while an `AskUserQuestion` waits for an answer. It is
  removed by the answer (PostToolUse with the same tool use id), by an interrupt (Interrupt hook), or shown once on resume.

The global state root is `OMC_STATE_DIR` when set, otherwise `~/.omc`.

## What counts as interrupted

A session is listed only when both hold:

1. It has an open mode or an open turn. An open mode: its run ledger has a start edge with no end edge (the ledger records
   the watched modes only: `ralph`, `autopilot`, `team` and `ultragoal`, when they are started through the OMC state tools),
   and its mode state for that run is still `active: true` (a mode switched off by a direct write leaves no end edge, so
   this is read from the state file). An open turn: its turn was started by the UserPromptSubmit hook and no Stop hook
   ended it (`turn.json`). A session with neither is not listed.
2. Its recover record names the claude host process, and that process is gone, or its pid now belongs to another program
   (a start time more than five seconds off). A claude host still at the recorded pid always counts as alive. A record without a machine id or host name, a record from another machine (another machine id or host name), or one from another pid namespace is not proof either: the session is not listed. After a restart (same machine id, other boot time) the pid namespace is not compared, and the host start time decides.

A session without proof for the second point is not listed. A running session is not listed, however it was started, but see the exception below
(`claude`, `claude -r`, `claude --continue` or `claude --resume`). The host process is the first ancestor of the
SessionStart hook whose command is one of the host forms listed below. When none is found, the record is still written, without a host pid,
and the session is never listed. The one exception is a session resumed by hand without the OMC hooks (for example with `DISABLE_OMC=1`, or with the plugin not loaded): its hooks do not run, so its record keeps the host pid of an earlier start, and it is listed while it runs. The check reads the process table with `ps` (Linux and macOS), run with
the C locale and the UTC zone, so the start time reads the same whatever the hook or the CLI was started with. A process owned by another user, which cannot be signalled (EPERM), is read through `ps` the same way.

The host process is recognized by its command line: `claude`; `node` or `bun` running `claude-code/cli.js`; the app binary
`~/.claude/remote/ccd-cli/<version>`; and the native install `~/.local/share/claude/versions/<version>`. The remote server
(`~/.claude/remote/srv/<hash>/server`), MCP servers and shells never match.

## Commands

```
omc recover list [--json] [--teams]
omc recover resume <session-id...> [--max 10] [--prompt <text>] [--allow-bypass] [--dry-run]
omc recover auto
omc recover dismiss <session-id...>
omc recover dismiss --all
```

- `list` shows each interrupted session with its kind and reason. Reason `boot-changed`: the machine restarted after the
  session was last started. Reason `host-exited`: its host process ended in the same boot, for example after a crash or
  a closed terminal. A session whose resume failed is shown at the end of its row as `failed: <reason>`. A dismissed session is not shown.
  Each interrupted team is shown as `team <name>  interrupted  <workers> workers  <cwd>` (see Teams). `list --json` prints the sessions only; `list --json --teams` prints the teams as a JSON array.
- With `OMC_RECOVER=1`, the SessionStart advisory about a stale run (see `docs/HOOKS.md`, Stale Run Reporter) adds the line `resume it with: omc recover resume <session-id>` under the run of each session that `list` shows as interrupted (not `unknown`), except a dismissed session and a `degraded_history` session (`resume` refuses that one). When the recovery state cannot be read, no such line is added; the rest of the advisory is unchanged. A check that does not answer within 600 ms adds no line; on Windows only a session whose saved pid no longer exists, or one whose host could not be read before a restart, gets one.
- `resume` starts `claude --resume <id>` in a detached tmux session named `omc-recover-<first 8 letters or digits of the
  id>`, in the saved directory. It needs `tmux` and `claude` on PATH. The tmux session gets `OMC_RECOVER=1`, so the resumed session records its host again. The plugin root is passed with `--plugin-dir` when
  it is outside the plugin folder of the saved config directory. The saved config directory is set for the resumed session as `CLAUDE_CONFIG_DIR`; with none saved, that variable is removed from its environment. It is taken from `CLAUDE_CONFIG_DIR`, then `OMC_CLAUDE_CONFIG_DIR`, then the part of the transcript path before its last `/projects/`. A directory derived this way (from `OMC_CLAUDE_CONFIG_DIR` or the transcript) that is `~/.claude` is not saved, so the resume uses the default. The
  bypass-permissions mode is not restored unless `--allow-bypass` is given. Without a recorded bypassPermissions mode, `--allow-bypass` changes nothing. When no permission mode was recorded, the
  session resumes in the default mode and the output says so. Before tmux starts, `resume` reserves the interruption in
  `offers.json` (see below); a reservation held by another live process refuses the resume with exit 2.
- `dismiss <session-id...>` marks interrupted sessions as dismissed; `dismiss --all` marks every interrupted session. Each
  prints `<session-id>: dismissed`. A dismissed session leaves `list` and `auto`, and `resume <session-id>` still resumes it.
  The leader session of an interrupted team counts too: dismissing it dismisses the team. A dismissed team leaves `list` and
  `list --json --teams`, `auto` does not resume its leader, and its files stay on disk, since `dismiss` changes only `offers.json`.
  An id that is not an interrupted session exits 2. A session whose interruption another live process holds for a resume is not
  dismissed: it prints `<session-id>: another process is resuming it; not dismissed`, its reservation stays as it is, and the
  command exits 2 (with `--all` too). A session whose resume already started (see Offers) is not dismissed either: it prints
  `<session-id>: already resumed; not dismissed until its record changes or ten minutes pass`, with the same exit code. The other sessions are dismissed as usual.
- `auto` resumes the sessions with reason `boot-changed`, at most 10 per run; the rest are reported as
  `skipped, over --max 10`. The limit is fixed for `auto`. Sessions with reason `host-exited` are left to `resume`. It
  needs `OMC_RECOVER=1`. It leaves out, with a row on the output, a session whose last activity (the later of the transcript
  mtime and the `turn.json` mtime) is more than 24 h before the boot (`too old`), or more than 30 minutes older than the newest
  last activity of its start (`stopped before the restart`). The sessions of one start are those whose recorded boot time differs
  from its own by no more than 120 s (the tolerance `list` uses for `boot-changed`); a boot time one second off does not split them. The newest activity of each start is saved in
  `<global state root>/recover/age-cutoffs.json` when `auto` runs, so a later `auto` run still applies its cutoff after the newest
  session of that start has resumed and no longer appears in the scan. Only the sessions a restart interrupted (`boot-changed`) are
  saved. Each cutoff records the machine id and host name that wrote it, and applies only on a machine that matches each one it
  records; a cutoff saved before these were stored still applies conservatively until it expires. A session that leads an active team (its `team-state.json`
  is `active: true`, or the config of a team that `omc team` started names it and is not `stopped`) is not judged by these two limits. A team abandoned without `omc team shutdown` never becomes `stopped`, so its leader stays out of both limits until that config is removed or marked stopped by hand. A session that `list` shows as dismissed or failed is not resumed by `auto`; that check is repeated under the reservation lock, so a dismissal that lands after the scan still keeps the session out.
- `auto` resumes nothing when a file it needs exists but cannot be read or parsed: the project index, a run ledger, a mode or turn
  state (also when `active` or `state` has the wrong type), a team config, a session record (also when a field has the wrong type), the saved age cutoffs, or the time of a transcript. It names the file and the field. A session record that changes while the time of its transcript is read stops the run too, since that time may be written by the resume. `list`, `resume`, `dismiss` and `auto` also stop when the machine id cannot be read, and say so. A session it cannot see could be the newest of its start.
  A session from before the restart whose host cannot be checked, or whose pid another live Claude process has now, is not resumed,
  but its activity counts for the 30-minute limit.
  A crash can cut off the last line of the index or a ledger, and a row with an invalid field stops `auto` the same way: it names the line, and `auto` stays off until that line is removed.
- `auto` brings back the interrupted teams first (see Teams), then resumes the sessions. A leader that a team took on (resumed with its team, or of a team that changed after the scan) is not resumed a second time as a session. The leader of an asleep or partly asleep team takes the session path, where the age limits do not apply to an active team's leader. The leader of a team that is too old is left out together with its team: it is not resumed as a session, even when its turn was open at the restart.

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

The unit above is an example of a hand-written unit. `omc service install recover` does not write it: the unit it writes runs the program start, which reads `OMC_RECOVER` from settings.json.

`RemainAfterExit=yes` keeps the unit active after `auto` exits. `KillMode=process` makes stopping the unit signal only its
main process, which has already exited. Without these two lines systemd stops the unit right after `auto` and kills every
process in its cgroup, including the tmux server that `resume` started. `omc`, `tmux` and `claude` must be on the PATH of
the user manager. A user unit may not inherit the shell PATH, so use absolute paths or set `Environment=PATH=...`.

`OMC_RECOVER_BOOT_TIME` (seconds since the epoch) replaces the current boot time. It exists for tests.

## Teams

A restart can also leave a team behind. The cleanup at the end of its session would shut the team down, so with `OMC_RECOVER=1` and
`OMC_KEEP_TEAMS_AFTER_RESTART` unset the team is kept for `auto`. The cleanup keeps a team only when it runs during a shutdown (Linux
with systemd) or after the restart. `OMC_KEEP_TEAMS_AFTER_RESTART=0` shuts such teams down as before, and `=1` keeps them without `OMC_RECOVER`.

A team is listed when it is active and its `host_boot` names this machine in an earlier boot. Its last activity is the newest
modification time of its config, its leader's transcript, and each helper's transcript, status and heartbeat. A team whose last
activity is more than 24 h before the boot is `too old; not resumed`. Its leader is not resumed as a session either.

`auto` handles the teams one at a time, before the sessions. An error in one team does not stop the next:

- `asleep`: no helper is started and the team is not woken. The output says `team <name>: asleep; wake it with omc team wake <name>`. The leader, if the restart interrupted it, is resumed as a session (see the session path above), with no wake report.
- `partial`: the helpers are parked as asleep, since the restart ended their processes, and the team stays asleep. The same row is printed. The leader takes the session path, as for an asleep team.
- Any other phase (`waking`, `stopping`, or none): the leader is resumed first, in a detached tmux session named as for a session.
  A wake report is begun before the leader starts, so the leader never reads the report of an earlier wake. The leader gets a
  prompt that tells it to run `omc team wake <name> --report --wait 100` until every helper is back. The leader takes the same
  limits and reservation as a session resume. Its pane is then read for up to 60 s: a focused "Resume" offer gets one Enter,
  any other focused option gets no key. The team is woken with the leader's pane as `ready`, or as `waiting` (or `unknown`), in
  which case the output names the attach command: `tmux attach -t <session>`, with `-S <socket>` after `tmux` when the pane is on a socket
  other than the default one. If that socket cannot be read, the default socket is used, and the leader still counts as resumed.
- A team that changed after the scan (its lifecycle state, instance id, host boot, sleep state or leader differs when it is read again
  just before it is acted on) is not resumed. The output says `team <name>: changed since the scan; not resumed`, and its leader is not
  resumed as a session in that run either.
- A leader that is already running since this restart (no restart candidate, but its recover record was written in this boot) is not
  resumed. The output says `<session id>: already running since this restart; run omc team wake <name> in it`, and the exit code is 2.
- A leader that cannot be resumed (no restart record on this machine, a dismissed or failed offer, the resume limit, a tmux
  failure, or a pane that is gone) leaves the team as it is. A wake report that was begun ends with the error `leader_not_resumed`.
  The output says `team <name>: leader session not resumed; open claude in the project and run omc team takeover <name>`, and the
  exit code is 2.
- When the leader would be resumed (the team is not too old, and its phase is neither `asleep` nor `partial`), a Claude session that is not the team's leader (`CLAUDE_CODE_SESSION_ID` names another session) resumes nothing of that team.
  The output says `team <name>: this Claude session is not its leader; run omc recover auto from a plain terminal. Nothing resumed.`,
  and the exit code is 2.
- A wake that refuses ends its wake report with the refusal, so the leader does not wait for it. Its exit code (2 refused, 4 some
  workers not back) is the exit code of `auto`.

A team config that cannot be read is named, and the sessions are then not resumed, since the team's leader cannot be told apart.

## Offers

`<global state root>/recover/offers.json` holds what the operator dismissed and what `resume` reserved or failed. It is changed
under a file lock. Each entry is one session: `session_id`, `interruption`, `state` (`dismissed`, `reserved` or `failed`), `at`,
`owner_pid`, `owner_start`, `reason`, and `launching` (`true` from right before tmux starts until the resume is recorded). The `interruption` is the sha256 of the session record's host pid, host start, boot time and
`hostUnreadable` (`true` or `false`; a record without the field counts as `false`), so a later interruption, which writes a new
record, is a new offer and is listed again. A record whose unreadable host was cleared after the scan has a new `interruption`, so
`resume` does not start it a second time.

- A reservation is taken before tmux starts. While the process that took it is alive and the reservation is under ten minutes
  old, the same interruption cannot be resumed by another process. A reservation whose owner died before tmux started is
  free at once. A started resume keeps its reservation until the record changes or ten minutes pass, and so does one whose
  owner died while tmux started the session (`launching`), since the session can be running.
- `dismiss` does not overwrite a reservation that holds: the entry stays `reserved`, and the session is reported as held. A
  reservation whose owner was gone before tmux started, or that is older than ten minutes, does not hold, so `dismiss` takes it like any other.
  A resume that already started has no owner in the entry: it is reported as `already resumed` (for `resume` and `dismiss`), not as
  held by another process, and it holds the same way until the record changes or ten minutes pass.
- A failed tmux start is recorded as `failed` with its reason. `auto` does not try such an interruption again. If that entry cannot be
  written either, it stays `launching` and holds for ten minutes, since the session may be running; `resume` and `dismiss` refuse it meanwhile.
- The interruption is the one the scan judged: when the session record changes after the scan (a new host, or a cleared
  one), `resume` reserves nothing, starts nothing and exits 2, and `dismiss` dismisses only the interruption the scan showed,
  so the changed one is still listed.
- Entries older than 30 days are dropped when the file is written.
- A file that does not match this format, including an `at` that is not a readable date, is unreadable: `dismiss`, `resume` and
  `auto` refuse it and leave it as it is. A field this version does not know is kept on the next write.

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
transcript time against the boot time, so this limit stands. A record written while the machine id could not be read is listed the same way (`unknown  host-unreadable`) while its host name is the same. It is never resumed, not even after a restart; after a restart its activity counts toward the age limit of its start. The JSON output lists only the interrupted sessions.

## Exit codes

- `0`: done.
- `1`: `tmux` or `claude` is not on PATH, `auto` runs without `OMC_RECOVER=1`, `offers.json` is unreadable (`resume`, `auto`
  and `dismiss` refuse; `list` still works and shows every interrupted session), or the machine id cannot be read (`list`, `resume`,
  `dismiss` and `auto` refuse, since every record would then read as another machine's). `auto` also exits 1 when its scan is not
  complete. A failed tmux start is also `1`.
- `4`: a team woken by `auto` has workers that are not back yet (see `omc team wake --report`).
- `2`: the session is not an interrupted session (this includes a session whose host still runs), is `degraded_history`, a team whose leader was not resumed,
  its saved directory no longer exists, another live process holds its reservation, its resume already started, or its session
  record changed after the scan (nothing is reserved or started). `dismiss` exits 2 for an id that is not an interrupted session,
  and also when it leaves a session held by another live process or already resumed (`--all` included).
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
- Where there is no `/etc/machine-id` or `/var/lib/dbus/machine-id`, the host name is the machine id. If a file exists but cannot be read, the next file is tried, and the read error counts only when neither gives an id. Then `list`, `resume`, `dismiss` and `auto` stop with a message, and SessionStart records no machine id, only `machineIdUnreadable: true` and the host name. Such a record is listed as unknown (see above) while the host name stays the same, and it is never resumed, not even after a restart. Records written before this change have no machine id or host name and are not listed until the session starts again.

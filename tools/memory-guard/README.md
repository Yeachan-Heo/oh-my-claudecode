# Memory guard

An opt-in guard for hosts where sessions run heavy work and the kernel's memory runs out. When the available memory falls
below the thresholds, the guard ends the **grown session work tree** (a session's test or build process and its children)
instead of letting the session main process die first: the userspace daemon earlyoom picks the process with the highest
oom_score and its `--avoid` list shields processes by name, so a grown work process of a session is shielded like a
service process, while the session main (a few hundred MiB) dies first and takes the session's work with it. Without a
candidate the guard does nothing: the earlyoom policy stays in force.

It is not part of the plugin. Nothing in `hooks/hooks.json` or in the hook set of the plugin changes, no service is
installed, and `tools/` is not shipped in the npm package (`tools/` is not in the `files` list of `package.json`).
You start the guard yourself, when you want it, with `--dry-run` first.

It runs on Linux with cgroup v2 only. On another platform, or on a host without the unified hierarchy (no `0::` line in
`/proc/self/cgroup`), it prints one readable message and exits with status 2: nothing is watched and nothing is signaled.
## How it works

One Python 3 script, standard library only (`memory-guard.py`). Every `--interval-s` (0.5 s) it reads `/proc/meminfo`
and, below the sampling zone (35 %), scans `/proc` once per tick and rebuilds the session work trees:

| Step | Behaviour |
|---|---|
| membership | a process is a session member when its cgroup starts with a `session_cgroups` entry (default `/claude.slice/`, any oom_score_adj), or its oom_score_adj is at least `session_adj_min` (100) and its cgroup matches a `session_cgroups_require_adj` entry (default `/user.slice/...`, `/system.slice/run-*.scope`, settable from the configuration file) and a session main (`session_main_names`: claude, codex, opencode, gemini, version numbers) sits among its ancestors; tmux, ssh or systemd ancestors do not make a session main, and a user-manager service with the same adj is not a session member (setting `session_main_ancestor_required: false` drops the ancestor requirement: any process with the adj counts as a session member, a user-manager service included); its name must not match `protected_names` and its executable must not be the session main under another name (basename `claude` or a path holding one of the `protected_exe_markers`) |
| the session main itself | a session main is never a session member and never receives a signal: it is recognized by its name (`session_main_names`), by its executable file (the basename in `protected_exe_basenames` or a path fragment from `protected_exe_markers`: the native install, the runtime under another name, and the package paths of the agent tools), or by the script argument an interpreter runs it from: when the tool is installed through `npm` or `bun` or started by an SDK, the session main is a `node`/`bun` process whose first existing-file argument names the main (options of the interpreter that take a separate value (`--require`, `-r`, `--import`, `--env-file`, `--redirect-warnings`, `--loader`, `--preload` and every other option `node --help` lists with a required value) are skipped with their value, so the argument is the launcher, not the file the option loads) or whose script path holds a marker from `protected_exe_markers` (the package paths of claude-code, codex, opencode, gemini-cli and the agent SDK); a marker or a session main name in any other argument written as a path or `file:` URL protects it too, whether the file still exists or not (an upgrade can unlink the launcher of a running main; a bare relative name counts when its resolved path holds a marker), with `=` allowed in a path, so an interpreter option missing from the list cannot expose a main. The main counts as the session-main ancestor for its work, so the work stays a separate candidate: a recognition by name or executable counts everywhere; a script-argument recognition counts under the interpreter that actually runs the file, so a process that merely looks like the session main (an editor on a file named `claude`, on a version number, on a package path) passes no membership to its children; the recognition lists are configuration |
| trees | the root of a tree is a member whose parent is not a member; a tree is the root and its member descendants, each process in one tree only; tree memory is the sum over processes, and process memory is RssAnon + VmSwap (file pages are dropped without a signal; a zombie leader with live threads is read from a thread status); every candidate tree (a tree from `min_candidate_mib` by this plain sum) is measured again as the proportional anonymous memory of its members, `Pss_Anon + SwapPss` from `/proc/PID/smaps_rollup`, read for candidate trees only: a fork shares the parent's pages copy-on-write and the child's `RssAnon` counts the shared ones again, so the plain sum reads one allocation once per fork (a sampled 1 GiB parent with two idle children reads as a 3 GiB tree); the proportional sum is what the kernel holds, and it is never above the plain one, so the gate misses no candidate; a member whose rollup cannot be read keeps its plain memory |
| growth | in the sampling zone the tree memory is sampled every tick (trees from `min_history_mib`, 128 MiB; a candidate tree is sampled at its proportional memory); a young root (younger than the growth window, 10 s) counts its whole memory as growth; an older root is judged from the samples: growth = current memory minus the smallest sample in the window |
| decision | below the growth threshold (20 %) the candidate (a tree from `min_candidate_mib`, 2048 MiB) that grew by at least `growth_mib` (1 GiB) in the window dies, the largest growth wins; below the hard threshold (12 %) with free swap below `swap_free_max_percent` (50 %) the largest candidate dies no matter what its growth. A candidate without growth does not die at 20 %, however large it is |
| kill | SIGKILL per process via pidfd after a start-time identity check, from the largest; shells with own memory below `min_shell_mib` (256 MiB) get no signal only when they are the root and interactive (no `-c` command and no script on their command line, and a terminal on their standard input: `... | bash` and `bash -s < job.sh` read a script from it, while the words after `bash -s` are positional parameters; also after `bash +s`; a process is a shell by its executable first and its comm second, and its options are read by the shell the executable is, whatever argv[0] or the comm says); such a spared root is watched during the kill like an ancestor, so a child it starts once its child dies, or a change of it during the wait (an exec), leaves the kill unconfirmed; a wrapper shell, at the root or below it, is killed with its child, since it would go on with its script (`bash -c 'job; exec job'`); a small shell that is a leaf is signaled |
| after a kill | up to `--kill-wait-s` (5 s) waiting for the victims to disappear: `KILLED-CONFIRMED` with the time in ms, or `KILLED-NOT-CONFIRMED`; an unconfirmed victim is not signaled again for `unconfirmed_backoff_s` (20 s) and does not block the other candidates; a 2 s pause, at least 5 s between kills, at most `--max-kills` (3) kills per `--kill-window-s` (60 s), then a `KILL-LIMIT` line and 60 s of no killing |
| log lines | a kill line holds no command line (it can hold secrets): pid, ppid, name, working directory, cgroup, memory, growth, the threshold that fired, the process count, and at most the name of an argument that is an existing file (a script or another file, such as a key file); the fields name, cwd, cgroup and script are quoted and escaped (a path byte that is no UTF-8 too), so a process cannot forge fields in its own line |

## Enabling it

Nothing is installed and nothing runs until you start it. A first look costs nothing and signals nobody:

```
sudo python3 tools/memory-guard/memory-guard.py --dry-run --once
```

With the machine-specific values (session cgroups, protected names, thresholds, the minimum candidate size) of your host
in a JSON file, so the defaults of another machine never decide who dies:

```
sudo python3 tools/memory-guard/memory-guard.py --config /etc/memory-guard.json
```

For a host that starts the guard at boot, a systemd unit of this shape (a plain service, no timers, no socket):

```ini
[Unit]
Description=Memory guard: ends the grown session work tree before earlyoom
After=local-fs.target
# the start limit belongs to [Unit] (systemd ignores it in [Service]); see the comment of [Service] for the numbers
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
ExecStart=/usr/bin/python3 /usr/local/lib/memory-guard.py --config /etc/memory-guard.json
Restart=always
RestartSec=2
Nice=-10
OOMScoreAdjust=-900
# the loop gives up with exit code 3 after 20 consecutive step errors; at the 0.5 s interval one run of 20
# consecutive errors lasted 9.5 s (measured), so with RestartSec=2 a restart cycle takes about 11.5 s and the
# five StartLimitBurst starts land inside the 60 s StartLimitIntervalSec window: a lasting failure ends the unit
# as failed. This holds while a step fails fast (the measured run failed on the first read); a slowly failing
# step (say 1 s per read) stretches the cycle beyond the window and the unit keeps restarting instead

[Install]
WantedBy=multi-user.target
```

`OOMScoreAdjust=-900` keeps the guard itself off the kernel's victim list; the error budget (`exit code 3` after 20
consecutive errors) makes a lasting failure visible to the service manager: with defaults one run of 20 consecutive
errors lasts 9.5 s (measured at the 0.5 s interval), so with `RestartSec=2` a restart cycle takes about 11.5 s, five
cycles take about 58 s and fit inside the 60 s `StartLimitIntervalSec` window, which ends the unit as `failed`. This
accounting holds while a step fails fast; a step that fails slowly (say 1 s per read) stretches the cycle beyond the
window and the unit keeps restarting: the failure shows as an endless restart loop instead.

## Configuration

Machine-dependent values live in the `--config` JSON document; the command line overrides it; the defaults are neutral.
A key of the wrong kind ends the start with status 2; an unknown key is a `WARNING` and its default stays in force.

| Key | Default | Meaning |
|---|---|---|
| `session_cgroups` | `["/claude.slice/"]` | cgroup prefixes of session members, any oom_score_adj |
| `session_cgroups_require_adj` | `/user.slice/...`, `/system.slice/run-*.scope` | cgroup prefix/suffix entries that need oom_score_adj at least `session_adj_min` (a plain string entry is a prefix with no suffix) |
| `session_adj_min` | 100 | the oom_score_adj a require-adj cgroup needs |
| `session_main_names` | `claude, codex, opencode, gemini, version numbers (2.1.332)` | names (comm) of session main processes; a require-adj cgroup member needs one of them among its ancestors |
| `session_main_ancestor_required` | `true` | a require-adj cgroup member needs a session main among its ancestors; `false` drops the ancestor requirement: every process with adj at least `session_adj_min` in those cgroups counts as a session member (a user-manager service with adj 100 becomes a candidate again, with risk to user services on desktop hosts) |
| `protected_names` | `claude, codex, opencode, gemini, version numbers (2.1.332), systemd, (sd-pam), dbus, rclone, aria2c, docker, containerd, ssh, tmux, earlyoom, memory-guard, init, login, sudo, cron` | process names (comm) the guard never signals |
| `protected_exe_basenames` / `protected_exe_markers` | `claude` / `/claude/versions/`, `/@anthropic-ai/claude-code/`, `/@anthropic-ai/claude-agent-sdk/`, `/@openai/codex/`, `/opencode-ai/`, `/@google/gemini-cli/` | the session main under another name: the basename of the executable (after dropping a ` (deleted)` suffix) or a path fragment |
| `shells` | `bash, sh, dash, zsh, fish` | small shells (below `min_shell_mib`) get no signal |
| `min_shell_mib` | 256 | a shell below this own memory gets no signal |
| `min_candidate_mib` | 2048 | the smallest candidate tree |
| `min_history_mib` | 128 | trees below this are not sampled |
| `min_history_s` | 2.0 | a history shorter than this judges no growth |
| `min_status_read_mib` / `min_status_read_vsize_mib` | 8 / 256 | the status body (RssAnon + VmSwap) is read for processes of at least this RSS (MiB) or this virtual size, or whose non-resident virtual size (which holds any swap) is at least `min_status_read_mib`; a smaller process counts its resident pages less the shared ones (`statm`), so file-backed pages do not add up to a candidate |
| `growth_threshold_percent` | 20 | growth threshold (earlyoom measure, see below) |
| `hard_threshold_percent` | 12 | hard threshold (with free swap below `swap_free_max_percent`) |
| `zone_percent` | 35 | sampling zone: above it, only `/proc/meminfo` is read each tick; at least both thresholds, or the configuration is refused |
| `growth_mib` | 1024 | the growth that makes a candidate die at the growth threshold |
| `growth_window_s` | 10 | the growth window and the age of a young root |
| `swap_free_max_percent` | 50 | the hard threshold acts only with free swap below this |
| `interval_s`, `pause_after_kill_s`, `min_kill_interval_s`, `max_kills`, `kill_window_s`, `kill_wait_s`, `quiet_s`, `unconfirmed_backoff_s`, `max_consecutive_errors` | 0.5, 2, 5, 3, 60, 5, 30, 20, 20 | runtime knobs; settable from the config file or the command line (`--interval-s`, `--pause-after-kill-s`, ...); a duration (`..._s`) longer than a wait can take (`threading.TIMEOUT_MAX`) is refused |
| `cache_ttl_s` | 30 | how long adj, cgroup, exe and the script argument of a process are cached; a process that execs a program of another name is read again at once |
| `max_consecutive_errors` | 20 | after this many step errors in a row the loop gives up with exit code 3 |

Every numeric key has a command-line twin (`--growth-threshold-percent`, `--min-candidate-mib`, ...), run
`memory-guard.py --help` for the list. The measure of the thresholds is the earlyoom 1.8.2 measure
(`MemAvailable / (MemAvailable + AnonPages)`), the measure earlyoom itself decides with, so the guard and earlyoom agree
on the same memory picture of the host.

## What it does not do

- It does not touch earlyoom: the guard runs before earlyoom's limits (8 % memory, 5 % free swap) and never changes its
  configuration. Without a candidate the guard does nothing, so earlyoom stays the second line of defence.
- Services (`/system.slice/*.service`), containers (`docker-*.scope`) and processes with oom_score_adj 0 outside the
  session cgroups are never candidates. Protected names and the session main under another name are never candidates.
- The ancestor rule covers work that hangs under a session main. A process that left the session tree and was
  re-parented to the user manager (a daemonized helper, a `systemd-run --user` run) has no session main among its
  ancestors, so the guard no longer sees it as a member and never ends it: if such a process grows, the earlyoom policy
  decides. A session main that runs under a different comm is recognized by the basename of its executable file
  (`protected_exe_basenames`) or by a path fragment of the executable path (`protected_exe_markers`), so it still
  counts as the session-main ancestor.
- The interpreter-run main recognition reads the first positional argument, the entry, whether its file still exists or
  not (never logged, it can hold secrets). A relative argument (a relative `file:` URL too) also counts as resolved against the directory the process
  was started in (`PWD` of its environment, no other variable is read) and against a directory given with `--cwd` (Bun
  resolves its entry there), so a main that changed its directory keeps its
  protection and its children keep it as their session-main ancestor. A path attached to an option
  (`node --require=/opt/.../@anthropic-ai/claude-agent-sdk/register.js -e ...`, Bun's `-r/opt/.../register.js`) is read as an argument too, so a
  launcher marker in a preload protects a main run from a string. What it does not cover: a main whose arguments no longer name the launcher (a wrapper that rewrites argv
  before running the real entry point), a main run from a string or a pipe (`node -e`, heredoc scripts), a launcher
  shim with an unexpected basename, a main whose working directory cannot be read and whose launcher is a relative
  path (the guard skips relative arguments instead of resolving them against its own directory), and install layouts
  outside the default marker list; on such hosts extend `protected_exe_basenames` and `protected_exe_markers` in the
  configuration file. In doubt the guard protects: a process that merely looks like the session main is shielded, not
  signaled. A marker in any other file argument shields the process itself, but only the entry script makes an interpreter the
  session-main ancestor of its children.
- No signal without the identity check: every kill re-reads the start time of the process from `/proc/PID/stat` and
  signals through pidfd, so a reused PID cannot receive the signal meant for its predecessor; with the pidfd open it
  also re-reads the role (name, parent, executable, `oom_score_adj`, cgroup, command line), so a process that exec'd,
  moved or lost its parent since the scan gets no signal. Every victim of a tree is pinned and checked before the first
  signal (a parent's death cannot reparent a child out of its own check) and again right before its own signal (a victim
  that exec'd meanwhile, or whose parent exited by itself rather than by a signal of the batch, gets none). The ancestors the tree was chosen under, with their entry script, are read again
  before every signal: a change in any of them (an exec of the session main, a chdir that moves its relative entry, an
  exit) ends the signalling there (`NO-KILL-ROLE-CHANGED` before the first signal, `role_changed=1` on an unconfirmed
  kill after it). Once the victims are pinned they are stopped (SIGSTOP), so none can fork, exec or change its
  directory until its SIGKILL; then the processes are collected again, the growth history recorded at that time, the
  memory read and the decision made once more, so a pressure that recovered, a tree that shrank or changed its victims (a
  fork, a relative entry that resolves elsewhere or a changed role) or a growth whose low sample left the window during a long pinning
  sends no kill (`RECHECK-NO-KILL`), nor does a victim that does not stop within a second or runs again (a supervisor's
  SIGCONT) before the signals, also one that stopped again since (it is told by its context switches, which a stopped
  process makes none of); a stop request during the pinning sends none either (`STOP-NO-KILL`), and one that arrives
  during that look ends it at the next stage, a blocking filesystem probe of the collection or of the rollup pass over
  the pinned tree included, so the held victims are continued instead of staying frozen while the look runs on until the
  stop timeout of the service manager
  kills the guard itself (`STOP-NO-KILL`). A victim still running that could not be pinned or stopped (one whose role changed during the pinning, even if
  back since) withdraws the kill too, and one whose role changed right before its own SIGKILL gets none and leaves the kill
  unconfirmed (`role_changed=1`). A victim found to have
  run again right before its own SIGKILL gets none and ends the signalling, and a process started since the first
  SIGSTOP in a victim's cgroup, as a child of a victim or of where its orphans go (an ancestor, pid 1), leaves the kill
  unconfirmed (`resumed=1`); one that stood in /proc while the victims were held stopped was forked in front of the
  stop, not since (its start tick rounds into the window), and does not unconfirm. A kill that spared the root shell is
  never confirmed (`spared_root=1`): its
  trap may start a replacement at any time after its child died. Nor is a kill under ancestors that end at a process
  the scan could not read rather than at pid 1 (`ancestry_gap=1`): the orphans of a victim may go to that process (a
  subreaper), where the look for a child started since does not reach. Nor is a kill confirmed when one of its looks hid
  a process behind a read error that is no disappearance (`EACCES`, `EIO`; `incomplete_scan=N`): the hidden one may be a
  live member of the tree, so no batch can claim every victim is gone (a process that disappears while it is read is no
  omission); the same holds for an unreadable entry during the look for processes started during the kill, which reads
  as one that may have started (`resumed=1`). Victims the kill does not reach are continued (SIGCONT), except one that
  was stopped before and has not run since the read in front of our SIGSTOP: a supervisor that continued it in that
  window has released it, our SIGSTOP stops it again, and its context switches tell that it ran, so it is continued
  like the rest (a stop no one can attribute is not preserved). The kill line records that last look, its description included. The kill throttles count from the first SIGKILL,
  and the confirmation wait starts after the last one, not from the start of these checks. A stop request that ends the confirmation wait leaves the kill unconfirmed at once,
  without that look, and a stop request poll that fails is read as a stop request. A stop request ends the
  signalling of a victim list where it stands.
- A session below the minimum candidate size is invisible to the guard (many average jobs at once), as is growth outside
  processes (page cache, tmpfs) and an allocator faster than the headroom to the growth threshold reaches the kernel's
  limits first.
- A stop signal (SIGTERM, SIGINT) during `--once` ends the evaluation like one in the loop: the victims stopped so far are
  continued, none is left stopped.
- No installation: no service file is shipped, nothing is written outside the log; enabling is starting the process.
- It is a different problem than the in-process host load gate of `src/lib/host-load-gate.ts` (which delays new
  expensive operations of one session while the host is busy; it never ends a process): the memory guard acts on the
  processes that already run, so the two do not duplicate each other.
- The scan reads the command-line arguments of a process once per process (a file existence check for every argument
  that is neither an option nor a URL other than a `file:` URL); a process with many file-named arguments whose working directory sits on an
  unavailable filesystem can slow a scan step, and a very slow step only delays the tick without an error line.

## Modes and exit codes

| Mode | Behaviour |
|---|---|
| default | the loop: evaluate every `--interval-s`; SIGTERM and SIGINT stop it with exit 0 (a clean stop); a stop that arrives during a step sends no signal from that step (`STOP-NO-KILL`), and one during a pause or during the wait for a kill confirmation ends that wait at once |
| `--dry-run` | print what the guard would do (one `DRY-RUN-WOULD-KILL` line per tree per `--quiet-s`, after the same fresh second look the live mode makes before a signal), no signals |
| `--once` | one evaluation and exit; prints `result=<state>`; exit 1 on a read error |
| `--once --dry-run` | additionally lists up to 4 `DRY-RUN-OTHER-CANDIDATE` trees next to the would-kill line |

Exit codes: `0` ran (or evaluated and did nothing by design), `1` the `--once` evaluation hit a read error, `2` the
machine or the configuration cannot run the guard (not Linux, no cgroup v2, a config value of the wrong kind, a
configuration file that is not valid UTF-8), `3` the loop gave up after `--max-consecutive-errors` errors in a row.

## Fail-open behaviour

| Situation | Result |
|---|---|
| available memory back above the sampling zone | only `/proc/meminfo` is read each tick (measured cost: below 0.05 % of one core), no scan, history cleared |
| in the sampling zone, above the growth and hard thresholds | the scan runs and the history is sampled, nothing else |
| no candidate | one `no candidate` line per `--quiet-s`, nothing is signaled (the earlyoom policy stays in force) |
| a victim that disappeared between the decision and the signal | `NO-KILL-PROCESS-GONE`, it counts toward no kill budget |
| a signal that could not be sent for another reason (no file descriptor left for a pidfd) | the kill is not confirmed and the line carries `errors=N`; with no signal sent at all, `NO-KILL-SIGNAL-FAILED` |
| memory that recovered while the tree was scanned and described | memory is read again right before the signal (after the processes are collected again, with the identity cache bypassed so adj, cgroup, executable and script are read anew, and the reading is the last thing taken), and the decision is made again on both; the victims, the kill line and the throttles come from that second look; when it names no candidate or another tree, `RECHECK-NO-KILL` and no signal; any reread above `zone_percent` clears the growth history like the first reading |
| a process a scan cannot read (`EACCES`, `EIO`, not a disappearance) | it is left out of that scan, and a kill decided or approved by it is not confirmed (`incomplete_scan=N`); a process that disappears while it is read is no omission |
| a victim without kill confirmation | not signaled again for `unconfirmed_backoff_s`, other candidates stay eligible |
| a read error in the loop | a line at most once per `--quiet-s`, the tick is skipped and retried; after 20 in a row exit 3 |
| a mlockall that fails | a warning line, the loop runs unlocked |
| a config key of the wrong kind | the start ends with status 2, naming the key |
| an unknown config key | a `WARNING` line, the default stays in force |

## Field data in the tests

`tests/tools/memory-guard-golden/` holds field data of 2026-11-28: an earlyoom journal extract (a test process of a
session held 17 GB while the session main of 568 MiB died first) and a guard journal extract (memory below the growth
threshold without a candidate). Host names, project paths and user paths are replaced with neutral ones; numbers,
timestamps and the flow of events are what they were; the guard journal shows the guard's own log lines.
The tests rebuild the memory states of the incident from these files and check that the guard would have ended the test
tree, not the session.

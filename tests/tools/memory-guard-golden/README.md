# Golden files of the memory guard tests

Field data of 2026-11-28 from a 30 GB host, made safe for a public repository: host names, project paths, worktree and
user paths are replaced with neutral ones (`host-a`, `/home/ops/project-alpha/...`). Also replaced: the test module
name of a private project (`tests.test_parser` now, the original name is gone), the identifiers of a daemon socket
path (the `guard-fixture-daemon` directory names) and the worktree name (`work-a`). Numbers, PIDs, timestamps,
memory sizes and the flow of events are what they were.

- `earlyoom-2026-11-28` extract (`earlyoom-20261128.txt`): at 07:59 a test process of a session held 17 GB while the
  available memory was at 7.72 % with swap full, and earlyoom killed the session main (568 MiB, the process named after
  its version number) first, then the 17 GB test. The second event at 08:01 repeats the pattern with 17638 MiB.
- `memory-guard-20261128.txt` is the journal of the guard itself that morning: the start line carries the defaults
  (growth 20, hard 12, zone 35, min candidate 2048 MiB, 0.5 s interval, loop mode) and three `no candidate` lines at
  18.6 %, 17.7 % and 19.8 %, two of them 30 s apart (the quiet window).

The tests rebuild the memory states of the incident from these files on fake process tables and fake meminfo, so no test
signals a process and no real /proc is touched. The distances between the log times (30 s between two no-candidate
lines) are what the quiet-window assertions lean on.

The logs carry no parent-child data, so the reconstruction hangs the test tree under the session main (its ppid is the
session main pid): the default membership needs a session main ancestor for a `/user.slice/` process, and
the reconstructed test tree sits in a `/claude.slice/` cgroup, where membership holds without an ancestor.

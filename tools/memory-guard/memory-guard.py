#!/usr/bin/python3
"""memory-guard: when the host runs out of memory, the grown work tree of a session dies before earlyoom, not the session itself.

Why: earlyoom picks the process with the highest oom_score, and its --avoid list shields processes by name (python among
them), so a grown work process of a session is shielded like a service process, while the session main process dies first
and takes the session's work with it. This guard runs before earlyoom without changing it: it kills the session work tree
that grows or is largest. Without a candidate it does nothing: the earlyoom policy stays in force.
Threshold measure like earlyoom 1.8.2 (meminfo.c): MemAvailable / (MemAvailable + AnonPages), not MemAvailable / MemTotal.
Field numbers: on a 30 GB host an incident put the available memory at 7.72 % with swap full, a test process of a session
held 17 GB (17272 MiB); earlyoom killed the session main (568 MiB) first, then the test.

Who is a session member (all conditions together):
- a cgroup prefix from session_cgroups (default /claude.slice/) no matter what the oom_score_adj is, or
- oom_score_adj at least session_adj_min (100) and a cgroup starting /user.slice/ or /system.slice/run-*.scope (the scope
  a systemd-run --scope makes) and, by default, a session main process (session_main_names: claude, codex, opencode,
  gemini, version numbers) among the ancestors; tmux, ssh or systemd ancestors do not make a session main, and a
  user-manager service (adj 100 by default on desktop hosts) is not a session member; session_main_ancestor_required
  false (default true) drops the ancestor requirement: every process with the adj counts as a session member, a
  user-manager service included;
- the name does not match protected_names (one place for the list: session mains of the agent tools claude, codex,
  opencode, gemini; version-number mains; rclone, docker, containerd, ssh, tmux, systemd, dbus, earlyoom, the guard
  itself) and the executable is not the session main under another name (basename "claude" or a path holding
  /claude/versions/), and the process is not the session main itself: a session main is recognized by its name, by its
  executable, or by the script argument an interpreter (npm, bun, SDK) runs it from (the script basename matches a
  session main name or the script path holds a marker); the main is never session work, and a work process counts the
  main among its ancestors even when the main runs under an interpreter.
Services (/system.slice/*.service), containers (docker-*.scope) and processes with adj 0 outside session cgroups are
never candidates.

Work trees, growth and the hard threshold:
- the root of a tree is a member whose parent is not a member; a tree is the root and its member descendants, each
  process in one tree only;
- process memory is RssAnon + VmSwap (file pages are dropped without a signal; a zombie leader with live threads keeps
  its address space in a thread status); a candidate tree is measured again as the proportional anonymous memory of its
  members (Pss_Anon + SwapPss from /proc/PID/smaps_rollup, read for candidate trees only): a fork shares the parent's
  pages copy-on-write, and the child's RssAnon counts the shared ones again, so the plain sum reads one allocation once
  per fork (a 1 GiB parent with two idle children reads as 3 GiB); the proportional sum is what the kernel holds, a
  member whose rollup cannot be read keeps its plain memory;
- a candidate is a tree from min_candidate_mib (2048); a grower is a candidate that grew by growth_mib (1 GiB) in the
  growth window (10 s); a young root counts its whole memory as growth;
- killing a tree sends SIGKILL per process via pidfd after a start-time identity check, from the largest; shells with
  own memory below min_shell_mib (256 MiB) get no signal (they end with the tree, and the interactive shell of the user
  is not one of the victims).

Thresholds (earlyoom acts at 8 % memory and 5 % free swap):
- sampling zone below 35 %: tree memory sampled every 0.5 s (trees from 128 MiB), window 10 s;
- growth threshold at 20 %: the grower dies (the largest growth wins). A candidate without growth does not die, however
  large it is at 20 %;
- hard threshold at 12 % with free swap below 50 %: the largest candidate dies no matter what its growth. A candidate
  with a history shorter than 2 s and a root older than the window has no judged growth (only the hard threshold
  protects it).

After a kill: up to 5 s waiting for the victims to disappear (a KILLED-CONFIRMED line carries the time in ms, else
KILLED-NOT-CONFIRMED; an unconfirmed victim is not signaled again for unconfirmed_backoff_s (20 s): the backoff
follows the victim process, so it holds even when the tree root is gone and a child survives re-parented to pid 1).
A kill is not confirmed either when one of its looks hid a process behind a read error that is no disappearance
(EACCES, EIO; the line carries incomplete_scan=N), and a victim stopped before that ran again in front of our SIGSTOP
(a supervisor's SIGCONT) is continued when the kill is withdrawn, like the rest. Then a 2 s pause, at least 5 s after
a kill, at most 3 kills per 60 s (then a KILL-LIMIT line and 60 s of no killing).
A kill line holds no command line (it can hold secrets): pid, ppid, name, working directory, cgroup, memory, growth,
the threshold that fired, the process count, and at most the name of an argument that is an existing file (a script
or another file such as a key file); the fields name, cwd, cgroup and script are quoted and escaped.
Modes: --dry-run prints what it would do, no signals (at most one line per tree per 30 s); --once makes one evaluation
and ends (exit 1 on a bad read).
Consecutive loop errors: a line at most once per 30 s, after 20 in a row the loop ends with exit code 3.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import math
import os
import re
import select
import signal
import sys
import threading
import time
import unicodedata
import urllib.parse
from types import SimpleNamespace
from typing import Any, Callable, NamedTuple, Optional

# ---------------------------------------------------------------- configuration

SESSION_CGROUPS = ["/claude.slice/"]
SESSION_CGROUPS_REQUIRE_ADJ = [
    {"prefix": "/user.slice/", "suffix": ""},
    {"prefix": "/system.slice/run-", "suffix": ".scope"},
]
SESSION_ADJ_MIN = 100
# names of session main processes (comm); a work process under one is a session member, the list is configuration
SESSION_MAIN_NAMES = r"^(claude|codex|opencode|gemini|\d+(\.\d+)+)$"
PROTECTED_NAMES = (
    r"^(claude|codex|opencode|gemini|\d+(\.\d+)+|systemd.*|\(sd-pam\)|dbus.*|rclone.*|aria2c|docker.*|containerd.*|ssh.*"
    r"|tmux.*|earlyoom|memory-guard.*|init|login|sudo|cron)$"
)
PROTECTED_EXE_BASENAMES = ["claude"]
PROTECTED_EXE_MARKERS = [
    "/claude/versions/",
    "/@anthropic-ai/claude-code/",
    "/@anthropic-ai/claude-agent-sdk/",
    "/@openai/codex/",
    "/opencode-ai/",
    "/@google/gemini-cli/",
]
SHELLS = ["bash", "sh", "dash", "zsh", "fish"]

# everything a machine can want differently sits in the configuration; these are the neutral defaults
DEFAULT_CONFIG = {
    "session_cgroups": SESSION_CGROUPS,
    "session_main_names": SESSION_MAIN_NAMES,
    "session_main_ancestor_required": True,
    "session_cgroups_require_adj": SESSION_CGROUPS_REQUIRE_ADJ,
    "session_adj_min": 100,
    "protected_names": PROTECTED_NAMES,
    "protected_exe_basenames": PROTECTED_EXE_BASENAMES,
    "protected_exe_markers": PROTECTED_EXE_MARKERS,
    "shells": SHELLS,
    "min_shell_mib": 256,
    "min_candidate_mib": 2048,
    "min_history_mib": 128,
    "min_history_s": 2.0,
    "min_status_read_mib": 8,
    "min_status_read_vsize_mib": 256,
    "growth_threshold_percent": 20.0,
    "hard_threshold_percent": 12.0,
    "zone_percent": 35.0,
    "growth_mib": 1024,
    "growth_window_s": 10.0,
    "swap_free_max_percent": 50.0,
}

# runtime knobs, not machine dependent: they can come from the config file or the command line, merged like the
# configuration
RUNTIME_DEFAULTS = {
    "interval_s": 0.5,
    "pause_after_kill_s": 2.0,
    "min_kill_interval_s": 5.0,
    "max_kills": 3,
    "kill_window_s": 60.0,
    "kill_wait_s": 5.0,
    "cache_ttl_s": 30.0,
    "quiet_s": 30.0,
    "unconfirmed_backoff_s": 20.0,
    "max_consecutive_errors": 20,
}

# numeric configuration keys: (key, type, minimum); int keys take JSON integers, num keys int or float
NUMERIC_KEYS = [
    ("session_adj_min", "int", 0),
    ("min_shell_mib", "int", 0),
    ("min_candidate_mib", "int", 0),
    ("min_history_mib", "int", 0),
    ("min_status_read_mib", "int", 0),
    ("min_status_read_vsize_mib", "int", 0),
    ("growth_mib", "int", 0),
    ("max_kills", "int", 0),
    ("max_consecutive_errors", "int", 1),
    ("min_history_s", "num", 0),
    ("growth_threshold_percent", "num", 0),
    ("hard_threshold_percent", "num", 0),
    ("zone_percent", "num", 0),
    ("growth_window_s", "num", 0),
    ("swap_free_max_percent", "num", 0),
    ("interval_s", "num", 0),
    ("pause_after_kill_s", "num", 0),
    ("min_kill_interval_s", "num", 0),
    ("kill_window_s", "num", 0),
    ("kill_wait_s", "num", 0),
    ("cache_ttl_s", "num", 0),
    ("quiet_s", "num", 0),
    ("unconfirmed_backoff_s", "num", 0),
]

# list-valued configuration keys (the cgroups and names a machine can want differently)
LIST_KEYS = ["session_cgroups", "session_cgroups_require_adj", "protected_exe_basenames", "protected_exe_markers", "shells"]

# boolean configuration keys
BOOL_KEYS = ["session_main_ancestor_required"]


# percentages: at most 100 as well (a zone or threshold above 100 would put every sample under pressure)
PERCENT_KEYS = {"growth_threshold_percent", "hard_threshold_percent", "zone_percent", "swap_free_max_percent"}


class ConfigError(ValueError):
    """A configuration document or value of the wrong kind; the message names the key."""


def _check_number(key: str, value: Any, kind: str, minimum: float) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ConfigError(f"{key} must be a number, got {type(value).__name__}")
    if kind == "int" and not isinstance(value, int):
        raise ConfigError(f"{key} must be an integer, got {value!r}")
    if not math.isfinite(value) or value < minimum:
        raise ConfigError(f"{key} must be finite and at least {minimum}, got {value!r}")
    if key.endswith("_s") and value > threading.TIMEOUT_MAX:
        raise ConfigError(f"{key} is a duration and must be at most {threading.TIMEOUT_MAX:g} s, got {value!r}")
    if key in PERCENT_KEYS and value > 100:
        raise ConfigError(f"{key} is a percentage and must be at most 100, got {value!r}")


def config_from_document(doc: Any, source: str) -> tuple[dict, list]:
    """A validated copy of a configuration document plus warnings for unknown keys; raises ConfigError naming the key."""
    if not isinstance(doc, dict):
        raise ConfigError(f"{source} is not a JSON object")
    out: dict = {}
    warnings: list = []
    numeric = {k: (t, m) for k, t, m in NUMERIC_KEYS}
    for key, value in doc.items():
        if key not in numeric and key not in LIST_KEYS and key not in BOOL_KEYS and key not in ("protected_names", "session_main_names"):
            warnings.append(f"unknown configuration key {key}: the default stays in force")
            continue
        if key in numeric:
            _check_number(key, value, numeric[key][0], numeric[key][1])
            out[key] = value
        elif key in ("protected_names", "session_main_names"):
            try:
                re.compile(value)
            except (re.error, TypeError) as e:
                raise ConfigError(f"{key} must be a valid regular expression: {e}")
            out[key] = value
        elif key in BOOL_KEYS:
            if not isinstance(value, bool):
                raise ConfigError(f"{key} must be a boolean, got {type(value).__name__}")
            out[key] = value
        else:  # list keys
            out[key] = _checked_list(key, value)
    return out, warnings


def _checked_list(key: str, value: list) -> list:
    """A validated copy of a list-valued key: entries are non-empty strings, a require-adj entry is also a
    prefix/suffix object; an entry of the wrong kind raises ConfigError naming the key: a wrong entry must not
    widen the member set."""
    if not isinstance(value, list):
        raise ConfigError(f"{key} must be a list")
    out = []
    for i, e in enumerate(value):
        if isinstance(e, str):
            if not e:
                raise ConfigError(f"{key}[{i}] must not be an empty string")
            if key == "session_cgroups_require_adj":
                out.append({"prefix": e, "suffix": ""})
            else:
                out.append(e)
        elif isinstance(e, dict) and key == "session_cgroups_require_adj":
            prefix = e.get("prefix")
            suffix = e.get("suffix", "")
            if not isinstance(prefix, str) or not prefix:
                raise ConfigError(f"{key}[{i}] must hold a non-empty string prefix")
            if not isinstance(suffix, str):
                raise ConfigError(f"{key}[{i}] must hold a string suffix")
            out.append({"prefix": prefix, "suffix": suffix})
        else:
            raise ConfigError(f"{key}[{i}] must be a string or a prefix/suffix object, got {type(e).__name__}")
    return out


# ---------------------------------------------------------------- pure classification

class Proc(NamedTuple):
    pid: int
    ppid: int
    name: str
    exe: str
    adj: int
    mem_kib: int
    cgroup: str
    start: int
    script: str = ""
    files: tuple = ()  # every argument that is an existing file (file_args): a launcher marker in any of them protects
    argv_hash: int = 0  # the hash of the command line as the scan read it: an exec that keeps name and exe changes it
    runs_script: bool = False  # a shell that is no interactive one (shell_runs_script): it goes on with its script
    entries: tuple = ()  # the entry script resolved against the other bases it may have been resolved from (entry_scripts)


class Tree(NamedTuple):
    root: Proc
    members: tuple
    mem_kib: int

    @property
    def key(self) -> tuple:
        return (self.root.pid, self.root.start)


class Decision(NamedTuple):
    tree: Tree
    reason: str  # "growth" or "hard"
    growth_kib: int


class KillResult(NamedTuple):
    sent: int
    confirmed: bool
    ms: float
    victims: tuple = ()
    errors: int = 0  # victims a signal could not be sent to for another reason than their end (EMFILE, EPERM)
    changed: bool = False  # an ancestor the tree was chosen under (or the spared root) changed its role (the signalling stopped there, or it did during the wait), or a victim did (it got none)
    lead_ms: float = 0.0  # from the call to the first signal (the pinning and checks before it)
    withdrawn: bool = False  # the pressure read again after the pinning no longer called for this kill: none was sent
    unstopped: bool = False  # withdrawn as well: a victim did not stop in time, or ran again before the signals, so the look before the kill could not hold for it
    resumed: bool = False  # a victim ran again during the signalling, or a process started from the victims meanwhile: not confirmed


def available_percent(avail_kib: int, anon_kib: int) -> float:
    """The earlyoom 1.8.2 measure: MemAvailable / (MemAvailable + AnonPages) * 100."""
    total = avail_kib + anon_kib
    return 100.0 * avail_kib / total if total > 0 else 100.0


def swap_free_percent(swap_total_kib: int, swap_free_kib: int) -> float:
    """Free swap in percent; no swap counts as full (0 free)."""
    return 100.0 * swap_free_kib / swap_total_kib if swap_total_kib > 0 else 0.0


def session_main(p: Proc, cfg: SimpleNamespace) -> bool:
    """A session main process: by name (session_main_names), by executable (protected_exe_basenames/markers) or by
    the script argument an interpreter (npm, bun, SDK) runs the main from: the script basename matches a session main
    name or the script path holds a marker. In doubt, it is a session main and the guard protects it."""
    return session_main_solid(p, cfg) or session_main_script(p, cfg)


def session_main_solid(p: Proc, cfg: SimpleNamespace) -> bool:
    """A session main recognized from solid process data: its name or its executable. This part also grants the
    session-main ancestor role."""
    if cfg.session_main_names_re.match(p.name):
        return True
    clean = p.exe.replace(" (deleted)", "")
    if os.path.basename(clean) in cfg.protected_exe_basenames:
        return True
    return any(m in p.exe for m in cfg.protected_exe_markers)


def session_main_script(p: Proc, cfg: SimpleNamespace, files: bool = True) -> bool:
    """A session main recognized by the script argument an interpreter (npm, bun, SDK) runs the main from: the script
    basename matches a session main name or the script path holds a marker. With files, any file argument counts too
    (it protects the process itself); the ancestor role rests on the entry script alone."""
    for script in (p.script, *p.entries, *(p.files if files else ())):
        if not script:
            continue
        if cfg.session_main_names_re.match(os.path.basename(script)):
            return True
        if any(m in script for m in cfg.protected_exe_markers):
            return True
    return False


# the executables that run a session main from its script: Node (also installed as nodejs) and Bun
INTERPRETERS = ("node", "nodejs", "bun")


def is_interpreter(p: Proc) -> bool:
    """A node or bun interpreter process (by name or executable); a script-argument recognition counts as the
    session-main ancestor only here, because an interpreter actually runs that file, while an editor or a pager merely
    holds it open."""
    return p.name in INTERPRETERS or os.path.basename(p.exe.replace(" (deleted)", "")) in INTERPRETERS


def ancestors(p: Proc, procs: dict) -> tuple:
    """The ancestors of p in the table, nearest first, up to pid 1 or a read gap (a cycle cannot loop it)."""
    out, seen = [], set()
    pid = p.ppid
    while pid > 1 and pid not in seen and pid in procs:
        seen.add(pid)
        out.append(procs[pid])
        pid = procs[pid].ppid
    return tuple(out)


def has_session_main_ancestor(p: Proc, procs: dict, cfg: SimpleNamespace) -> bool:
    """A session main among the ancestors of p; the walk stops at a read gap or pid 1, a cycle cannot loop it.
    A main recognized by name or executable counts as the ancestor everywhere; a script-argument recognition counts
    only under the interpreter that actually runs the file, so a process that merely looks like the session main (an
    editor on a file named like the tool, a version number, a package path) passes nothing to its children."""
    seen = set()
    pid = p.ppid
    while pid > 1 and pid not in seen:
        seen.add(pid)
        q = procs.get(pid)
        if q is None:
            return False
        if session_main_solid(q, cfg) or (session_main_script(q, cfg, files=False) and is_interpreter(q)):
            return True
        pid = q.ppid
    return False


def session_cgroup(p: Proc, cfg: SimpleNamespace, procs: Optional[dict] = None) -> bool:
    """session_cgroups hold no matter the adj; the require-adj entries need adj >= session_adj_min and, by default, a
    session main among the ancestors (a user-manager service with the same adj is not a session member)."""
    if any(p.cgroup.startswith(c) for c in cfg.session_cgroups):
        return True
    if p.adj < cfg.session_adj_min:
        return False
    if not any(p.cgroup.startswith(e["prefix"]) and p.cgroup.endswith(e["suffix"])
               for e in cfg.session_cgroups_require_adj):
        return False
    if not cfg.session_main_ancestor_required:
        return True
    return procs is not None and has_session_main_ancestor(p, procs, cfg)


def is_member(p: Proc, cfg: SimpleNamespace, own_pid: Optional[int] = None, procs: Optional[dict] = None) -> bool:
    """A session member: in the session cgroups, or with the adj and a session main among the ancestors; never the
    session main itself (by name, executable or script argument), never a protected name, never the guard's own pid
    and the kernel threads."""
    if p.pid <= 2 or p.ppid == 2 or p.pid == own_pid:
        return False
    if session_main(p, cfg):
        return False
    if cfg.protected_names_re.match(p.name):
        return False
    return session_cgroup(p, cfg, procs)


def build_trees(procs: list, cfg: SimpleNamespace, own_pid: Optional[int] = None) -> list:
    """All session work trees (any size); each process appears at most once."""
    by_pid = {p.pid: p for p in procs}
    members = {p.pid: p for p in procs if is_member(p, cfg, own_pid, by_pid)}
    children = {}
    for p in members.values():
        if p.ppid in members:
            children.setdefault(p.ppid, []).append(p.pid)
    trees = []
    for p in members.values():
        if p.ppid in members:
            continue
        collected, stack = [], [p.pid]
        while stack:
            pid = stack.pop()
            collected.append(members[pid])
            stack.extend(children.get(pid, []))
        trees.append(Tree(p, tuple(collected), sum(x.mem_kib for x in collected)))
    return trees

def proportional(trees: list, env, cfg: SimpleNamespace) -> list:
    """The trees again with the memory of every candidate tree as its members' proportional anonymous memory: a fork
    shares the parent's pages copy-on-write, and the child's RssAnon counts the shared ones again, so the plain sum
    reads one allocation once per fork (a sampled 1 GiB parent that forks two idle children reads as a 3 GiB tree with
    2 GiB of growth). Pss_Anon + SwapPss from /proc/PID/smaps_rollup splits the shared pages among the processes that
    hold them, so the corrected sum is what the kernel actually holds for the tree. Read only for members of trees that
    are candidates by the plain sum: the rollup read is a page-table walk, and a tree under the candidate limit on the
    plain sum is under it on the proportional one too (the proportional memory of a process is never above its plain
    one), so the gate misses no candidate. A member whose rollup cannot be read keeps its plain memory: the plain value
    is the larger of the two, so no candidate is lost and a fork overcount only survives for that member. A root whose
    rollup was read is rebound to its replaced record, so the tree still names the same processes it holds (the spared
    root shell of kill_list is recognized by identity)."""
    limit = cfg.min_candidate_mib * 1024
    out = []
    for t in trees:
        if t.mem_kib < limit:
            out.append(t)
            continue
        members = []
        root = t.root
        for p in t.members:
            pss = env.rollup(p.pid)
            if pss is not None:
                p = p._replace(mem_kib=pss)
                if p.pid == root.pid:
                    root = p  # the tree keeps its root on the replaced record: the spared shell is recognized by identity
            members.append(p)
        out.append(t._replace(root=root, members=tuple(members), mem_kib=sum(p.mem_kib for p in members)))
    return out


# The options that take the next word as their value (the short letters and the long options), the long options that give the
# command to run, whether a short letter takes the rest of its cluster as the value when any follows (getopt: fish -C'init',
# fish -p/tmp/profile) or each letter of a cluster the next word (bash -oO a b), and the short letters that give the command
# that way (fish -c'job'), by the shell names (fish has its own; the others share those of bash: -o, -O, --rcfile, --init-file, and
# their single-dash forms -rcfile, -init-file).
SHELL_VALUED = {"fish": ("CDdfop", ("--init-command", "--debug", "--debug-output", "--debug-stack-frames", "--features", "--profile",
                                    "--profile-startup"),
                         ("--command",), True, "c")}
# the shells whose -s takes the words after the options for positional parameters (their commands come from standard input)
SHELL_STDIN_OPTION = ("bash", "sh", "dash", "zsh")
SHELL_VALUED_DEFAULT = ("oO", ("--rcfile", "--init-file", "-rcfile", "-init-file"), (), False, "")


def shell_runs_script(argv: list, terminal: bool, shell: str = "") -> bool:
    """Whether a shell runs a script rather than being an interactive one: an operand after its options (the command string
    of -c, -ec, -lc, or a script file, bash job.sh), or with none a standard input that is no terminal (`... | bash`,
    `bash -s < job.sh`), which it reads its commands from, or a long option that gives the command (fish --command=job).
    `terminal` tells whether its fd 0 is a terminal (_stdin_terminal). The valued options (SHELL_VALUED) take the next word, also inside a cluster (-iO
    extglob, one value each). The options are read by the grammar of `shell`, the name of the program that runs (the base name
    of its executable, else its comm), since argv[0] and the comm can be any word (exec -a fish bash, a write to
    /proc/self/comm); without it by argv[0]. Bash and sh read their commands from standard input after -s (not with -c): the
    words after it are positional parameters, no script (bash -s foo). `argv` holds the arguments only (/proc/PID/cmdline split at NUL ends in an empty piece, which is no operand)."""
    name = shell or (os.path.basename(argv[0]).lstrip("-") if argv else "")
    short, long, command, attached, command_short = SHELL_VALUED.get(name, SHELL_VALUED_DEFAULT)
    letters = set()  # the short options given so far
    i = 1
    while i < len(argv):
        a = argv[i]
        if a in ("--", "-", "+"):  # a lone dash or plus ends the options as well (zsh documents both)
            if i + 1 < len(argv) and not (name in SHELL_STDIN_OPTION and "s" in letters and "c" not in letters):
                return True
            break
        if a.startswith("--"):
            if a.split("=", 1)[0] in command:
                return True
            i += 2 if a in long else 1
            continue
        if a in long:  # a single-dash long option (bash -rcfile FILE) takes the next word as its value
            i += 2
            continue
        if a[:1] in ("-", "+") and len(a) > 1:
            if attached:  # the first valued letter takes the rest of the word, or the next word when it ends it
                first = next((n for n, c in enumerate(a[1:], 1) if c in short or c in command_short), None)
                if first is not None and a[first] in command_short:
                    return True
                i += 2 if first == len(a) - 1 else 1
            elif a[0] == "+" and name != "bash":
                letters.difference_update(a[1:])  # dash +s, zsh +s: the option turned off (dash +s job.sh runs job.sh)
                i += 1 + sum(c in short for c in a[1:])
            else:
                letters.update(a[1:])  # bash +s foo reads its commands from standard input as -s does
                i += 1 + sum(c in short for c in a[1:])
            continue
        if name in SHELL_STDIN_OPTION and "s" in letters and "c" not in letters:
            break  # bash -s foo: foo is a positional parameter, the commands come from standard input
        return True
    return not terminal


def _stdin_terminal(pid: int) -> bool:
    """Whether fd 0 of a process is a terminal of any kind (a pty, a virtual or serial console, /dev/console): it is opened
    through /proc without becoming a controlling terminal and without blocking, and asked. One that cannot be opened (a
    socket, a process gone, no permission) is not known to be a terminal."""
    try:
        fd = os.open(f"/proc/{pid}/fd/0", os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)
    except OSError:
        return False
    try:
        return os.isatty(fd)
    finally:
        os.close(fd)


def shell_name(name: str, exe: str, shells) -> Optional[str]:
    """The shell a process is, by the base name of its executable first (the comm can be any word: a write to
    /proc/self/comm), else by its comm; None for no shell of the list."""
    base = os.path.basename(exe.replace(" (deleted)", ""))
    return base if base in shells else name if name in shells else None


def kill_list(tree: Tree, cfg: SimpleNamespace) -> list:
    """Tree processes from the largest. A small shell is spared only when it is the root and an interactive one: a wrapper
    shell (one that runs -c or a script, at the root or below it) is stopped and killed with its children, since one left
    running goes on with its script once its child dies (`bash -c 'job; exec job'` starts the next job, which survives a
    confirmed kill)."""
    kept = [p for p in tree.members
            if not (shell_name(p.name, p.exe, cfg.shells) is not None and p.mem_kib < cfg.min_shell_mib * 1024 and p is tree.root and not p.runs_script)]
    return sorted(kept, key=lambda p: (-p.mem_kib, p.pid))


class History:
    """Tree memory samples of the last growth window (the sampling zone only)."""

    def __init__(self) -> None:
        self.data: dict = {}

    def clear(self) -> None:
        self.data.clear()

    def record(self, trees: list, now_s: float, window_s: float, min_kib: int) -> None:
        alive = set()
        for t in trees:
            if t.mem_kib >= min_kib:
                alive.add(t.key)
                self.data.setdefault(t.key, []).append((now_s, t.mem_kib))
        for key in list(self.data):
            if key not in alive:
                del self.data[key]
            else:
                self.data[key] = [(t, m) for t, m in self.data[key] if now_s - t <= window_s]

    def growth_kib(self, key: tuple, now_s: float, mem_kib: int, min_history_s: float) -> Optional[int]:
        samples = self.data.get(key)
        if not samples or now_s - samples[0][0] < min_history_s:
            return None
        return mem_kib - min(m for _, m in samples)


def tree_growth(tree: Tree, history: History, now_s: float, uptime_s: float, ticks: int, cfg: SimpleNamespace) -> Optional[int]:
    """Growth in the window; a root younger than the window: the whole tree memory; None when it cannot be judged."""
    if uptime_s - tree.root.start / ticks < cfg.growth_window_s:
        return tree.mem_kib
    return history.growth_kib(tree.key, now_s, tree.mem_kib, cfg.min_history_s)


def pick_decision(trees: list, avail_pct: float, swap_free_pct: float, history: History, now_s: float, uptime_s: float, ticks: int, cfg: SimpleNamespace) -> Optional[Decision]:
    """The tree to kill and why: a grower at the growth threshold, the largest at the hard threshold."""
    candidates = [t for t in trees if t.mem_kib >= cfg.min_candidate_mib * 1024]
    if not candidates:
        return None
    growths = {t.key: tree_growth(t, history, now_s, uptime_s, ticks, cfg) for t in candidates}
    if avail_pct < cfg.hard_threshold_percent and swap_free_pct < cfg.swap_free_max_percent:
        best = max(candidates, key=lambda t: (t.mem_kib, -t.root.pid))
        return Decision(best, "hard", growths[best.key] or 0)
    if avail_pct < cfg.growth_threshold_percent:
        matches = [(g, -t.root.pid, t) for t in candidates if (g := growths[t.key]) is not None and g >= cfg.growth_mib * 1024]
        if matches:
            g, _, best = max(matches, key=lambda x: (x[0], x[1]))
            return Decision(best, "growth", g)
    return None


# ---------------------------------------------------------------- reading /proc

def _read(path: str) -> str:
    with open(path, "rb") as f:
        return f.read().decode("utf-8", "replace")


def read_memory(path: str = "/proc/meminfo") -> tuple:
    """(MemAvailable, AnonPages, SwapTotal, SwapFree) in KiB."""
    values = {}
    with open(path, "rb") as f:
        for line in f:
            if line.startswith((b"MemAvailable:", b"AnonPages:", b"SwapTotal:", b"SwapFree:")):
                key, rest = line.split(b":", 1)
                values[key] = int(rest.split()[0])
    return values[b"MemAvailable"], values[b"AnonPages"], values[b"SwapTotal"], values[b"SwapFree"]


def pss_anon_from_rollup(text: str) -> Optional[int]:
    """Pss_Anon + SwapPss in KiB from a /proc/PID/smaps_rollup body: the proportional anonymous memory of a process,
    the shared pages split among the processes that hold them. None when there is no Pss_Anon (a kernel without
    smaps_rollup, a body that cannot be parsed), so the caller keeps the plain memory of the process."""
    anon = swap = None
    try:
        for line in text.splitlines():
            if line.startswith("Pss_Anon:"):
                anon = int(line.split()[1])
            elif line.startswith("SwapPss:"):
                swap = int(line.split()[1])
    except (ValueError, IndexError):
        return None
    return None if anon is None else anon + (swap or 0)


def memory_from_status(text: str) -> Optional[int]:
    """RssAnon + VmSwap from a /proc/PID/status body; None when there is no RssAnon (a zombie without an address space)."""
    anon = swap = None
    for line in text.splitlines():
        if line.startswith("RssAnon:"):
            anon = int(line.split()[1])
        elif line.startswith("VmSwap:"):
            swap = int(line.split()[1])
    return None if anon is None else anon + (swap or 0)


def _zombie_memory(pid: int) -> int:
    """A zombie leader with live threads: the address space shows in the status of one of the threads."""
    try:
        for tid in os.listdir(f"/proc/{pid}/task"):
            try:
                mem = memory_from_status(_read(f"/proc/{pid}/task/{tid}/status"))
            except OSError:
                continue
            if mem is not None:
                return mem
    except OSError:
        pass
    return 0


def _stat_fields(pid: int) -> tuple:
    """(name, state, ppid, start, vsize, rss in pages); the name can hold spaces and parentheses."""
    text = _read(f"/proc/{pid}/stat")
    close = text.rindex(")")
    fields = text[close + 2:].split()
    return text[text.index("(") + 1:close], fields[0], int(fields[1]), int(fields[19]), int(fields[20]), int(fields[21])


def start_time(pid: int) -> Optional[int]:
    try:
        return _stat_fields(pid)[3]
    except (OSError, ValueError, IndexError):
        return None


def read_uptime() -> float:
    return float(_read("/proc/uptime").split()[0])


def _exe_of(pid: int) -> str:
    """The executable of a process, "" when it cannot be read (a zombie leader, another user's process): the scan and the
    check before a signal read it the same way."""
    try:
        return os.readlink(f"/proc/{pid}/exe")
    except OSError:
        return ""


def collect_procs(cache: dict, now_s: float, cfg: SimpleNamespace, fresh: bool = False) -> tuple:
    """User processes (no kernel threads), as (processes, incomplete). One stat read per process; adj, cgroup and exe
    from the cache (TTL cache_ttl_s); the status body (RssAnon + VmSwap) only for processes of min_status_read_kib or
    a large virtual size (memory in swap). `incomplete` counts the processes a non-disappearance read error hid from
    the scan (EACCES, EIO, a body that does not parse): one of them may be a live member of a tree, so a kill decided
    or approved by this scan cannot be confirmed. An entry that disappears while it is read (ENOENT) is no omission:
    that process is gone, not hidden.
    The cache key holds the name from stat besides pid and start time: an exec keeps both, and the name it changes (the
    comm of the new program, or the title a launcher sets) makes the identity be read again at once instead of after the TTL.
    With `fresh` the cache is not trusted at all: adj, cgroup, exe and script are read again for every process (and stored
    for the next scan). The scan right before a signal is fresh, so an exec that keeps the name or a move to another cgroup
    within the TTL cannot leave a stale identity in the decision to kill."""
    page_kib = os.sysconf("SC_PAGE_SIZE") // 1024
    out, seen = [], set()
    incomplete = 0
    for entry in os.listdir("/proc"):
        if not entry.isdigit() or int(entry) <= 2:
            continue
        pid = int(entry)
        try:
            name, state, ppid, start, vsize, rss_pages = _stat_fields(pid)
            if ppid == 2:
                continue
            key = (pid, start, name)
            seen.add(key)
            w = cache.get(key)
            if fresh or w is None or w[0] < now_s:
                exe = _exe_of(pid)
                try:
                    cwd = os.readlink(f"/proc/{pid}/cwd")
                except OSError:
                    cwd = ""
                adj = int(_read(f"/proc/{pid}/oom_score_adj"))
                cgroup = cgroup_path(_read(f"/proc/{pid}/cgroup"))
                cmdline = _read(f"/proc/{pid}/cmdline")
                argv = cmdline.split("\0")
                launch = launch_cwd(pid, argv)
                w = (now_s + cfg.cache_ttl_s, adj, cgroup, exe, script_arg(argv, cwd, exe, name), file_args(argv, cwd, tuple(cfg.protected_exe_markers), launch),
                     hash(cmdline), shell_name(name, exe, cfg.shells) is not None
                     and shell_runs_script(argv[:-1] if argv[-1:] == [""] else argv, _stdin_terminal(pid), shell_name(name, exe, cfg.shells)),
                     entry_scripts(argv, cwd, exe, name, launch))
                cache[key] = w
            rss_kib = rss_pages * page_kib
            if state == "Z":
                mem = _zombie_memory(pid)
            elif (rss_kib >= cfg.min_status_read_mib * 1024 or vsize >= cfg.min_status_read_vsize_mib * 1024 * 1024
                  or vsize // 1024 - rss_kib >= cfg.min_status_read_mib * 1024):
                # the status body also when the non-resident part could hold swap of min_status_read_mib or more
                mem = memory_from_status(_read(f"/proc/{pid}/status"))
                mem = rss_kib if mem is None else mem
            else:
                # resident pages less the shared (file-backed and shmem) ones: the anonymous part, without the status body
                fields = _read(f"/proc/{pid}/statm").split()
                mem = max(0, int(fields[1]) - int(fields[2])) * page_kib
            out.append(Proc(pid, ppid, name, w[3], w[1], mem, w[2], start, w[4], w[5], w[6], w[7], w[8]))
        except (FileNotFoundError, ProcessLookupError):
            continue  # the process went away mid-read
        except (OSError, ValueError, IndexError):
            incomplete += 1
            continue  # a read the scan cannot finish (EACCES, EIO): it may hide a live member
    for key in [k for k in cache if k not in seen]:
        del cache[key]
    return out, incomplete


# interpreter options that take a separate value: the value can name an existing file (a preload, an environment or
# configuration file, a log or report target) and must not be taken for the session main script that a process is
# described by. The Node part is every option `node --help` of Node v20 and v24 lists with a required value (each checked
# to take a separate one on v24). Recognition of a session main does not rest on this list: file_args protects on a
# launcher marker in any file argument, so an option missing here cannot expose the main to a signal.
INTERPRETER_FILE_OPTS = (
    "-C", "-e",
    "--require", "-r", "--import", "--experimental-config-file", "--env-file", "--env-file-if-exists", "--openssl-config", "--redirect-warnings",
    "--loader", "--experimental-loader", "--preload", "--allow-fs-read", "--allow-fs-write", "--build-snapshot-config",
    "--conditions", "--cpu-prof-dir", "--cpu-prof-interval", "--cpu-prof-name", "--diagnostic-dir", "--disable-proto",
    "--disable-warning", "--dns-result-order", "--eval", "--experimental-default-type", "--experimental-policy",
    "--experimental-sea-config", "--heap-prof-dir", "--heap-prof-interval", "--heap-prof-name",
    "--heapsnapshot-near-heap-limit", "--heapsnapshot-signal", "--icu-data-dir", "--input-type",
    "--inspect-publish-uid", "--max-http-header-size", "--network-family-autoselection-attempt-timeout",
    "--policy-integrity", "--report-filename", "--report-signal", "--secure-heap", "--secure-heap-min",
    "--snapshot-blob", "--test-concurrency", "--test-name-pattern", "--test-reporter", "--test-reporter-destination",
    "--test-shard", "--test-timeout", "--title", "--tls-cipher-list", "--tls-keylog", "--trace-event-categories",
    "--trace-event-file-pattern", "--trace-require-module", "--unhandled-rejections", "--use-largepages",
    "--v8-pool-size", "--watch-path",
    "--debug-port", "--experimental-package-map", "--experimental-test-isolation", "--experimental-test-tag-filter",
    "--inspect-port", "--localstorage-file", "--max-old-space-size-percentage", "--report-dir", "--report-directory",
    "--test-coverage-branches", "--test-coverage-exclude", "--test-coverage-functions", "--test-coverage-include",
    "--test-coverage-lines", "--test-global-setup", "--test-isolation", "--test-random-seed", "--test-rerun-failures",
    "--test-skip-pattern", "--watch-kill-signal",
)

# Bun's options that take a separate value (`bun --help` of Bun 1.3, each checked to take one); `-c`/`--config` and
# `--inspect`, `--inspect-wait`, `--inspect-brk` take theirs only after =
BUN_VALUE_OPTS = (
    "--elide-lines", "-F", "--filter", "--shell", "--watch-kill-signal", "-r", "--preload", "--require", "--import",
    "--cpu-prof-name", "--cpu-prof-dir", "--cpu-prof-interval", "--heap-prof-name",
    "--heap-prof-dir", "--heap-prof-interval", "--install", "--port", "--conditions", "--fetch-preconnect",
    "--max-http-header-size", "--dns-result-order", "--redirect-warnings", "--disable-warning", "--title",
    "--unhandled-rejections", "--console-depth", "--user-agent", "--cron-title", "--cron-period", "--main-fields",
    "--extension-order", "--tsconfig-override", "-d", "--define", "--drop", "--feature", "-l", "--loader",
    "--jsx-factory", "--jsx-fragment", "--jsx-import-source", "--jsx-runtime", "--env-file", "--cwd",
)


# the longest argument read as a path (PATH_MAX of Linux); the 255-byte limit is one of each component, not of the path
MAX_PATH_ARG = 4096


def _path_arg(a: str, cwd: str, equals: bool = False) -> str:
    """The argument as a path (an absolute path, one relative to cwd, or a file: URL in any spelling Node's --entry-url
    takes: file:/x, file:///x, FILE://localhost/x, percent-encoded), else "" (an option, a value with =, another URL, an
    argument longer than PATH_MAX, a relative argument without a readable cwd). The file need not exist. With `equals` an
    argument with = is a path too (a directory name may hold one), not only an option value."""
    url = a[:5].lower() == "file:"
    if url:
        try:
            parts = urllib.parse.urlsplit(a)
        except ValueError:  # a malformed URL (file://[) is no path, and must not drop the process from the scan
            return ""
        a = urllib.parse.unquote(parts.path) if parts.netloc.lower() in ("", "localhost") else ""
    # a file: URL is a path whatever its first character (`file:-cli.js` is no option)
    if not a or len(a) > MAX_PATH_ARG or (a.startswith("-") and not url) or ("=" in a and not equals) or "://" in a:
        return ""
    if not os.path.isabs(a):
        if not cwd:
            return ""
        a = os.path.normpath(os.path.join(cwd, a))
    return a


# arguments looked at for file_args: a command line longer than this is protected or not by its first ones only
MAX_FILE_ARGS = 64


def file_args(argv: list, cwd: str, markers: tuple = (), launch_cwd: str = "") -> tuple:
    """Every argument that is an existing file or is written as a path (it holds a slash or is a file: URL), option
    values included (no option list can be complete across interpreter versions), whether the file still exists or not
    (an upgrade can unlink the launcher of a running main): a session main is recognized by a launcher marker or a
    session main name in any of them, which fails closed (a work process that names a launcher is protected too, and
    earlyoom still covers it). An argument with = counts as a path as well (a directory name may hold one), and a bare
    relative name whose resolved path holds one of `markers` counts whether the file exists or not (`node cli.js` run
    from the package directory, its file unlinked by an upgrade). A relative argument is resolved against `launch_cwd` as
    well (the directory the process was started in, PWD of its environment): a main that changed its directory since
    keeps the path it was started with, so its launcher marker still protects it."""
    out = []
    # a directory an option names for resolving the entry (bun --cwd=DIR cli.js) is a base too: the process resolves against it, not
    # against its working directory, which it may change
    bases = [cwd] + [d for d in (launch_cwd, *_cwd_options(argv)) if d and d != cwd]
    for arg in argv[1:MAX_FILE_ARGS + 1]:
        # the value attached to an option (--require=/opt/.../register.js, Bun's -r/opt/.../register.js) is read as an argument of its own as well
        values = [arg]
        if arg.startswith("-") and "=" in arg:
            values.append(arg.split("=", 1)[1])
        if arg[:1] == "-":  # what follows a short option's letter (also of a long one: a path it makes up protects, which fails closed)
            values.append(arg[2:])
        for a, base in ((a, base) for a in values for base in bases):
            f = _path_arg(a, base, equals=True)
            if f and ("/" in a or a[:5].lower() == "file:" or os.path.isfile(f) or any(m in f for m in markers)) and f not in out:
                out.append(f)
    return tuple(out)


def _cwd_options(argv: list) -> list:
    """The absolute directories given with --cwd (--cwd=DIR or --cwd DIR) before the arguments end."""
    out = []
    for i, a in enumerate(argv[1:MAX_FILE_ARGS + 1], 1):
        if a == "--":
            break
        value = a[6:] if a.startswith("--cwd=") else argv[i + 1] if a == "--cwd" and i + 1 < len(argv) else ""
        if os.path.isabs(value):
            out.append(os.path.normpath(value))
    return out


def _relative_arg(a: str) -> bool:
    """An argument that a path relative to a directory could be: a relative word, or a file: URL with a relative path
    (`file:cli.js`, which Node's --entry-url runs from the working directory)."""
    if a[:5].lower() == "file:":
        try:
            url = urllib.parse.urlsplit(a)
        except ValueError:
            return False
        return url.netloc == "" and not urllib.parse.unquote(url.path).startswith("/")
    return bool(a) and not a.startswith(("/", "-"))


def launch_cwd(pid: int, argv: list) -> str:
    """PWD from the environment a process was started with, read only when an argument is relative (it may resolve against
    it); "" without one. No other variable is kept."""
    if not any(_relative_arg(a) for a in argv[1:MAX_FILE_ARGS + 1]):
        return ""
    try:
        env = _read(f"/proc/{pid}/environ")
    except OSError:
        return ""
    for var in env.split("\0"):
        if var.startswith("PWD="):
            return var[4:] if os.path.isabs(var[4:]) else ""
    return ""


# options that make an interpreter run code from its command line (node -e/-p, python and shells -c), only check a file
# (node -c) or run a package script (node --run): no later argument is an entry script then, it is only data in argv.
# Bun's -c is its configuration file, so Bun has its own set.
EVAL_OPTS = ("-e", "--eval", "-p", "--print", "-c", "--check", "--run")
BUN_EVAL_OPTS = ("-e", "--eval", "-p", "--print")
# Node's short eval forms (`node --help` of v24; `-pe` is its one accepted cluster)
NODE_EVAL_SHORT = ("-e", "-p", "-c", "-pe")
# a Bun word that runs the file after it
BUN_SUBCOMMANDS = ("run",)


def _eval_opt(a: str, bun: bool, node: bool = False) -> bool:
    """A long eval option (with or without =), or a short cluster holding an eval letter before any letter that takes a
    value: `-pe`, `-e=CODE` and the attached `-eCODE` (Bun and Python run it, `bun -econsole.log(1) DATA`)."""
    if a.startswith("--"):
        return a.split("=", 1)[0] in (BUN_EVAL_OPTS if bun else EVAL_OPTS)
    if not a.startswith("-"):
        return False
    if node:
        # Node takes no attached code and no clusters but -pe: any other single-dash word is a V8 flag (-prof, -expose-gc)
        return a.split("=", 1)[0] in NODE_EVAL_SHORT
    evals = "ep" if bun else "epc"
    values = BUN_VALUE_OPTS if bun else INTERPRETER_FILE_OPTS
    for ch in a[1:]:
        if bun and ch == "c":
            return False  # Bun's -c takes the rest of the word as its configuration file (`-csettings`, `-cep`)
        if ch in evals:
            return True
        if not ch.isalpha() or "-" + ch in values:
            return False  # the rest is the value of the option before it
    return False


def cgroup_path(text: str) -> str:
    """The cgroup-v2 path of a /proc/PID/cgroup body: the record of the unified hierarchy (`0::PATH`), split at its first two
    colons only, since the path itself may hold any; with no such record, the path of the last record."""
    path = ""
    for line in text.splitlines():
        fields = line.split(":", 2)
        if len(fields) < 3:
            continue
        path = fields[2]
        if fields[0] == "0" and fields[1] == "":
            return path
    return path


def _interpreter(argv: list, exe: str, name: str) -> str:
    """"bun", "node" or "": by the executable or comm when either names one (a custom argv[0] cannot override them), else by argv[0]."""
    for source in (os.path.basename(exe.replace(" (deleted)", "")), name, os.path.basename(argv[0]) if argv else ""):
        if source == "bun":
            return "bun"
        if source in ("node", "nodejs"):
            return "node"
    return ""


def entry_scripts(argv: list, cwd: str, exe: str, name: str, launch: str) -> tuple:
    """The entry script (script_arg) resolved against the bases other than the working directory that the interpreter may
    have resolved it from: a --cwd directory (bun --cwd=DIR cli.js resolves its entry there) and the directory it was
    started in (PWD of its environment), which a later chdir does not change."""
    out = []
    for base in (*_cwd_options(argv), launch):
        if base and base != cwd:
            s = script_arg(argv, base, exe, name)
            if s and s not in out:
                out.append(s)
    return tuple(out)


def script_arg(argv: list, cwd: str, exe: str = "", name: str = "") -> str:
    """The first positional argument, as a path whether its file exists or not (a launcher an upgrade unlinked is still the
    entry of the running main); a path with = in a directory name counts, a file: URL as its path. It is the launcher
    an interpreter runs the session main from. Values of interpreter options that name a separate file
    (`--require`, `--import`, `--env-file`, `--redirect-warnings` and every other option that takes a separate value) are skipped, so a session main
    started with such an option keeps its recognition. Relative paths resolve against the process working directory;
    when the working directory cannot be read, relative arguments are skipped (a relative argument is never resolved
    against the working directory of the guard itself). No command line is logged, it can hold secrets."""
    kind = _interpreter(argv, exe, name)
    bun, node = kind == "bun", kind == "node"
    value_opts = BUN_VALUE_OPTS if bun else INTERPRETER_FILE_OPTS
    skip_value = False
    for i, a in enumerate(argv[1:], 1):
        if skip_value:
            skip_value = False
            continue
        if a == "-":
            return ""  # the script is read from stdin, a later path is data
        if a == "--":
            # the end of the options: the next argument is the entry (existing or unlinked), or stdin
            nxt = argv[i + 1] if i + 1 < len(argv) else ""
            return _path_arg(nxt, cwd, equals=True)  # "-" (stdin) is no path
        if _eval_opt(a, bun, node):
            return ""  # eval mode: the code comes from the command line, a later path is data
        if a in value_opts:
            skip_value = True
            continue
        if a.startswith("-") or (bun and a in BUN_SUBCOMMANDS):
            continue  # an option the lists do not hold takes no separate value here; a Bun subcommand runs the file after it
        # the first positional argument is the entry, whether its file still exists (an upgrade may have unlinked it) or not;
        # no later argument is looked at, it is data of the entry
        return _path_arg(a, cwd, equals=True)
    return ""


def describe_proc(pid: int) -> tuple:
    """(working directory, name of the first argument that is an existing file, a script or another file such as a
    key file); no command line is logged, it can hold secrets."""
    try:
        cwd = os.readlink(f"/proc/{pid}/cwd")
    except OSError:
        cwd = ""
    try:
        argv = _read(f"/proc/{pid}/cmdline").split("\0")
    except OSError:
        return cwd, ""
    try:
        exe = os.readlink(f"/proc/{pid}/exe")
    except OSError:
        exe = ""
    script = script_arg(argv, cwd, exe)
    # only an existing file is named: a positional argument that is no file (of a native program) can be a secret
    return cwd, os.path.basename(script) if script and os.path.isfile(script) else ""


# ---------------------------------------------------------------- killing

def _role_now(pid: int) -> Optional[tuple]:
    """(start time, role) of a process as it reads now, the role being (name, parent, executable, oom_score_adj, cgroup,
    hash of the command line); None when the process is gone. Any other failure to read it raises (EMFILE, ENFILE)."""
    try:
        name, _state, ppid, start, _vsize, _rss = _stat_fields(pid)
        return start, (name, ppid, _exe_of(pid), int(_read(f"/proc/{pid}/oom_score_adj")),
                       cgroup_path(_read(f"/proc/{pid}/cgroup")), hash(_read(f"/proc/{pid}/cmdline")))
    except (FileNotFoundError, ProcessLookupError, ValueError, IndexError):
        return None  # the process is gone (or its stat is a zombie's leftover)


def _same_role(p: Proc, now: Optional[tuple]) -> bool:
    """Whether a process reads now as the scan read it: the same start time (no reused PID) and the same role (an exec, a move
    to another cgroup or the exit of its parent keeps the start time, and the process it made is not the one chosen)."""
    return now is not None and now == (p.start, (p.name, p.ppid, p.exe, p.adj, p.cgroup, p.argv_hash))


def _entry_now(p: Proc) -> str:
    """The entry script of a process as it reads now (script_arg over its command line and working directory, read as the
    scan reads them), so a guard whose entry resolves elsewhere since the scan (a chdir with a relative entry) reads as
    changed. "" when the process is gone."""
    try:
        argv = _read(f"/proc/{p.pid}/cmdline").split("\0")
    except (FileNotFoundError, ProcessLookupError):
        return ""
    try:
        cwd = os.readlink(f"/proc/{p.pid}/cwd")
    except OSError:
        cwd = ""
    return script_arg(argv, cwd, p.exe, p.name)


def _guards_hold(guards: tuple) -> bool:
    """Whether every guard (an ancestor the tree was chosen under) reads as the scan read it: the same start time, role and
    entry script. A guard that cannot be read is not known to be unchanged."""
    for g in guards:
        try:
            if not (_same_role(g, _role_now(g.pid)) and _entry_now(g) == g.script):
                return False
        except OSError:
            return False
    return True


def _same_program(p: Proc, now: Optional[tuple], signalled: set) -> bool:
    """_same_role right before the signal of a victim, except for a new parent when the old one is among the `signalled` (the
    signal to it reparents the victim); a parent that exited by itself still makes the victim another one than chosen."""
    if now is None or now[0] != p.start:
        return False
    name, ppid, exe, adj, cgroup, argv_hash = now[1]
    return (name, exe, adj, cgroup, argv_hash) == (p.name, p.exe, p.adj, p.cgroup, p.argv_hash) and (ppid == p.ppid or p.ppid in signalled)


def pin_victim(p: Proc) -> Optional[int]:
    """A pidfd of the victim, opened and then checked against the scan (_same_role), or None when the process is gone or
    is not the one chosen any more. No signal yet. Any other failure to open the pidfd or to read the process raises, so the
    caller does not take it for an end of the process."""
    try:
        fd = os.pidfd_open(p.pid)
    except ProcessLookupError:
        return None
    try:
        same = _same_role(p, _role_now(p.pid))
    except OSError:
        os.close(fd)
        raise
    if not same:
        os.close(fd)
        return None
    return fd


STOP_WAIT_S = 1.0  # how long the victims may take to stop before the kill is withdrawn and they are continued


def _all_stopped(pid: int) -> bool:
    """Whether every thread of a process is stopped (or traced, or the process is a zombie or gone): it can then neither fork
    nor exec nor change its directory. A failure to read it is no proof of a stop."""
    try:
        for tid in os.listdir(f"/proc/{pid}/task"):
            try:
                text = _read(f"/proc/{pid}/task/{tid}/stat")
            except (FileNotFoundError, ProcessLookupError):
                continue  # the thread ended
            if text[text.rindex(")") + 2:].split()[0] not in ("T", "t", "Z", "X"):
                return False
    except (FileNotFoundError, ProcessLookupError):
        return True
    except (OSError, ValueError, IndexError):
        return False
    return True


def _switches(pid: int) -> Optional[tuple]:
    """The context switches of each thread of a process (voluntary and not): a stopped process makes none, so a change
    shows that it ran meanwhile, even when it stopped again (a SIGCONT, a chdir, a SIGSTOP to itself). None when it is gone."""
    try:
        out = []
        for tid in sorted(os.listdir(f"/proc/{pid}/task")):
            text = _read(f"/proc/{pid}/task/{tid}/status")
            out.append((tid, tuple(line.split()[1] for line in text.splitlines() if "ctxt_switches:" in line)))
        return tuple(out)
    except OSError:
        return None


def _live_thread(pid: int) -> bool:
    """Whether a thread of a process is still there and no zombie (a zombie leader whose workers hold its memory)."""
    try:
        for tid in os.listdir(f"/proc/{pid}/task"):
            try:
                text = _read(f"/proc/{pid}/task/{tid}/stat")
            except OSError:
                continue  # the thread ended
            if text[text.rindex(")") + 2:].split()[0] not in ("Z", "X"):
                return True
    except (OSError, ValueError, IndexError):
        pass
    return False


def _still_there(p: Proc) -> bool:
    """Whether the process the scan read is still running: the same pid and start time, and no zombie, unless a thread of
    that zombie leader still runs (its memory is still held, as _zombie_memory counts it)."""
    try:
        _name, state, _ppid, start, _vsize, _rss = _stat_fields(p.pid)
    except (OSError, ValueError, IndexError):
        return False
    return start == p.start and (state not in ("Z", "X") or _live_thread(p.pid))


def _boot_ticks() -> int:
    """Now, in the clock ticks since boot that a process start time (field 22 of /proc/PID/stat) is counted in."""
    return int(float(_read("/proc/uptime").split()[0]) * os.sysconf("SC_CLK_TCK"))


def _present_start_ticks() -> frozenset:
    """The (pid, start tick) of every process readable now, taken while the victims are held stopped: no child of theirs
    can start after the stop, so whatever is in here was forked in front of it and cannot be one started since. An entry
    that cannot be read is left out: the check judges it as it would without a snapshot."""
    out = set()
    for entry in os.listdir("/proc"):
        if entry.isdigit():
            try:
                _name, _state, _ppid, start, _vsize, _rss = _stat_fields(int(entry))
            except (OSError, ValueError, IndexError):
                continue
            out.add((int(entry), start))
    return frozenset(out)


def _spawned_since(since: int, victims: list, guards: tuple, present: frozenset = frozenset()) -> bool:
    """Whether a process other than the victims started at or after the tick `since` in a cgroup of the victims, as a child
    of a victim or of where a killed victim's children are re-parented (an ancestor, a subreaper among them, or pid 1).
    One that was already there while the victims were held stopped (`present`, the (pid, start) pairs read at the stop) is
    not one: the stop made the victims' children final, and a child forked in front of it rounds into the window (`since`
    counts in clock ticks of 10 ms). True also when a read error that is no disappearance (EACCES, EIO) leaves it unknown
    whether one did: an unreadable entry may hide such a child, and a kill that cannot rule it out is not confirmed."""
    # a child takes the cgroup of its parent: that of a guard which is the parent of a victim (the spared root in another
    # cgroup than its child) as well
    cgroups = {p.cgroup for p in victims} | {g.cgroup for g in guards if any(p.ppid == g.pid for p in victims)}
    known = {p.pid: p.start for p in victims}
    parents = set(known) | {g.pid for g in guards} | {1}
    hidden = False
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            _name, _state, ppid, start, _vsize, _rss = _stat_fields(int(entry))
            if known.get(int(entry)) == start or (int(entry), start) in present:
                continue  # a victim itself, or one already there while the victims were stopped; a process that took the pid of one is another
            if start >= since and ppid in parents and cgroup_path(_read(f"/proc/{entry}/cgroup")) in cgroups:
                return True
        except (FileNotFoundError, ProcessLookupError):
            continue  # the entry is gone: no one is hidden there
        except (OSError, ValueError, IndexError):
            hidden = True  # unreadable: such a child may live there unseen
            continue
    return hidden


def kill_procs(victims: list, wait_s: float, wake_fd: Optional[int] = None, guards: tuple = (),
               ready: Optional[Callable[[], bool]] = None) -> KillResult:
    """SIGKILL for the victims (largest first), then up to wait_s for all of them to disappear. Every victim is pinned and
    checked, then stopped (SIGSTOP), before the first SIGKILL: a stopped victim can neither fork a child the kill would miss
    nor exec nor change the directory its relative entry resolves against, so the `ready` look taken once all are stopped
    sees what gets the signal. A victim that does not stop within STOP_WAIT_S withdraws the kill (`unstopped`). Every victim
    the kill does not reach is continued (SIGCONT) at the end, unless it was stopped before and has not run since the
    read in front of our SIGSTOP (a supervisor that continued it in that window has released it: our SIGSTOP stops it
    again, and a stop that may be ours is not preserved). A victim a signal to its parent
    reparents is still the one chosen, and each is checked again right before its own signal (a victim that exec'd while
    later ones were pinned gets none). The `guards` (the ancestors
    the tree was chosen under) are read again before every signal: a change in any of them (an exec of the session main, a
    chdir that moves its relative entry, an exit that reparents the tree) ends the signalling there (`changed`). A stop request (a byte on wake_fd)
    ends the signalling where it stands and the wait at once. `ready`, called once all victims are pinned, reads the pressure
    again: False sends no signal (`withdrawn`), since the pinning may have taken long. The wait for the confirmation starts
    after the last signal. The result carries the victims the signal reached (a per-victim unconfirmed backoff holds even
    when the root dies and a child survives re-parented to pid 1). A stop can be undone by anyone allowed to signal the
    victim (a supervisor's SIGCONT): the victims are read again once `ready` holds (one running again withdraws the kill) and
    each right before its SIGKILL (one running again ends the signalling, `resumed`), and once the wait ends a process started
    since the first SIGSTOP in a victim's cgroup, as a child of a victim or of where its orphans go (an ancestor, pid 1), leaves
    the kill unconfirmed (`resumed`): a child forked in the moment between the last read and the signal survives it. One that
    stood in /proc while the victims were held stopped was forked in front of the stop, not since, and does not unconfirm."""
    t0 = time.monotonic()
    pinned, frozen, fds, hit = [], [], [], []
    errors = 0
    stop = select.poll()
    if wake_fd is not None:
        stop.register(wake_fd, select.POLLIN)
    def stopped() -> bool:
        try:
            return wake_fd is not None and bool(stop.poll(0))
        except OSError:  # the stop requests cannot be read (ENOMEM): read as one, so the signalling ends where it stands, unconfirmed
            return True
    since = _boot_ticks() - 1  # before any SIGSTOP: a process started from now on can be a child of a victim run again
    resumed = False
    try:
        for p in victims:
            if stopped():
                return KillResult(0, False, (time.monotonic() - t0) * 1000.0, (), errors)  # a stop request: no signal at all
            try:
                fd = pin_victim(p)
            except OSError:
                errors += 1
                continue
            if fd is not None:
                pinned.append((fd, p))
        for fd, p in pinned:
            if stopped():
                return KillResult(0, False, (time.monotonic() - t0) * 1000.0, (), errors)  # a stop request: no kill at all
            try:
                if not _same_program(p, _role_now(p.pid), set()):
                    continue  # another program since the pin: neither stopped nor killed
            except OSError:
                errors += 1
                continue
            pre = _switches(p.pid)  # before our SIGSTOP: a run after this read (a supervisor's SIGCONT) makes the stop ours
            was = _all_stopped(p.pid)  # stopped before (a job stopped in its shell): it stays stopped
            try:
                signal.pidfd_send_signal(fd, signal.SIGSTOP)
            except ProcessLookupError:
                continue
            except OSError:
                errors += 1
                continue
            frozen.append((fd, p, was, pre))
        deadline = time.monotonic() + STOP_WAIT_S
        # a victim that is still there and was not stopped (its pin or check failed, also for a role it changed and changed back)
        # would survive the kill the look approves for all of them: none is sent
        held = {p.pid for _fd, p, _was, _pre in frozen}
        if any(p.pid not in held and _still_there(p) for p in victims):
            return KillResult(0, False, (time.monotonic() - t0) * 1000.0, (), errors, False, 0.0, True, True)
        while frozen and not all(_all_stopped(p.pid) for _fd, p, _was, _pre in frozen):
            if stopped():
                return KillResult(0, False, (time.monotonic() - t0) * 1000.0, (), errors)
            if time.monotonic() >= deadline:
                return KillResult(0, False, (time.monotonic() - t0) * 1000.0, (), errors, False, 0.0, True, True)
            time.sleep(0.01)
        # what each has run so far, read again until two reads agree (the switch into the stop is counted once it is done)
        runs = {}
        for _fd, p, _was, _pre in frozen:
            seen, runs[p.pid] = None, _switches(p.pid)
            while runs[p.pid] != seen and time.monotonic() < deadline + STOP_WAIT_S:
                if stopped():
                    return KillResult(0, False, (time.monotonic() - t0) * 1000.0, (), errors)  # a stop request: no kill at all
                seen = runs[p.pid]
                time.sleep(0.005)
                runs[p.pid] = _switches(p.pid)
        # what stood in /proc while the victims were held stopped: the check after the signals reads it, so a child forked in
        # front of the stop (its start tick still rounds into the window) is not mistaken for one a victim started since
        present = _present_start_ticks()
        def ran(p: Proc) -> bool:
            now = _switches(p.pid)
            return not _all_stopped(p.pid) or (now is not None and now != runs[p.pid])  # one gone is no longer to signal
        if frozen and stopped():
            return KillResult(0, False, (time.monotonic() - t0) * 1000.0, (), errors)  # a stop during the last stop: no third look
        if frozen and ready is not None and not ready():
            return KillResult(0, False, (time.monotonic() - t0) * 1000.0, (), errors, False, 0.0, True)
        if any(ran(p) for _fd, p, _was, _pre in frozen):
            # one ran again while the look read them (and may have stopped again): what it did meanwhile (a fork, a chdir) is not in that look
            return KillResult(0, False, (time.monotonic() - t0) * 1000.0, (), errors, False, 0.0, True, True)
        changed = False
        interrupted = False  # a stop request ended the signalling: the victims after it got none, so the kill is not confirmed
        lead_ms = 0.0
        for fd, p, _was, _pre in frozen:
            if stopped():
                interrupted = True
                break  # a stop request: no further victim gets the signal
            if not _guards_hold(guards):
                changed = True
                break
            if ran(p):
                resumed = True  # it ran again: it may have forked a child no signal reaches, or changed what it is
                break
            try:
                if not _same_program(p, _role_now(p.pid), {q.pid for q in hit}):
                    changed = changed or _still_there(p)  # one still running is not killed and may go on: the kill is not confirmed
                    continue  # the pidfd follows the process across an exec: the program it runs now is not the one chosen
            except OSError:
                errors += 1
                continue
            if not _guards_hold(guards):
                changed = True  # an ancestor or the spared root changed while this victim was read: the tree it was chosen in is gone
                break
            # the last read before the signal: it ran again while its role or the guards were read (a SIGCONT), and what it did
            # meanwhile is in neither read
            if ran(p):
                resumed = True
                break
            if not _guards_hold(guards):
                changed = True  # an ancestor or the spared root changed while the victim was read: the signal is not authorized
                break
            # the victim is read last: what it has run is counted since its stop, so a run while the guards were read is seen here, and a
            # change of a guard during this read (an exit, an exec) stays and leaves the kill unconfirmed after the wait
            if ran(p):
                resumed = True
                break
            if stopped():
                interrupted = True
                break  # a stop request while the checks of this victim ran: it gets no signal either
            if not fds:
                lead_ms = (time.monotonic() - t0) * 1000.0
            try:
                signal.pidfd_send_signal(fd, signal.SIGKILL)
            except ProcessLookupError:
                continue
            except OSError:  # EPERM and the like: not an end of the process, counted as an error
                errors += 1
                continue
            fds.append(fd)
            hit.append(p)
        remaining = len(fds)
        woken = False
        if fds:
            try:
                poller = select.poll()
                for fd in fds:
                    poller.register(fd, select.POLLIN)
                if wake_fd is not None:
                    poller.register(wake_fd, select.POLLIN)  # a stop request ends the wait, the kill stays unconfirmed
                deadline = time.monotonic() + wait_s  # the full wait after the last signal, whatever the checks before it took
                while remaining and not woken and deadline - time.monotonic() > 0:
                    for fd, _ in poller.poll(max(1, int((deadline - time.monotonic()) * 1000))):
                        if fd == wake_fd:
                            woken = True
                            continue
                        poller.unregister(fd)
                        remaining -= 1
            except (OSError, OverflowError):
                pass  # the wait failed (ENOMEM, a wait too long for poll): the kill was sent, it is only not confirmed (remaining > 0)
            # an ancestor or the spared root that changed meanwhile (an exec from a trap once its child died) may run what
            # the victims would have: the kill is not confirmed
            changed = changed or not _guards_hold(guards)
            # a stop request ended the wait: the kill is not confirmed, and the stop is not delayed by a walk of /proc
            if woken:
                interrupted = True
            else:
                try:
                    resumed = resumed or _spawned_since(since, [p for _fd, p, _was, _pre in frozen], guards, present)
                except OSError:  # EMFILE and the like after the signals: the kill was sent, it is only not confirmed
                    resumed = True
    finally:
        killed = {p.pid for p in hit}
        for fd, p, was, pre in frozen:
            if p.pid in killed:
                continue
            # a supposedly pre-stopped victim that ran after the read in front of our SIGSTOP (a supervisor's SIGCONT
            # won that race) is stopped by our signal now: it is continued like the rest, its stopper has released it,
            # and a stop no one can attribute cannot be preserved; the same when the run before the signal cannot be
            # read (no switch counts)
            if not was or pre is None or _switches(p.pid) != pre:
                try:
                    signal.pidfd_send_signal(fd, signal.SIGCONT)
                except OSError:
                    pass  # gone, or not ours to continue: nothing else can be done for it
        for fd, _p in pinned:
            os.close(fd)
    return KillResult(len(fds), bool(fds) and remaining == 0 and errors == 0 and not changed and not resumed and not interrupted,
                      (time.monotonic() - t0) * 1000.0, tuple(hit), errors, changed, lead_ms, False, False, resumed)


# ---------------------------------------------------------------- system interface and loop

class System:
    """Everything that touches the system; tests replace it with a subclass."""

    def __init__(self) -> None:
        self.cache: dict = {}
        self.ticks = os.sysconf("SC_CLK_TCK")
        self.woken = threading.Event()
        # the same stop request for a wait on file descriptors (the confirmation of a kill): a byte in this pipe
        self.wake_r, self.wake_w = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)

    def now(self) -> float:
        return time.monotonic()

    def sleep(self, s: float) -> None:
        # a wait that a stop signal ends (wake), so a long pause does not outlast the stop timeout of the service manager
        self.woken.wait(s)

    def wake(self) -> None:
        self.woken.set()
        try:
            os.write(self.wake_w, b"x")
        except BlockingIOError:
            pass  # the pipe is full: a byte is already there

    def read_memory(self) -> tuple:
        return read_memory()

    def uptime(self) -> float:
        return read_uptime()

    def collect(self, cfg: SimpleNamespace, fresh: bool = False) -> tuple:
        return collect_procs(self.cache, self.now(), cfg, fresh)

    def rollup(self, pid: int) -> Optional[int]:
        """Pss_Anon + SwapPss of a process in KiB from its smaps_rollup, None when it cannot be read."""
        try:
            text = _read(f"/proc/{pid}/smaps_rollup")
        except OSError:
            return None
        return pss_anon_from_rollup(text)

    def kill(self, victims: list, wait_s: float, guards: tuple = (), ready: Optional[Callable[[], bool]] = None) -> KillResult:
        return kill_procs(victims, wait_s, self.wake_r, guards, ready)

    def describe(self, pid: int) -> tuple:
        return describe_proc(pid)

    def write(self, text: str) -> None:
        print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {text}", flush=True)

    def write_error(self, text: str) -> None:
        print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} memory-guard: {text}", file=sys.stderr, flush=True)

    def lock_memory(self) -> None:
        """mlockall: the guard itself must not be swapped out when it is needed most."""
        try:
            if ctypes.CDLL(None, use_errno=True).mlockall(1 | 2) != 0:
                self.write_error(f"mlockall failed (errno {ctypes.get_errno()}), running without the lock")
        except OSError as e:
            self.write_error(f"mlockall unavailable: {e}")


class State:
    def __init__(self) -> None:
        self.history = History()
        self.kills: list = []
        self.last_kill = float("-inf")
        self.hold_until = float("-inf")
        self.skipped_until: dict = {}
        self.quiet: dict = {}
        self.stopping = False  # SIGTERM or SIGINT arrived: no signal is sent any more, also from the step in flight

    def may_write(self, key: object, now_s: float, quiet_s: float) -> bool:
        if now_s - self.quiet.get(key, float("-inf")) < quiet_s:
            return False
        # keys past their quiet time are dropped, so a long run over changing trees keeps the table small
        for k in [k for k, t in self.quiet.items() if now_s - t >= quiet_s]:
            del self.quiet[k]
        self.quiet[key] = now_s
        return True


def _q(text: str) -> str:
    """A log field as a double-quoted, escaped token (backslash, quote, control and format characters and Unicode line separators escaped), so a process
    cannot forge fields in its own kill line by choosing its name, arguments or working directory."""
    out = []
    for ch in text:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif unicodedata.category(ch) in ("Cc", "Cf", "Zl", "Zp", "Cs"):
            # every control, format (bidi) and line or paragraph separator, not only the ASCII ones: a Unicode-aware reader
            # splits lines at NEL or U+2028, and a terminal acts on bidi controls; and every surrogate, which is how a path byte
            # that is no UTF-8 reads (surrogateescape) and would go out raw (0x9b is an 8-bit CSI) or fail to encode
            out.append(f"\\u{ord(ch):04x}" if ord(ch) <= 0xFFFF else f"\\U{ord(ch):08x}")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def tree_line(action: str, tree: Tree, reason: str, growth_kib: int, avail_mib: int, avail_pct: float, desc: tuple, extra: str = "") -> str:
    cwd, script = desc
    k = tree.root
    return (
        f"{action} pid={k.pid} ppid={k.ppid} name={_q(k.name)} cwd={_q(cwd)} cgroup={_q(k.cgroup)} mem_mib={tree.mem_kib // 1024} "
        f"growth_mib={growth_kib // 1024} threshold={reason} processes={len(tree.members)} avail_mib={avail_mib} "
        f"avail_percent={avail_pct:.1f}" + (f" script={_q(script)}" if script else "") + (f" {extra}" if extra else "")
    )


def describe_tree(tree: Tree, env: System) -> tuple:
    """(working directory, script) of the largest member; read before the signal, /proc/PID is gone after."""
    return env.describe(max(tree.members, key=lambda p: p.mem_kib).pid)


def step(cfg: SimpleNamespace, env: System, st: State, own_pid: int) -> str:
    """One evaluation; returns one of: outside_zone, zone, hold, interval, no_candidate, dry_run, limit, recovered, stopped, killed, no_kill."""
    now_s = env.now()
    # An expired backoff is dropped, so the table holds only victims still waited for (it stays bounded on a long run).
    for k in [k for k, until in st.skipped_until.items() if until <= now_s]:
        del st.skipped_until[k]
    avail_kib, anon_kib, swap_total_kib, swap_free_kib = env.read_memory()
    pct = available_percent(avail_kib, anon_kib)
    if pct >= cfg.zone_percent:
        st.history.clear()
        return "outside_zone"
    procs, _incomplete = env.collect(cfg)
    trees = proportional(build_trees(procs, cfg, own_pid), env, cfg)
    now_s = env.now()  # a scan can stall: the history, the throttles and the decision count from its end
    # and so does the pressure: the memory is read again after the scan, so a drop during it is acted on in this step
    avail_kib, anon_kib, swap_total_kib, swap_free_kib = env.read_memory()
    pct = available_percent(avail_kib, anon_kib)
    if pct >= cfg.zone_percent:
        # a reread out of the sampling zone resets the growth history like the first reading does
        st.history.clear()
        return "outside_zone"
    st.history.record(trees, now_s, cfg.growth_window_s, cfg.min_history_mib * 1024)
    if pct >= max(cfg.growth_threshold_percent, cfg.hard_threshold_percent):
        return "zone"
    if now_s < st.hold_until:
        return "hold"
    if now_s - st.last_kill < cfg.min_kill_interval_s:
        return "interval"
    eligible = [t for t in trees if not any(st.skipped_until.get((p.pid, p.start), 0.0) > now_s for p in t.members)]
    decision = pick_decision(eligible, pct, swap_free_percent(swap_total_kib, swap_free_kib), st.history, now_s, env.uptime(), env.ticks, cfg)
    if decision is None:
        # The cached identity of a process that moved into a session cgroup or changed its adj is no member: before giving up
        # under pressure, the processes are read again without the cache.
        # That scan can stall as well: the time, the memory and the history are taken again after it.
        procs, _incomplete = env.collect(cfg, fresh=True)
        trees = proportional(build_trees(procs, cfg, own_pid), env, cfg)
        now_s = env.now()
        avail_kib, anon_kib, swap_total_kib, swap_free_kib = env.read_memory()
        pct = available_percent(avail_kib, anon_kib)
        if pct >= cfg.zone_percent:
            st.history.clear()
            return "outside_zone"
        st.history.record(trees, now_s, cfg.growth_window_s, cfg.min_history_mib * 1024)
        eligible = [t for t in trees if not any(st.skipped_until.get((p.pid, p.start), 0.0) > now_s for p in t.members)]
        decision = pick_decision(eligible, pct, swap_free_percent(swap_total_kib, swap_free_kib), st.history, now_s, env.uptime(), env.ticks, cfg)
    if decision is None:
        if st.may_write("no-candidate", now_s, cfg.quiet_s):
            env.write(f"memory below threshold (available {pct:.1f} %), no candidate (earlyoom policy stays in force)")
        return "no_candidate"
    tree = decision.tree
    # The scan and the description can outlast a short drop or a change of the tree: right before the signal the memory is read
    # again, the processes are collected again and the decision is made again on both; a host that recovered, or a decision that no
    # longer names this tree, sends no signal. The victims, the log line and the throttles come from that second look.
    # The processes first, the memory last: a scan that stalls cannot leave the reading the signal rests on old.
    # The description (which can stall on a file probe) comes before the second scan, so no decision rests on sizes older than it. It
    # names the largest member of the first scan; when the second scan has another largest member, the line names none, rather than a
    # process that may no longer be in the tree.
    desc = describe_tree(tree, env)
    described = max(tree.members, key=lambda p: p.mem_kib).pid
    procs2, incomplete = env.collect(cfg, fresh=True)
    now2 = env.now()
    fresh = [t for t in proportional(build_trees(procs2, cfg, own_pid), env, cfg) if not any(st.skipped_until.get((p.pid, p.start), 0.0) > now2 for p in t.members)]
    same = next((t for t in fresh if t.key == tree.key), None)
    if same is None or max(same.members, key=lambda p: p.mem_kib).pid != described:
        desc = ("", "")
    avail_kib, anon_kib, swap_total_kib, swap_free_kib = env.read_memory()
    pct2 = available_percent(avail_kib, anon_kib)
    # The history is recorded again at the second look, which also drops the samples that left the growth window while the
    # description or the scans stalled, so a growth is judged over the window that ends now.
    if pct2 >= cfg.zone_percent:
        st.history.clear()
        env.write(f"RECHECK-NO-KILL memory read again before the signal: available {pct2:.1f} % (was {pct:.1f} %), "
                  "out of the sampling zone; no signal sent")
        return "recovered"
    st.history.record(fresh, now2, cfg.growth_window_s, cfg.min_history_mib * 1024)
    again = pick_decision(fresh, pct2, swap_free_percent(swap_total_kib, swap_free_kib), st.history, now2, env.uptime(), env.ticks, cfg)
    if again is None or again.tree.key != tree.key:
        env.write(f"RECHECK-NO-KILL memory and processes read again before the signal: available {pct2:.1f} % (was {pct:.1f} %), "
                  f"{'no candidate' if again is None else 'another candidate'}; no signal sent")
        return "recovered"
    tree = again.tree
    # The kill limit is judged only for a candidate the second look confirmed, so a stale one cannot start a hold.
    st.kills = [t for t in st.kills if now2 - t < cfg.kill_window_s]
    if not cfg.dry_run and len(st.kills) >= cfg.max_kills:
        st.hold_until = now2 + cfg.kill_window_s
        env.write(f"KILL-LIMIT {len(st.kills)} kills in {cfg.kill_window_s:g} s, no killing for {cfg.kill_window_s:g} s (earlyoom policy stays in force)")
        return "limit"
    avail_mib = avail_kib // 1024
    # A dry run reports what the live mode would do after the same second look, so the preview matches it.
    if cfg.dry_run:
        if st.may_write(tree.key, now2, cfg.quiet_s):
            env.write(tree_line("DRY-RUN-WOULD-KILL", tree, again.reason, again.growth_kib, avail_mib, pct2, desc))
            if cfg.once:
                others = [x for x in fresh if x.key != tree.key and x.mem_kib >= cfg.min_candidate_mib * 1024]
                for other in sorted(others, key=lambda x: -x.mem_kib)[:4]:
                    env.write(tree_line("DRY-RUN-OTHER-CANDIDATE", other, "-", 0, avail_mib, pct2, describe_tree(other, env)))
        return "dry_run"
    # A stop that arrived during the scans ends the step here: no signal after the service was asked to stop.
    if st.stopping:
        env.write("STOP-NO-KILL stop requested during the step; no signal sent")
        return "stopped"
    victims = kill_list(tree, cfg)
    signal_s = env.now()  # the throttles count from the signal, not from the end of the wait for its confirmation
    seen: dict = {}  # the look that approved the kill, for its log line
    def ready() -> bool:
        # a third look once the victims are pinned, which can take long on a large tree: the processes collected again, the history
        # recorded at that time (a sample that left the growth window during the pinning goes), the memory read last, the decision
        # made again on them. Every stage asks for a stop request (the SIGTERM of the service manager) before it starts, and the look
        # ends at the first one seen: the victims held stopped since the pinning are then continued at once, instead of staying frozen
        # while the look runs on (one blocking filesystem probe included) until the stop timeout kills the guard itself.
        def stop_pending() -> bool:
            if st.stopping:
                env.write("STOP-NO-KILL stop requested during the look after the pinning; no signal sent")
                return True
            return False
        if stop_pending():
            return False
        procs3, incomplete3 = env.collect(cfg, fresh=True)
        if stop_pending():
            return False
        trees3 = [t for t in proportional(build_trees(procs3, cfg, own_pid), env, cfg) if not any(st.skipped_until.get((p.pid, p.start), 0.0) > env.now() for p in t.members)]
        # the rollup pass over a large pinned tree can take long: no description of it once the stop arrived mid-pass
        if stop_pending():
            return False
        # the description of the tree as this look finds it (its largest member may be another one now), read before the pressure
        same = [t for t in trees3 if t.key == tree.key]
        desc3 = describe_tree(same[0], env) if same else desc
        if stop_pending():
            return False
        now3 = env.now()  # after the description, which can stall: a low sample that left the growth window meanwhile goes
        a3, n3, st3, sf3 = env.read_memory()
        if stop_pending():
            return False
        pct3 = available_percent(a3, n3)
        if pct3 >= cfg.zone_percent:
            st.history.clear()
        else:
            st.history.record(trees3, now3, cfg.growth_window_s, cfg.min_history_mib * 1024)
            third = pick_decision(trees3, pct3, swap_free_percent(st3, sf3), st.history, now3, env.uptime(), env.ticks, cfg)
            # the same tree with the same victims: a member that appeared during the pinning (a fork) would be left out of the
            # signals and the wait, one that went would be signalled for a tree it no longer is in; with the same entry and
            # files, so a victim whose relative entry now resolves elsewhere (a chdir) is judged again, and with the same role, so a victim
            # that changed it (and was neither pinned nor stopped for that) withdraws the kill rather than survive a confirmed one
            ident = lambda ps: {p._replace(mem_kib=0) for p in ps}
            if third is not None and third.tree.key == tree.key and ident(kill_list(third.tree, cfg)) == ident(victims):
                seen["look"] = (third, a3 // 1024, pct3, desc3)
                seen["incomplete"] = incomplete3  # a scan that hid a process cannot approve a confirmed kill
                return True
        env.write(f"RECHECK-NO-KILL memory read again after the victims were pinned: available {pct3:.1f} % (was {pct2:.1f} %); "
                  "no signal sent")
        return False
    guards = ancestors(tree.root, {q.pid: q for q in procs2})
    # the ancestors end at a process the scan did not read (a read error), not at pid 1: the orphans of a victim may go to it (a
    # subreaper) where no look for a child started since reaches, so the kill is not confirmed
    gap = (guards[-1] if guards else tree.root).ppid > 1
    spared = all(p.pid != tree.root.pid for p in victims)
    if spared:
        # a root shell spared (an interactive one) is read like an ancestor: a child it starts once its stopped child dies (a
        # SIGCHLD trap) leaves the kill unconfirmed, and a change of it ends the signalling
        guards = (tree.root,) + tuple(guards)
    w = env.kill(victims, cfg.kill_wait_s, guards, ready)
    if w.withdrawn:
        if w.unstopped:
            env.write(f"RECHECK-NO-KILL a victim did not stop within {STOP_WAIT_S:g} s, or ran again, for the look before the signal; "
                      "the victims were continued, no kill signal sent")
            return "recovered"
        if st.stopping:
            return "stopped"  # the look after the pinning saw the stop request (its STOP-NO-KILL line is written)
        return "recovered"
    if w.sent == 0 and st.stopping:
        env.write("STOP-NO-KILL stop requested while the victims were pinned; no signal sent")
        return "stopped"
    # the kill line records the look that approved the signal (the third one when it ran), not the one before the pinning
    last, mib, pct_now, desc_now = seen.get("look", (again, avail_mib, pct2, desc))
    line = lambda action, extra="": tree_line(action, last.tree, last.reason, last.growth_kib, mib, pct_now, desc_now, extra)
    if w.changed and w.sent == 0:
        env.write(line("NO-KILL-ROLE-CHANGED", "an ancestor of the tree or a victim changed before the signal"))
        return "no_kill"
    if w.sent == 0:
        env.write(line("NO-KILL-SIGNAL-FAILED", f"errors={w.errors}") if w.errors else line("NO-KILL-PROCESS-GONE"))
        return "no_kill"
    killed_s = signal_s + w.lead_ms / 1000.0  # the first signal, after the pinning and checks that preceded it
    st.last_kill = killed_s
    st.kills.append(killed_s)
    # A spared root may start a replacement any time after its child died (a SIGCHLD trap that sleeps first): no wait shows that
    # it will not, so a kill that spared one is not confirmed. Nor is one a scan hid a process from (EACCES, EIO): the hidden
    # one may be a live member of the tree, so the batch cannot claim every victim is gone.
    hidden = incomplete + seen.get("incomplete", 0)
    if w.confirmed and not spared and not gap and hidden == 0:
        env.write(line("KILLED-CONFIRMED", f"signals={w.sent} after_ms={w.ms:.0f}"))
    else:
        for p in w.victims:
            st.skipped_until[(p.pid, p.start)] = killed_s + cfg.unconfirmed_backoff_s
        env.write(line("KILLED-NOT-CONFIRMED", f"signals={w.sent} waited_ms={w.ms:.0f}" + (f" errors={w.errors}" if w.errors else "")
                       + (" role_changed=1" if w.changed else "") + (" resumed=1" if w.resumed else "") + (" spared_root=1" if spared else "") + (" ancestry_gap=1" if gap else "")
                       + (f" incomplete_scan={hidden}" if hidden else "")))
    return "killed"


def loop(cfg: SimpleNamespace, env: System, st: State, own_pid: int, max_steps: Optional[int] = None) -> int:
    """The loop: evaluate, sleep, repeat; SIGTERM and SIGINT end it with exit 0 (a clean stop). Test loops with a
    step bound install no signal handlers."""
    previous = stop_handlers(env, st) if max_steps is None else []
    try:
        errors, last_error, steps = 0, float("-inf"), 0
        while (max_steps is None or steps < max_steps) and not st.stopping:
            steps += 1
            pause = cfg.interval_s
            try:
                if step(cfg, env, st, own_pid) in ("killed", "no_kill"):
                    pause = cfg.pause_after_kill_s
                errors = 0
            except Exception as e:  # the loop survives a read error; a lasting failure ends with exit code 3
                errors += 1
                if env.now() - last_error >= cfg.quiet_s:
                    last_error = env.now()
                    env.write_error(f"step error ({errors} in a row): {type(e).__name__}: {e}")
                if errors >= cfg.max_consecutive_errors:
                    env.write_error(f"{errors} errors in a row, giving up with exit code 3")
                    return 3
            if not st.stopping:
                env.sleep(pause)
    finally:
        for sig, handler in previous:
            signal.signal(sig, handler)
    return 0


def stop_handlers(env: System, st: State) -> list:
    """SIGTERM and SIGINT request a stop (st.stopping, a wake of a wait) instead of ending the process at once, so a kill under
    way continues the victims it stopped; the handlers they replace, for putting back."""
    def on_stop(signum, frame):
        st.stopping = True
        env.wake()
    return [(sig, signal.signal(sig, on_stop)) for sig in (signal.SIGINT, signal.SIGTERM)]


def platform_problem() -> Optional[str]:
    """None when this machine can run the guard; a readable message where it cannot (Linux, cgroup v2, pidfd)."""
    if sys.platform != "linux":
        return "needs Linux with cgroup v2 and pidfd; this platform is not Linux, nothing is watched and nothing is signaled"
    try:
        with open("/proc/self/cgroup", "rb") as f:
            body = f.read().decode("utf-8", "replace")
    except OSError:
        return "needs Linux with cgroup v2 and pidfd; /proc is not readable here, nothing is watched and nothing is signaled"
    if not any(line.startswith("0::") for line in body.splitlines()):
        return "needs Linux with cgroup v2 and pidfd; no unified hierarchy (no 0:: line in /proc/self/cgroup), nothing is watched and nothing is signaled"
    try:
        os.close(os.pidfd_open(os.getpid()))
    except (AttributeError, OSError) as e:
        return f"needs Linux with cgroup v2 and pidfd; this kernel or Python cannot open a pidfd ({e}), nothing is watched and nothing is signaled"
    return None


# ---------------------------------------------------------------- command line

NUMERIC_FLAGS = [
    ("--growth-threshold-percent", "growth_threshold_percent", float),
    ("--hard-threshold-percent", "hard_threshold_percent", float),
    ("--zone-percent", "zone_percent", float),
    ("--growth-mib", "growth_mib", int),
    ("--growth-window-s", "growth_window_s", float),
    ("--swap-free-max-percent", "swap_free_max_percent", float),
    ("--min-candidate-mib", "min_candidate_mib", int),
    ("--min-shell-mib", "min_shell_mib", int),
    ("--min-history-mib", "min_history_mib", int),
    ("--min-history-s", "min_history_s", float),
    ("--min-status-read-mib", "min_status_read_mib", int),
    ("--min-status-read-vsize-mib", "min_status_read_vsize_mib", int),
    ("--session-adj-min", "session_adj_min", int),
    ("--cache-ttl-s", "cache_ttl_s", float),
    ("--quiet-s", "quiet_s", float),
    ("--unconfirmed-backoff-s", "unconfirmed_backoff_s", float),
    ("--interval-s", "interval_s", float),
    ("--pause-after-kill-s", "pause_after_kill_s", float),
    ("--min-kill-interval-s", "min_kill_interval_s", float),
    ("--max-kills", "max_kills", int),
    ("--kill-window-s", "kill_window_s", float),
    ("--kill-wait-s", "kill_wait_s", float),
    ("--max-consecutive-errors", "max_consecutive_errors", int),
]


def parse_args(argv: list) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="memory-guard: kills the grown session work tree before earlyoom does")
    parser.add_argument("--config", help="JSON configuration file for machine-dependent values (session cgroups, protected names, thresholds, minimum candidate size)")
    parser.add_argument("--dry-run", action="store_true", help="print what the guard would do, no signals")
    parser.add_argument("--once", action="store_true", help="one evaluation and exit (exit 1 on a read error)")
    for flag, dest, kind in NUMERIC_FLAGS:
        parser.add_argument(flag, dest=dest, type=kind, default=None, help=f"command-line override of the configuration key {dest}")
    return parser.parse_args(argv)


def build_config(args: argparse.Namespace) -> tuple:
    """(config, warnings): defaults, then the --config document, then the command line."""
    merged = {**DEFAULT_CONFIG, **RUNTIME_DEFAULTS}
    if args.config:
        try:
            with open(args.config, "rb") as f:
                doc = json.load(f)
        except OSError as e:
            raise ConfigError(f"the configuration file {args.config} cannot be read: {e}")
        except UnicodeDecodeError as e:
            raise ConfigError(f"the configuration file {args.config} is not valid UTF-8 ({e.reason})")
        except json.JSONDecodeError as e:
            raise ConfigError(f"the configuration file {args.config} is not valid JSON: {e}")
        valid, warnings = config_from_document(doc, args.config)
        merged.update(valid)
    else:
        warnings = []
    for _, dest, kind in NUMERIC_FLAGS:
        value = getattr(args, dest)
        if value is not None:
            kind_name = "int" if kind is int else "num"
            numeric = {k: (t, m) for k, t, m in NUMERIC_KEYS}
            _check_number(dest, value, kind_name, numeric[dest][1])
            merged[dest] = value
    # the sampling zone holds both thresholds: above it nothing is collected, so a threshold above it would never be reached
    if merged["zone_percent"] < max(merged["growth_threshold_percent"], merged["hard_threshold_percent"]):
        raise ConfigError(f"zone_percent ({merged['zone_percent']:g}) must be at least growth_threshold_percent "
                          f"({merged['growth_threshold_percent']:g}) and hard_threshold_percent ({merged['hard_threshold_percent']:g})")
    ns = SimpleNamespace(**merged)
    ns.dry_run = args.dry_run
    ns.once = args.once
    ns.protected_names_re = re.compile(merged["protected_names"])
    ns.session_main_names_re = re.compile(merged["session_main_names"])
    return ns, warnings


def start_line(cfg: SimpleNamespace, pid: int) -> str:
    mode = "once" if cfg.once else "loop"
    return (f"start pid={pid} growth={cfg.growth_threshold_percent:g} hard={cfg.hard_threshold_percent:g} zone={cfg.zone_percent:g} "
            f"min_candidate_mib={cfg.min_candidate_mib} interval_s={cfg.interval_s:g} mode={mode}{' dry-run' if cfg.dry_run else ''}")


def main(argv: list, system: Optional[System] = None) -> int:
    args = parse_args(argv)
    try:
        cfg, warnings = build_config(args)
    except ConfigError as e:
        print(f"memory-guard: {e}", file=sys.stderr, flush=True)
        return 2
    for w in warnings:
        print(f"memory-guard: WARNING {w}", file=sys.stderr, flush=True)
    problem = platform_problem()
    if problem:
        print(f"memory-guard: {problem}", file=sys.stderr, flush=True)
        return 2
    env = system or System()
    env.write(start_line(cfg, os.getpid()))
    st = State()
    if cfg.once:
        # a stop during the one evaluation ends it like one in the loop: the victims stopped so far are continued
        previous = stop_handlers(env, st)
        try:
            result = step(cfg, env, st, os.getpid())
        except Exception as e:
            env.write_error(f"read error: {type(e).__name__}: {e}")
            return 1
        finally:
            for sig, handler in previous:
                signal.signal(sig, handler)
        env.write(f"result={result}")
        return 0
    env.lock_memory()
    return loop(cfg, env, st, os.getpid())


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

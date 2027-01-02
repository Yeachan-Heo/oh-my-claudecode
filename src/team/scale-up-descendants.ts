import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import { isAgent } from './git-agents.js';
import { isValidStrictProcessStartIdentity } from './team-owner-epoch.js';

/** PF_EXITING in the flags of /proc/<pid>/stat: the kernel sets it before it drops the environment, and the state follows later. */
const PROCESS_EXITING_FLAG = 0x4;

interface LinuxProcStat {
  state: string; ppid: number; pgid: number; session: number; tty: number; startTicks: number; exiting: boolean;
}

/** The stat of a process. While its first thread has ended and another one still runs, it has the state of that one. */
export function readLinuxProcStat(pid: number): LinuxProcStat | null {
  const stat = readLinuxStatFile(`/proc/${pid}/stat`);
  if (!stat?.exiting) return stat;
  const thread = runningLinuxThread(pid);
  return thread ? { ...stat, state: thread.state, exiting: false } : stat;
}

/** A running thread of a process whose first thread has ended. Such a process looks like a zombie but can still do work. */
function runningLinuxThread(pid: number): { tid: number; state: string } | null {
  const seen = new Set([String(pid)]);
  for (;;) {
    let threads: string[];
    try {
      threads = readdirSync(`/proc/${pid}/task`).filter((tid) => !seen.has(tid));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') return null;
      throw error;
    }
    // A thread can start another one and end before it is read, so only a list without a new thread ends the search.
    if (threads.length === 0) return null;
    for (const tid of threads) {
      seen.add(tid);
      const stat = readLinuxStatFile(`/proc/${pid}/task/${tid}/stat`);
      if (stat && !stat.exiting) return { tid: Number(tid), state: stat.state };
    }
  }
}

/** The path of a /proc file of a process. The first thread of a process loses its directory, environment and command line when it ends. */
export function linuxProcPath(pid: number, file: 'cwd' | 'environ' | 'cmdline' | 'comm' | 'fd' | 'fdinfo'): string {
  const thread = readLinuxStatFile(`/proc/${pid}/stat`)?.exiting ? runningLinuxThread(pid) : null;
  return thread ? `/proc/${pid}/task/${thread.tid}/${file}` : `/proc/${pid}/${file}`;
}

function readLinuxStatFile(path: string): LinuxProcStat | null {
  const stat = (() => {
    try {
      return readFileSync(path, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') return null;
      throw error;
    }
  })();
  if (stat === null) return null;
  const close = stat.lastIndexOf(')');
  if (close < 0) throw new Error('invalid_linux_proc_stat');
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const state = fields[0] ?? '';
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const session = Number(fields[3]);
  const tty = Number(fields[4]);
  const startTicks = Number(fields[19]);
  if (!state || !Number.isInteger(ppid) || !Number.isInteger(pgid) || !Number.isInteger(session) || !Number.isInteger(tty) || !Number.isFinite(startTicks)) {
    throw new Error('invalid_linux_proc_stat');
  }
  const exiting = state === 'Z' || state === 'X' || (Number(fields[6]) & PROCESS_EXITING_FLAG) !== 0;
  return { state, ppid, pgid, session, tty, startTicks, exiting };
}

/** The process groups of a scaling operation with that of this process, which its Git and hook children stay in. */
export function withCurrentProcessGroup(groups: number[] = []): { process_groups?: number[] } {
  if (process.platform !== 'linux') return groups.length > 0 ? { process_groups: groups } : {};
  try {
    const pgid = readLinuxProcStat(process.pid)?.pgid;
    if (pgid !== undefined && pgid > 0) return { process_groups: uniquePids([...groups, pgid]) };
  } catch {
    // Without its group the operation is still recognized by the marker.
  }
  return groups.length > 0 ? { process_groups: groups } : {};
}

/** The workspace roots a scaling operation's Git and hooks work in, used to recognize a hook that started a new session. */
export function withOperationRoots(roots: ReadonlyArray<string | undefined>): { operation_roots?: string[] } {
  const unique = Array.from(new Set(roots.filter((root): root is string => typeof root === 'string' && root.length > 0)));
  return unique.length > 0 ? { operation_roots: unique } : {};
}

export function uniquePids(pids: number[]): number[] {
  return Array.from(new Set(pids)).sort((a, b) => a - b);
}

/** Environment entry a scale-up or scale-down operation puts on its process and that Git/hook descendants inherit. */
export const SCALE_UP_DESCENDANT_ENV_KEY = 'OMC_TEAM_SCALE_UP_OPERATION';

/** Names the team instance of a runtime that the MCP server started, so a forced shutdown can recognize it as the owner. */
export const RESIDENT_RUNTIME_INSTANCE_ENV_KEY = 'OMC_TEAM_RUNTIME_INSTANCE_ID';

let descendantMarkerTurn: Promise<unknown> = Promise.resolve();

/**
 * Runs one scale-up or scale-down at a time in this process. The marker is set in the process environment so
 * that every child inherits it, and per-team locks do not keep another team's operation from replacing it.
 */
export function withDescendantMarkerTurn<T>(operation: () => Promise<T>): Promise<T> {
  const turn = descendantMarkerTurn.then(operation);
  descendantMarkerTurn = turn.catch(() => undefined);
  return turn;
}

/** How often a process scan is repeated when processes exit while it runs (see inspectScaleUpDescendants). */
export const PROC_SCAN_PASSES = 5;

/** Which scaling fence the inspected descendants belong to. */
export type ScaleOperationKind = 'scale_up' | 'scale_down';

export type ScaleUpDescendantState =
  | { status: 'stopped' }
  | { status: 'alive'; pids: number[] }
  | { status: 'unknown'; reason: string; pids?: number[] };

/**
 * Whether the process runs under this user, also as the real user of a setuid program. The owner of the files in
 * /proc/<pid> does not tell: they belong to root once a process has turned off core dumps. A process that is gone
 * proves nothing about its user, and it may have left a child behind.
 */
export function linuxProcUser(pid: number): 'current' | 'other' | 'gone' | 'unknown' {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid === undefined) return 'unknown';
  try {
    const uids = /^Uid:\s+(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    if (uids === undefined) return 'unknown';
    return uids.trim().split(/\s+/).includes(String(uid)) ? 'current' : 'other';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'unknown';
  }
}

export function linuxProcCwd(pid: number): string | null {
  try {
    return readlinkSync(linuxProcPath(pid, 'cwd'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return null;
    throw error;
  }
}

/**
 * Whether the process `pid`, the parent of a session leader, opened the terminal `tty` of that session: it then holds the other end. A
 * parent that only adopted the leader, such as init or a subreaper, does not. One whose files this user cannot read, such as
 * sshd or login, counts as the one that opened it.
 */
function opensTerminal(pid: number, tty: number): boolean {
  if (pid <= 1) return pid === 0; // PID 0 stands for a parent outside this container.
  const gone = (error: unknown): boolean => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
  const index = (tty & 0xff) | ((tty >>> 12) & 0xfff00);
  let files: string[];
  try {
    if (readFileSync(linuxProcPath(pid, 'comm'), 'utf8').trim() === 'systemd') return false;
    files = readdirSync(linuxProcPath(pid, 'fd'));
  } catch (error) {
    if (gone(error)) return false;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') return true;
    throw error;
  }
  return files.some((file) => {
    try {
      if (!/\/ptmx$/.test(readlinkSync(`${linuxProcPath(pid, 'fd')}/${file}`))) return false;
      const found = /^tty-index:\s*(\d+)$/m.exec(readFileSync(`${linuxProcPath(pid, 'fdinfo')}/${file}`, 'utf8'));
      return !found || Number(found[1]) === index;
    } catch (error) {
      if (gone(error)) return false;
      throw error;
    }
  });
}

/** The nearest of the process and its living ancestors that has a terminal. The search ends at the inspector, which can be the subreaper that adopted it. */
function nearestWithTerminal(pid: number): LinuxProcStat | null {
  let current = pid;
  while (current > 1 && current !== process.pid) {
    const stat = readLinuxProcStat(current);
    if (!stat || stat.tty !== 0) return stat;
    current = stat.ppid;
  }
  return null;
}

/** Whether the process or one of its living ancestors has a terminal: a shell, a tmux pane, or a program one of them started. */
export function belongsToTerminal(pid: number): boolean {
  return nearestWithTerminal(pid) !== null;
}

/**
 * Whether that terminal is open: the program that opened it is still the parent of its session leader. A hook that outlived
 * its operation can have taken a terminal of its own, but its session leader is an orphan or gone.
 */
function belongsToOpenTerminal(pid: number): boolean {
  const stat = nearestWithTerminal(pid);
  const leader = stat && readLinuxProcStat(stat.session);
  return leader !== null && opensTerminal(leader.ppid, leader.tty);
}

export function normalizeProcessRoots(roots: readonly string[]): string[] {
  return Array.from(new Set(roots.map((root) => {
    const resolved = resolve(root);
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  })));
}

export function pathIsWithinRoot(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Inspect surviving descendants of a scaling operation by the token it inherited in
 * its environment. A killed scaling process leaves its Git and hook children
 * reparented, so PID identity alone cannot prove the operation finished. Linux is
 * the only platform where /proc exposes another process's environment block; other
 * platforms return unknown (never a guessed kill on command-line evidence).
 *
 * A hook can clear its environment (`env -i`) but stays in the process group of the operation. A process in one of
 * `processGroups` that started after the operation is therefore unknown without the marker, not stopped. Its parent
 * does not tell more: a subreaper, also one in the same session, adopts the orphans below it. The inspecting
 * process can be that subreaper, so its children count too. Only its parents, which wait for it, are ruled out.
 *
 * A hook can also start a new session (`setsid`), leaving both the marker and the recorded groups. A process that
 * starts such a session and works in one of `processRoots` or a team worktree is unknown while it started after
 * the operation; unrelated processes and older ones stay ruled out so cleanup still finishes.
 *
 * An agent that Git or a hook started, such as a credential cache, serves other repositories too and is not waited for.
 *
 * A process can fork a child after the PID list is read and exit before it is inspected, so the child is in
 * no list. A scan that meets such an exit is repeated. A repeat skips the processes that an earlier scan ruled
 * out: it then takes so little time that a busy machine, where some process always exits, still gets an answer.
 */
export function inspectScaleUpDescendants(
  marker: string,
  operationStartedAt?: string,
  operationPid?: number,
  kind: ScaleOperationKind = 'scale_up',
  processGroups: readonly number[] = [],
  processRoots: readonly string[] = [],
): ScaleUpDescendantState {
  if (process.platform !== 'linux') {
    return { status: 'unknown', reason: `${kind}_descendants_unverifiable:${process.platform}` };
  }
  if (startIdentityProvesReboot(operationStartedAt ?? '')) return { status: 'stopped' };
  if (!marker || /[\u0000-\u001f\u007f]/.test(marker)) {
    return { status: 'unknown', reason: `${kind}_descendant_marker_invalid` };
  }
  const startedTicksMatch = /^linux:(?:[^:]+:)?([1-9]\d*)$/.exec(operationStartedAt ?? '');
  const minTicks = startedTicksMatch ? Number(startedTicksMatch[1]) : undefined;
  const expected = `${SCALE_UP_DESCENDANT_ENV_KEY}=${marker}`;
  const roots = normalizeProcessRoots(processRoots);
  const unrelated = new Set<number>();
  const pendingUnknown = new Map<number, string>();
  for (let pass = 0; pass < PROC_SCAN_PASSES; pass += 1) {
    const state = scanScaleUpDescendants(expected, minTicks, operationPid, unrelated, processGroups, roots, pendingUnknown);
    if (state !== null) return state;
  }
  const pendingPids = uniquePids(Array.from(pendingUnknown.keys()));
  if (pendingPids.length > 0) {
    return {
      status: 'unknown',
      pids: pendingPids,
      reason: pendingUnknown.get(pendingPids[0]!) ?? 'proc_cwd_unreadable',
    };
  }
  return { status: 'unknown', reason: 'proc_entries_changing' };
}

/** The parents of the process, nearest first, without init. Undefined when one of them exits meanwhile. Throws when one cannot be read. */
export function linuxAncestors(pid: number): number[] | undefined {
  const ancestors: number[] = [];
  for (let at = pid; ;) {
    const stat = readLinuxProcStat(at);
    if (!stat) return undefined;
    // A PID can be reused while the parents are read, so a circle ends the walk too.
    if (stat.ppid <= 1 || ancestors.includes(stat.ppid)) return ancestors;
    ancestors.push(stat.ppid);
    at = stat.ppid;
  }
}

/** Whether the process is a known agent. One that cannot be read is not. */
function isAgentProcess(pid: number): boolean {
  try {
    return isAgent(readFileSync(linuxProcPath(pid, 'cmdline'), 'utf8').split('\0'));
  } catch {
    return false;
  }
}

/** One scan; null when a process that may have left a child behind exited during it. Adds the processes it rules out to `unrelated`. */
function scanScaleUpDescendants(
  expected: string,
  minTicks: number | undefined,
  operationPid: number | undefined,
  unrelated: Set<number>,
  processGroups: readonly number[],
  processRoots: readonly string[],
  pendingUnknown: Map<number, string>,
): ScaleUpDescendantState | null {
  pendingUnknown.clear();
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return { status: 'unknown', reason: 'proc_unreadable' };
  }
  let exited = false;
  const alive: number[] = [];
  // One unreadable process must not hide a descendant that is known to be alive.
  const unknown: Array<{ pid: number; reason: string }> = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    // The shutdown process and the scaling process itself are not descendants to wait for.
    if (pid <= 1 || pid === process.pid || pid === operationPid || unrelated.has(pid)) continue;
    let stat: ReturnType<typeof readLinuxProcStat>;
    try {
      stat = readLinuxProcStat(pid);
    } catch {
      const user = linuxProcUser(pid);
      if (user === 'gone') exited = true;
      else if (user !== 'other') unknown.push({ pid, reason: `proc_stat_unreadable:${pid}` });
      continue;
    }
    if (!stat || stat.exiting) {
      exited = true;
      // An exiting process cannot fork again, so its exit is settled once.
      if (stat) unrelated.add(pid);
      continue;
    }
    // A resumed operation keeps its marker under a newer process, so a child of the earlier attempt can
    // be older than the recorded process. It counts when its marker is readable; an older process that
    // cannot be read is not held against the operation.
    const olderThanOperation = minTicks !== undefined && stat.startTicks < minTicks;
    let raw: string;
    try {
      raw = readFileSync(linuxProcPath(pid, 'environ'), 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') {
        exited = true;
        continue;
      }
      if (olderThanOperation) {
        unrelated.add(pid);
        continue;
      }
      // A process exiting between the stat and environ reads can make its
      // proc entry unreadable; only a still-living unreadable process is unknown.
      // The user is read first, so the recheck also shows whether it is the user of this process.
      const user = linuxProcUser(pid);
      let recheck: ReturnType<typeof readLinuxProcStat>;
      try {
        recheck = readLinuxProcStat(pid);
      } catch {
        unknown.push({ pid, reason: `proc_stat_recheck_unreadable:${pid}` });
        continue;
      }
      if (user === 'gone' || !recheck || recheck.exiting || recheck.startTicks !== stat.startTicks) {
        exited = true;
        continue;
      }
      if (user === 'other') {
        unrelated.add(pid);
        continue;
      }
      unknown.push({ pid, reason: `proc_environ_unreadable:${pid}` });
      continue;
    }
    if (raw.split('\0').includes(expected)) {
      alive.push(pid);
      continue;
    }
    // The environment of a process that exits during the read is empty, so only a process that still runs is ruled out.
    let current: ReturnType<typeof readLinuxProcStat>;
    try {
      current = readLinuxProcStat(pid);
    } catch {
      unknown.push({ pid, reason: `proc_stat_recheck_unreadable:${pid}` });
      continue;
    }
    if (!current || current.exiting || current.startTicks !== stat.startTicks) {
      exited = true;
      continue;
    }
    if (olderThanOperation) {
      unrelated.add(pid);
      continue;
    }
    if (processGroups.includes(current.pgid)) {
      // It is read again in a repeated scan, because its parent may have exited by then.
      // The inspector is also a possible subreaper, so its own children count; only its parents wait for it.
      try {
        const inspectorAncestors = linuxAncestors(process.pid);
        if (!inspectorAncestors) exited = true;
        else if (inspectorAncestors.includes(pid)) unrelated.add(pid);
        else unknown.push({ pid, reason: `proc_unmarked_in_operation_group:${pid}` });
      } catch {
        unknown.push({ pid, reason: `proc_parent_unreadable:${pid}` });
      }
      continue;
    }
    // A hook that cleared its environment and called setsid left both the marker and the recorded groups. It still
    // works in a root of this operation, in a session of its own, without an open terminal. A session whose leader has
    // exited counts too. Everything else is unrelated, so cleanup can finish while terminals are open in the repository.
    let cwd: string | null;
    try {
      cwd = linuxProcCwd(pid);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const denied = code === 'EACCES' || code === 'EPERM';
      let recheck: ReturnType<typeof readLinuxProcStat> | undefined;
      try {
        recheck = readLinuxProcStat(pid);
      } catch {
        recheck = undefined;
      }
      if (recheck === undefined) {
        pendingUnknown.set(pid, `proc_stat_recheck_unreadable:${pid}`);
        continue;
      }
      if (!recheck || recheck.exiting || recheck.startTicks !== stat.startTicks) {
        exited = true;
        continue;
      }
      const owner = linuxProcUser(pid);
      if (owner === 'gone') {
        exited = true;
        continue;
      }
      if (owner === 'other') {
        unrelated.add(pid);
        continue;
      }
      if (owner === 'unknown') {
        pendingUnknown.set(pid, `proc_cwd_unreadable:${pid}`);
        continue;
      }
      let terminal: boolean;
      try {
        terminal = belongsToOpenTerminal(pid);
      } catch {
        pendingUnknown.set(pid, `proc_parent_unreadable:${pid}`);
        continue;
      }
      if (terminal) {
        unrelated.add(pid);
        continue;
      }
      if (denied) {
        // A permanently denied cwd of this user is unrelated when nothing readable ties it to the operation.
        // An empty environment may be an exec race or a hook that cleared it, so it stays inconclusive.
        if (raw === '') {
          pendingUnknown.set(pid, `proc_cwd_denied:${pid}`);
          continue;
        }
        unrelated.add(pid);
        continue;
      }
      // Any other failure on a live own-user process in a session of its own without a terminal is inconclusive.
      let ownSession: boolean;
      try {
        ownSession = recheck.session === pid || readLinuxProcStat(recheck.session) === null;
      } catch {
        pendingUnknown.set(pid, `proc_parent_unreadable:${pid}`);
        continue;
      }
      if (ownSession) {
        pendingUnknown.set(pid, `proc_cwd_unreadable:${pid}`);
        continue;
      }
      unrelated.add(pid);
      continue;
    }
    if (cwd === null) {
      exited = true;
      continue;
    }
    let cwdMatchesRoot = false;
    let ownSession = false;
    let terminal = false;
    try {
      cwdMatchesRoot = processRoots.some((root) => pathIsWithinRoot(cwd, root));
      ownSession = current.session === pid || readLinuxProcStat(current.session) === null;
      terminal = belongsToOpenTerminal(pid);
    } catch {
      unknown.push({ pid, reason: `proc_parent_unreadable:${pid}` });
      continue;
    }
    if (cwdMatchesRoot && ownSession && !terminal) {
      unknown.push({ pid, reason: `proc_unmarked_in_operation_root:${pid}` });
      continue;
    }
    unrelated.add(pid);
  }
  const working = alive.filter((pid) => !isAgentProcess(pid));
  if (working.length > 0) return { status: 'alive', pids: uniquePids(working) };
  for (const pid of Array.from(pendingUnknown.keys())) if (isAgentProcess(pid)) pendingUnknown.delete(pid);
  const unclear = unknown.filter(({ pid }) => !isAgentProcess(pid));
  if (unclear.length > 0) {
    for (const [pid, reason] of pendingUnknown) unclear.push({ pid, reason });
    return { status: 'unknown', pids: uniquePids(unclear.map(({ pid }) => pid)), reason: unclear[0]!.reason };
  }
  if (pendingUnknown.size > 0) return null;
  return exited ? null : { status: 'stopped' };
}

export function readLinuxBootId(): string | null {
  try {
    const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bootId) ? bootId : null;
  } catch {
    return null;
  }
}

/** True only when a strict Linux start identity carries a different boot id than the running kernel. */
export function startIdentityProvesReboot(processStartedAt: string): boolean {
  if (process.platform !== 'linux' || !isValidStrictProcessStartIdentity(processStartedAt, 'linux')) return false;
  const match = /^linux:([^:]+):([1-9]\d*)$/.exec(processStartedAt);
  const bootId = readLinuxBootId();
  return match !== null && bootId !== null && match[1] !== bootId;
}

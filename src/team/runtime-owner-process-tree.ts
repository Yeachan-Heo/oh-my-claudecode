import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

import { captureOwnedProcessGroup, terminateOwnedProcessGroup } from '../platform/process-utils.js';
import {
  RESIDENT_RUNTIME_INSTANCE_ENV_KEY, belongsToTerminal, linuxAncestors,
  normalizeProcessRoots, pathIsWithinRoot, readLinuxBootId, readLinuxProcStat, uniquePids,
} from './scale-up-descendants.js';
import { currentProcessStartIdentity, isProcessIdentityDead, isValidProcessStartIdentity, isValidStrictProcessStartIdentity, observeProcessIdentity } from './team-owner-epoch.js';
import {
  ownerTeamTreePaths,
  readWindowsOwnerTree,
  runWindowsOwnerTreeTermination,
  windowsOwnerStartTicks,
  windowsOwnerTreeTerminationScript,
} from './runtime-owner-process-tree-windows.js';

export { ownerTeamTreePaths, windowsOwnerTreeTerminationScript };

interface OwnerGroupMember {
  pid: number;
  session: number;
  startTicks: number;
  /** Present on a Git hook that left the owner's session; holds the environment marker it was fenced by. */
  hookMarker?: string;
}

type OwnerGroupInspection =
  | { status: 'stopped' }
  | { status: 'alive'; members: OwnerGroupMember[] }
  | { status: 'unknown' };

interface FencedOwnerHookContext {
  marker: string;
  ownerStartTicks: number;
  teamRoots: readonly string[];
}

type DetailedOwnerGroupState =
  | { status: 'stopped' }
  | { status: 'unknown'; pids?: number[] }
  | { status: 'ours-running'; pids: number[]; leaderAlive: boolean; members: OwnerGroupMember[]; pidReused?: boolean };

/**
 * The detached owner has a single source of truth for whether its process group is gone,
 * still ours and running, or cannot be proven either way. `stopped` authorizes continuing
 * cleanup without sending a signal; `ours-running` authorizes stopping our own group;
 * `unknown` must fail closed (and names any processes that remain unproven).
 */
export type ServiceOwnerGroupState =
  | { status: 'stopped' }
  | { status: 'ours-running'; pids: number[]; leaderAlive: boolean }
  | { status: 'unknown'; pids?: number[] };

function isProcessGroupConfirmedEmpty(groupId: number): boolean {
  try {
    process.kill(-groupId, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}


/**
 * Whether an unreadable /proc/<pid>/stat entry belongs to this user. A foreign entry cannot be a hook this owner
 * left in its session, and a denied status read (hidepid) also identifies another user's entry. A missing entry
 * means the process exited; any other read error stays inconclusive.
 */
function linuxProcEntryOwner(pid: number): 'current' | 'other' | 'gone' | 'unknown' {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid === undefined) return 'unknown';
  try {
    const uids = /^Uid:\s+(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    if (uids === undefined) return 'unknown';
    return uids.trim().split(/\s+/).includes(String(uid)) ? 'current' : 'other';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return 'gone';
    if (code === 'EACCES' || code === 'EPERM') return 'other';
    return 'unknown';
  }
}

/** Passes after the first are short. A member would have to exit behind each of them to stay unseen. */
const OWNER_SCAN_PASSES = 25;

/** PIDs of this process and its ancestors; never a hook left behind by the owner. */
function inspectorProcessPids(): Set<number> {
  const pids = new Set<number>([process.pid]);
  try {
    for (const pid of linuxAncestors(process.pid) ?? []) pids.add(pid);
  } catch {
    // Without the parent chain only this process is ruled out.
  }
  return pids;
}

/** Every ancestor of a process that has a terminal. A tmux server is such an ancestor, not a hook. */
function terminalAncestorPids(terminalPids: readonly number[]): Set<number> | 'unknown' {
  const ancestors = new Set<number>();
  for (const terminalPid of terminalPids) {
    let current = terminalPid;
    const seen = new Set<number>([terminalPid]);
    for (;;) {
      let stat: ReturnType<typeof readLinuxProcStat>;
      try {
        stat = readLinuxProcStat(current);
      } catch {
        // An unreadable terminal ancestor chain cannot prove a candidate hook is not a daemon behind a terminal.
        return 'unknown';
      }
      if (!stat || stat.ppid <= 1 || seen.has(stat.ppid)) break;
      seen.add(stat.ppid);
      ancestors.add(stat.ppid);
      current = stat.ppid;
    }
  }
  return ancestors;
}

type HookClassification =
  | { status: 'hook'; member: OwnerGroupMember }
  | { status: 'skip' }
  | { status: 'exited' }
  | { status: 'inconclusive' };

type ProcRead =
  | { kind: 'ok'; value: string }
  | { kind: 'gone' }
  | { kind: 'denied' }
  | { kind: 'error' };

function procErrorRead(error: unknown): ProcRead {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ESRCH') return { kind: 'gone' };
  if (code === 'EACCES' || code === 'EPERM') return { kind: 'denied' };
  return { kind: 'error' };
}

function readLinuxProcCwd(pid: number): ProcRead {
  try {
    return { kind: 'ok', value: readlinkSync(`/proc/${pid}/cwd`) };
  } catch (error) {
    return procErrorRead(error);
  }
}

function readLinuxHookEnvironment(pid: number): ProcRead {
  try {
    return { kind: 'ok', value: readFileSync(`/proc/${pid}/environ`, 'utf8') };
  } catch (error) {
    return procErrorRead(error);
  }
}

type HookProcessRecheck = 'live' | 'exited' | 'inconclusive';

function recheckHookProcess(pid: number, startTicks: number): HookProcessRecheck {
  let current: ReturnType<typeof readLinuxProcStat>;
  try {
    current = readLinuxProcStat(pid);
  } catch {
    return 'inconclusive';
  }
  if (!current || current.exiting || current.state === 'Z' || current.state === 'X'
    || current.startTicks !== startTicks) return 'exited';
  return 'live';
}

function hookTerminalMembership(pid: number): 'terminal' | 'not-terminal' | 'inconclusive' {
  try {
    return belongsToTerminal(pid) ? 'terminal' : 'not-terminal';
  } catch {
    return 'inconclusive';
  }
}

/** Classifies a non-member process as a fenced owner hook without trusting its name or command line. */
function classifyFencedOwnerHook(
  pid: number,
  stat: NonNullable<ReturnType<typeof readLinuxProcStat>>,
  context: FencedOwnerHookContext,
  inspectorPids: ReadonlySet<number>,
): HookClassification {
  // Rule for unreadable entries: only a vanished process, a process proven to belong to another user
  // (denied status under hidepid), a terminal descendant, or a cwd permanently denied by EACCES/EPERM
  // with nothing tying it to the team may be skipped. Every other read failure is inconclusive: retry
  // it in the next scan pass, and fail closed as unknown when it stays unreadable; a transient EIO
  // is never proof that the process is unrelated.
  if (pid <= 1 || inspectorPids.has(pid) || stat.startTicks < context.ownerStartTicks) return { status: 'skip' };
  const cwd = readLinuxProcCwd(pid);
  if (cwd.kind !== 'ok') {
    if (cwd.kind === 'denied') {
      const recheck = recheckHookProcess(pid, stat.startTicks);
      if (recheck === 'exited') return { status: 'exited' };
      if (recheck === 'inconclusive') return { status: 'inconclusive' };
      const owner = linuxProcEntryOwner(pid);
      if (owner === 'gone') return { status: 'exited' };
      if (owner === 'other') return { status: 'skip' };
      if (owner === 'unknown') return { status: 'inconclusive' };
      const terminal = hookTerminalMembership(pid);
      if (terminal === 'terminal') return { status: 'skip' };
      if (terminal === 'inconclusive') return { status: 'inconclusive' };
      // A permanently denied cwd (for example a non-dumpable ssh-agent) of this user is skipped only
      // when nothing readable ties it to this team. A marker or an empty environment stays inconclusive.
      const environment = readLinuxHookEnvironment(pid);
      if (environment.kind === 'ok') {
        if (environment.value === '' || environment.value.split('\0').includes(context.marker)) {
          return { status: 'inconclusive' };
        }
        return { status: 'skip' };
      }
      if (environment.kind === 'gone') return { status: 'exited' };
      if (environment.kind === 'denied') return { status: 'skip' };
      return { status: 'inconclusive' };
    }
    const recheck = recheckHookProcess(pid, stat.startTicks);
    if (recheck === 'exited') return { status: 'exited' };
    // A vanished cwd of a live process or a transient read error such as EIO is not proof of anything.
    return { status: 'inconclusive' };
  }
  if (!context.teamRoots.some((root) => pathIsWithinRoot(cwd.value, root))) return { status: 'skip' };
  const environment = readLinuxHookEnvironment(pid);
  if (environment.kind !== 'ok') {
    if (environment.kind === 'gone') return { status: 'exited' };
    const owner = linuxProcEntryOwner(pid);
    if (owner === 'gone') return { status: 'exited' };
    if (owner === 'other') return { status: 'skip' };
    // Inside a team path, an unreadable environment of this user may carry the marker: retry, never skip.
    return { status: 'inconclusive' };
  }
  if (!environment.value.split('\0').includes(context.marker)) {
    if (environment.value === '') {
      const recheck = recheckHookProcess(pid, stat.startTicks);
      if (recheck === 'exited') return { status: 'exited' };
      const owner = linuxProcEntryOwner(pid);
      if (owner === 'gone') return { status: 'exited' };
      if (owner === 'other') return { status: 'skip' };
      // An empty environment can be a transient read during exec and does not prove the marker absent.
      return { status: 'inconclusive' };
    }
    return { status: 'skip' };
  }
  const owner = linuxProcEntryOwner(pid);
  if (owner === 'gone') return { status: 'exited' };
  if (owner === 'unknown') return { status: 'inconclusive' };
  if (owner === 'other') return { status: 'skip' };
  const terminal = hookTerminalMembership(pid);
  if (terminal === 'terminal') return { status: 'skip' };
  if (terminal === 'inconclusive') return { status: 'inconclusive' };
  let current: ReturnType<typeof readLinuxProcStat>;
  try {
    current = readLinuxProcStat(pid);
  } catch {
    return { status: 'inconclusive' };
  }
  if (!current || current.exiting) return { status: 'exited' };
  if (current.state === 'Z' || current.state === 'X') return { status: 'exited' };
  if (current.startTicks !== stat.startTicks) return { status: 'exited' };
  return {
    status: 'hook',
    member: { pid, session: current.session, startTicks: current.startTicks, hookMarker: context.marker },
  };
}
interface HookScanExclusion {
  pids: ReadonlySet<number>;
  processGroups: ReadonlySet<number>;
  sessions: ReadonlySet<number>;
}

function hookScanExclusion(replacementPid: number, replacementStat: ReturnType<typeof readLinuxProcStat>): HookScanExclusion {
  const processGroups = new Set<number>();
  const sessions = new Set<number>();
  if (replacementStat) {
    if (replacementStat.pgid > 1) processGroups.add(replacementStat.pgid);
    if (replacementStat.session > 1) sessions.add(replacementStat.session);
  }
  return { pids: new Set([replacementPid]), processGroups, sessions };
}

function isExcludedHookCandidate(stat: NonNullable<ReturnType<typeof readLinuxProcStat>>, pid: number, exclusion?: HookScanExclusion): boolean {
  if (!exclusion) return false;
  return exclusion.pids.has(pid)
    || exclusion.processGroups.has(stat.pgid)
    || exclusion.sessions.has(stat.session);
}

/**
 * One scan of the owner's process group and session; null when a process that may have left a member behind exited during it.
 * A Git hook can leave the original group with setpgrp() while remaining in the detached owner's session, so both scopes count.
 * With a fenced hook context, a marked hook that left the session too is found while the group and session are empty.
 * A null groupId scans only for marked hooks, never for group or session members.
 */
function scanLinuxOwnerGroup(
  groupId: number | null,
  settled: Set<string>,
  scanState: { ownUnreadable: boolean },
  fencedHooks?: FencedOwnerHookContext,
  hookExclusion?: HookScanExclusion,
): OwnerGroupInspection | null {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return { status: 'unknown' };
  }
  const members: OwnerGroupMember[] = [];
  const pendingHooks: OwnerGroupMember[] = [];
  const terminalPids: number[] = [];
  const inspectorPids = fencedHooks ? inspectorProcessPids() : undefined;
  let skippedForeign = false;
  let skippedOwn = false;
  let exited = false;
  let inconclusive = false;
  for (const entry of entries) {
    // A process seen outside the session stays outside: no process can join an existing session of another one.
    if (!/^\d+$/.test(entry) || settled.has(entry)) continue;
    const pid = Number(entry);
    let stat: ReturnType<typeof readLinuxProcStat>;
    try {
      stat = readLinuxProcStat(pid);
    } catch {
      // A live member of our own user may have left the original group while staying in the session, so an
      // unreadable stat cannot prove the session stopped. Only ENOENT/ESRCH proves the process exited.
      const owner = linuxProcEntryOwner(pid);
      if (owner === 'gone') {
        exited = true;
      } else if (owner === 'other') {
        // Hidepid entries of other users are ruled out by the empty-group probe below.
        skippedForeign = true;
      } else {
        skippedOwn = true;
        scanState.ownUnreadable = true;
      }
      continue;
    }
    const live = stat !== null && stat.state !== 'Z' && stat.state !== 'X';
    if (stat && live && isExcludedHookCandidate(stat, pid, hookExclusion)) {
      settled.add(entry);
      continue;
    }
    if (fencedHooks && stat && live && stat.tty !== 0) terminalPids.push(pid);
    const inGroup = groupId !== null && stat?.pgid === groupId;
    const inSession = groupId !== null && stat?.session === groupId;
    if (stat && (inGroup || inSession) && stat.state !== 'Z' && stat.state !== 'X') {
      members.push({ pid, session: stat.session, startTicks: stat.startTicks });
      continue;
    }
    // An unreaped zombie keeps the group or session visible even after all work has stopped.
    if (!stat || inGroup || inSession) exited = true;
    if (fencedHooks && stat && live) {
      if (stat.exiting) {
        exited = true;
        continue;
      }
      const hook = classifyFencedOwnerHook(pid, stat, fencedHooks, inspectorPids!);
      if (hook.status === 'hook') {
        pendingHooks.push(hook.member);
        continue;
      }
      if (hook.status === 'exited') {
        exited = true;
        continue;
      }
      if (hook.status === 'inconclusive') {
        inconclusive = true;
        scanState.ownUnreadable = true;
        continue;
      }
    }
    if (stat) settled.add(entry);
  }
  if (pendingHooks.length > 0) {
    const terminalAncestors = terminalAncestorPids(terminalPids);
    if (terminalAncestors === 'unknown') {
      inconclusive = true;
      scanState.ownUnreadable = true;
    } else {
      for (const hook of pendingHooks) {
        if (terminalAncestors.has(hook.pid)) settled.add(String(hook.pid));
        else members.push(hook);
      }
    }
  }
  if (members.length > 0) return { status: 'alive', members };
  // An inconclusive entry is retried in the next pass; once the passes end it stays unknown.
  if (inconclusive) return null;
  // An entry of our own user might still be in the session, so an empty group is not proof of a stopped session.
  if (skippedOwn && !exited) return { status: 'unknown' };
  if (!skippedForeign && !skippedOwn && !exited) return { status: 'stopped' };
  // An exit during this scan needs a fresh pass to catch a child it may have left in the session.
  if (exited) return null;
  // A hook-only scan never counts another user's entry, which cannot carry this instance's marker.
  if (groupId === null) return { status: 'stopped' };
  // Unrelated hidepid entries of other users must not block cleanup when the group itself is empty.
  if (isProcessGroupConfirmedEmpty(groupId)) return { status: 'stopped' };
  return { status: 'unknown' };
}

function inspectLinuxFencedHooksOnly(
  fencedHooks: FencedOwnerHookContext,
  exclusion: HookScanExclusion,
): OwnerGroupInspection {
  const settled = new Set<string>();
  const scanState = { ownUnreadable: false };
  for (let pass = 0; pass < OWNER_SCAN_PASSES; pass += 1) {
    const state = scanLinuxOwnerGroup(null, settled, scanState, fencedHooks, exclusion);
    if (state !== null) return state;
  }
  return scanState.ownUnreadable ? { status: 'unknown' } : { status: 'stopped' };
}
function inspectOwnerGroup(groupId: number, fencedHooks?: FencedOwnerHookContext): OwnerGroupInspection {
  if (!Number.isInteger(groupId) || groupId <= 1) return { status: 'unknown' };
  if (process.platform === 'linux') {
    // A member can fork after the PID list is read and exit before its stat is read, so the child is in no list.
    // A scan that meets such an exit is repeated. Only the first scan reads every process; later ones read just the
    // processes that are new since then, which takes so little time that a busy host soon gives a scan without an exit.
    const settled = new Set<string>();
    const scanState = { ownUnreadable: false };
    for (let pass = 0; pass < OWNER_SCAN_PASSES; pass += 1) {
      const state = scanLinuxOwnerGroup(groupId, settled, scanState, fencedHooks);
      if (state !== null) return state;
    }
    // While a busy host starts and ends processes without a pause, every scan can meet an exit, and shutdown must still
    // finish. A member stays unseen here only if it and each successor forked and exited between being listed and read,
    // once per scan. An unreadable entry of our own user stays inconclusive.
    return !scanState.ownUnreadable && isProcessGroupConfirmedEmpty(groupId) ? { status: 'stopped' } : { status: 'unknown' };
  }
  if (process.platform === 'darwin') {
    try {
      // macOS `ps` reports its session column as a kernel session pointer (or 0), not a session id.
      // Group membership comes from pgid. XNU forkproc() refuses a PID while it is still
      // in pghash or the session table, so a live process at a reused PID cannot hide
      // an older group that shares the id.
      const listing = execFileSync('ps', ['-ax', '-o', 'pid=,pgid=,stat='], {
        encoding: 'utf8', stdio: 'pipe', timeout: 2_000, windowsHide: true,
      });
      const members: OwnerGroupMember[] = [];
      for (const line of listing.split('\n')) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 3) continue;
        const pid = Number(fields[0]);
        const pgid = Number(fields[1]);
        const state = fields[2] ?? '';
        if (!Number.isInteger(pid) || pid <= 0 || pgid !== groupId) continue;
        if (state.startsWith('Z') || state.startsWith('X')) continue;
        members.push({ pid, session: groupId, startTicks: 0 });
      }
      return members.length > 0 ? { status: 'alive', members } : { status: 'stopped' };
    } catch {
      return { status: 'unknown' };
    }
  }
  return { status: 'unknown' };
}

function linuxFencedHookContextFor(
  processStartedAt: string,
  serviceOwnerStartedAt: string | undefined,
  teamPaths: readonly string[],
  instanceId: string | undefined,
): FencedOwnerHookContext | undefined {
  if (!instanceId || teamPaths.length === 0) return undefined;
  const teamRoots = normalizeProcessRoots(teamPaths);
  if (teamRoots.length === 0) return undefined;
  const strictMatch = serviceOwnerStartedAt && isValidStrictProcessStartIdentity(serviceOwnerStartedAt, 'linux')
    ? /^linux:([^:]+):([1-9]\d*)$/.exec(serviceOwnerStartedAt)
    : null;
  const startMatch = /^linux:(?:[^:]+:)?([1-9]\d*)$/.exec(processStartedAt);
  const ownerStartTicks = strictMatch ? Number(strictMatch[2]) : startMatch ? Number(startMatch[1]) : undefined;
  if (ownerStartTicks === undefined || !Number.isSafeInteger(ownerStartTicks) || ownerStartTicks < 1) return undefined;
  return { marker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId}`, ownerStartTicks, teamRoots };
}

/**
 * A reused owner PID proves the old group and session are gone, but a marked hook that left the session can survive.
 * Inspect only those marked hooks, excluding the replacement PID and its own group and session. No group or session
 * signal or member may ever name the replacement.
 */
function inspectReusedLinuxOwner(
  pid: number,
  replacementStat: ReturnType<typeof readLinuxProcStat>,
  fencedHooks: FencedOwnerHookContext | undefined,
): DetailedOwnerGroupState {
  if (!fencedHooks) return { status: 'stopped' };
  const hooks = inspectLinuxFencedHooksOnly(fencedHooks, hookScanExclusion(pid, replacementStat));
  if (hooks.status === 'unknown') return { status: 'unknown' };
  if (hooks.status === 'stopped') return { status: 'stopped' };
  const pids = uniquePids(hooks.members.map(member => member.pid));
  if (!hooks.members.every(member => member.hookMarker !== undefined && member.startTicks >= fencedHooks.ownerStartTicks)) {
    return { status: 'unknown', pids };
  }
  return { status: 'ours-running', pids, leaderAlive: false, members: hooks.members, pidReused: true };
}

function inspectServiceOwnerTree(
  pid: number,
  processStartedAt: string,
  serviceOwnerStartedAt?: string,
  teamPaths: readonly string[] = [],
  instanceId?: string,
): DetailedOwnerGroupState {
  if (!Number.isInteger(pid) || pid <= 1) return { status: 'unknown' };

  // Windows has no POSIX process group: the creation-bound owner tree is
  // verified through Win32_Process parent links and start times.
  if (process.platform === 'win32') {
    const rootStartTicks = windowsOwnerStartTicks(serviceOwnerStartedAt, processStartedAt);
    if (pid === process.pid) {
      if (!rootStartTicks) return { status: 'unknown', pids: [pid] };
      const current = currentProcessStartIdentity(pid);
      if (!current) return { status: 'unknown', pids: [pid] };
      const recorded = `win32:${rootStartTicks}`;
      return current === processStartedAt || current === recorded
        ? { status: 'ours-running', pids: [pid], leaderAlive: true, members: [] }
        : { status: 'stopped' };
    }
    if (!rootStartTicks) return { status: 'unknown', pids: [pid] };
    const tree = readWindowsOwnerTree(pid, rootStartTicks, teamPaths);
    if (tree.status === 'unknown') return tree.pids && tree.pids.length > 0
      ? { status: 'unknown', pids: tree.pids }
      : { status: 'unknown' };
    if (tree.status === 'stopped') return { status: 'stopped' };
    const pids = uniquePids([
      ...(tree.leaderAlive ? [pid] : []),
      ...tree.members.map(member => member.pid),
    ]);
    return { status: 'ours-running', pids, leaderAlive: tree.leaderAlive, members: [] };
  }

  if (pid === process.pid) {
    // A PID reused by this process cannot still reference the old owner's live process group,
    // but a marked hook that left the old session can still survive.
    if (!isProcessIdentityDead({ pid, process_started_at: processStartedAt })) {
      const current = currentProcessStartIdentity(pid);
      if (!current) return { status: 'unknown' };
      return current === processStartedAt
        ? { status: 'ours-running', pids: [pid], leaderAlive: true, members: [] }
        : { status: 'unknown' };
    }
    if (process.platform === 'linux') {
      const strictMatch = serviceOwnerStartedAt && isValidStrictProcessStartIdentity(serviceOwnerStartedAt, 'linux')
        ? /^linux:([^:]+):([1-9]\d*)$/.exec(serviceOwnerStartedAt)
        : null;
      const bootId = readLinuxBootId();
      if (strictMatch && bootId && strictMatch[1] !== bootId) return { status: 'stopped' };
      const fencedHooks = linuxFencedHookContextFor(processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId);
      if (fencedHooks) {
        let ownStat: ReturnType<typeof readLinuxProcStat> = null;
        try {
          ownStat = readLinuxProcStat(process.pid);
        } catch {
          // An unreadable own stat still excludes this PID from hook classification.
        }
        const hooks = inspectLinuxFencedHooksOnly(fencedHooks, hookScanExclusion(pid, ownStat));
        if (hooks.status === 'unknown') return { status: 'unknown' };
        if (hooks.status === 'alive') {
          const pids = uniquePids(hooks.members.map(member => member.pid));
          if (!hooks.members.every(member => member.hookMarker !== undefined && member.startTicks >= fencedHooks.ownerStartTicks)) {
            return { status: 'unknown', pids };
          }
          return { status: 'ours-running', pids, leaderAlive: false, members: hooks.members, pidReused: true };
        }
      }
    }
    return { status: 'stopped' };
  }
  const ownGroup = captureOwnedProcessGroup(process.pid)?.processGroupId;
  if (ownGroup === undefined || ownGroup === pid) return { status: 'unknown' };

  if (process.platform === 'linux') {
    const match = serviceOwnerStartedAt ? /^linux:([^:]+):([1-9]\d*)$/.exec(serviceOwnerStartedAt) : null;
    const strictTicks = match ? Number(match[2]) : NaN;
    const strict = match && isValidStrictProcessStartIdentity(serviceOwnerStartedAt) && Number.isSafeInteger(strictTicks)
      ? { bootId: match[1], ticks: strictTicks }
      : undefined;
    const bootId = readLinuxBootId();
    // A different boot cannot contain the recorded owner or its group, even if this
    // boot's PID table now happens to use the same pid/start-tick pair.
    if (strict && bootId && strict.bootId !== bootId) return { status: 'stopped' };
    const fencedHooks = linuxFencedHookContextFor(processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId);

    let leaderStat: ReturnType<typeof readLinuxProcStat>;
    try {
      leaderStat = readLinuxProcStat(pid);
    } catch {
      return { status: 'unknown' };
    }
    if (leaderStat) {
      const terminal = leaderStat.state === 'Z' || leaderStat.state === 'X';
      if (strict) {
        if (!bootId) return { status: 'unknown' };
        const observed = observeProcessIdentity({ pid, process_started_at: serviceOwnerStartedAt! });
        // Unknown or unreadable identity must fail closed. `dead` also covers an owner
        // that exited between the stat read and this probe (ESRCH), whose group may still
        // hold Git/hook descendants; only a different incarnation proves the old group gone.
        if (observed === 'unknown') return { status: 'unknown' };
        if (observed === 'dead') {
          let currentStat: ReturnType<typeof readLinuxProcStat>;
          try {
            currentStat = readLinuxProcStat(pid);
          } catch {
            return { status: 'unknown' };
          }
          if (currentStat) {
            if (currentStat.startTicks !== strict.ticks) return inspectReusedLinuxOwner(pid, currentStat, fencedHooks);
            return { status: 'unknown' };
          }
          leaderStat = null;
        }
        if (leaderStat && !terminal) {
          if (leaderStat.pgid !== pid) return { status: 'unknown', pids: [pid] };
          return { status: 'ours-running', pids: [pid], leaderAlive: true, members: [] };
        }
      } else {
        if (!isValidProcessStartIdentity(processStartedAt, 'linux')) {
          return { status: 'unknown', pids: terminal ? undefined : [pid] };
        }
        if (`linux:${leaderStat.startTicks}` !== processStartedAt) return inspectReusedLinuxOwner(pid, leaderStat, fencedHooks);
        if (!terminal) return { status: 'unknown', pids: [pid] };
      }
    }

    const group = inspectOwnerGroup(pid, fencedHooks);
    if (group.status === 'unknown') return { status: 'unknown' };
    if (group.status === 'stopped') return { status: 'stopped' };
    const memberPids = uniquePids(group.members.map(member => member.pid));
    const pids = leaderStat && leaderStat.state !== 'Z' && leaderStat.state !== 'X'
      ? uniquePids([pid, ...memberPids])
      : memberPids;
    if (!strict || !bootId) return { status: 'unknown', pids };
    if (!group.members.every(member => member.hookMarker !== undefined
      ? member.startTicks >= strict.ticks
      : member.session === pid && member.startTicks >= strict.ticks)) return { status: 'unknown', pids };
    return { status: 'ours-running', pids, leaderAlive: false, members: group.members };
  }

  if (process.platform === 'darwin') {
    const strictValid = isValidStrictProcessStartIdentity(serviceOwnerStartedAt);
    let alive: 'alive' | 'gone' | 'unknown';
    try {
      process.kill(pid, 0);
      alive = 'alive';
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown';
    }
    if (alive === 'unknown') return { status: 'unknown' };
    if (alive === 'alive') {
      if (!strictValid) return { status: 'unknown', pids: [pid] };
      const observed = observeProcessIdentity({ pid, process_started_at: serviceOwnerStartedAt! });
      if (observed === 'unknown') return { status: 'unknown' };
      // XNU forkproc() refuses a PID while it is still in pghash or the session
      // table, so a different incarnation at this PID proves the old group is gone.
      // An exited owner's group can survive, so scan it unless a PID still exists.
      if (observed === 'dead') {
        try {
          process.kill(pid, 0);
          return { status: 'stopped' };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return { status: 'unknown' };
          alive = 'gone';
        }
      }
      if (alive === 'alive') {
        const leader = inspectDarwinLeader(pid);
        if (leader.status === 'unknown') return { status: 'unknown', pids: [pid] };
        if (leader.status === 'gone') {
          alive = 'gone';
        } else if (leader.status === 'live') {
          if (leader.pgid !== pid) return { status: 'unknown', pids: [pid] };
          return { status: 'ours-running', pids: [pid], leaderAlive: true, members: [] };
        }
      }
    }
    const group = inspectOwnerGroup(pid);
    if (group.status === 'unknown') return { status: 'unknown' };
    if (group.status === 'stopped') return { status: 'stopped' };
    const pids = uniquePids(group.members.map(member => member.pid));
    if (!strictValid) return { status: 'unknown', pids };
    return { status: 'ours-running', pids, leaderAlive: false, members: group.members };
  }

  return { status: 'unknown' };
}

/** Inspect the detached owner and its process group as one stopped / ours-running / unknown answer. */
export function inspectServiceOwnerGroup(
  pid: number,
  processStartedAt: string,
  serviceOwnerStartedAt?: string,
  teamPaths: readonly string[] = [],
  instanceId?: string,
): ServiceOwnerGroupState {
  const state = inspectServiceOwnerTree(pid, processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId);
  if (state.status === 'ours-running') {
    return { status: 'ours-running', pids: state.pids, leaderAlive: state.leaderAlive };
  }
  if (state.status === 'unknown') return state.pids ? { status: 'unknown', pids: state.pids } : { status: 'unknown' };
  return { status: 'stopped' };
}

function inspectDarwinLeader(
  pid: number,
): { status: 'live' | 'zombie'; pgid: number } | { status: 'gone' } | { status: 'unknown' } {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'pgid=,stat='], {
      encoding: 'utf8', stdio: 'pipe', timeout: 2_000, windowsHide: true,
    }).trim();
    const fields = out.split(/\s+/);
    const pgid = Number(fields[0]);
    const state = fields[1] ?? '';
    if (!Number.isInteger(pgid) || pgid <= 0 || !state) return { status: 'unknown' };
    return { status: state.startsWith('Z') || state.startsWith('X') ? 'zombie' : 'live', pgid };
  } catch {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { status: 'gone' };
    }
    return { status: 'unknown' };
  }
}

export type ServiceOwnerGroupTermination = 'terminated' | 'already-dead' | 'identity-mismatch' | 'unknown' | 'deadline-exceeded';

/** Kill members of the owner's session that left its process group, which the group signal does not reach. */
function killOwnerSessionMembers(sessionId: number, pids: readonly number[]): boolean {
  let killed = false;
  for (const member of pids) {
    if (member <= 1 || member === process.pid) continue;
    try {
      // The PID can have been reused since the scan, so check the session again right before the signal.
      const stat = readLinuxProcStat(member);
      if (!stat || stat.session !== sessionId || stat.pgid === sessionId) continue;
      process.kill(member, 'SIGKILL');
      killed = true;
    } catch {
      // It exited or cannot be read; the next inspection decides.
    }
  }
  return killed;
}

/** Kill fenced hooks that left the owner's session after re-reading their identity right before the signal. */
function killOwnerFencedHooks(members: readonly OwnerGroupMember[]): 'killed' | 'none' | 'unknown' {
  let killed = false;
  for (const member of members) {
    if (member.pid <= 1 || member.pid === process.pid || member.hookMarker === undefined) continue;
    let stat: ReturnType<typeof readLinuxProcStat>;
    try {
      stat = readLinuxProcStat(member.pid);
    } catch {
      return 'unknown';
    }
    if (!stat || stat.exiting || stat.state === 'Z' || stat.state === 'X') continue;
    if (stat.startTicks !== member.startTicks) return 'unknown';
    let environment: string;
    try {
      environment = readFileSync(`/proc/${member.pid}/environ`, 'utf8');
    } catch {
      return 'unknown';
    }
    if (!environment.split('\0').includes(member.hookMarker)) return 'unknown';
    try {
      process.kill(member.pid, 'SIGKILL');
      killed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return 'unknown';
    }
  }
  return killed ? 'killed' : 'none';
}

/** Signal the detached owner's process group and session (Git and hooks inherit them) and wait until both are gone. */
export async function terminateServiceOwnerProcessGroup(
  pid: number,
  processStartedAt: string,
  serviceOwnerStartedAt?: string,
  deadlineMs = 2_000,
  teamPaths: readonly string[] = [],
  instanceId?: string,
): Promise<ServiceOwnerGroupTermination> {
  if (process.platform === 'win32') {
    if (pid <= 1 || pid === process.pid) return 'identity-mismatch';
    const rootStartTicks = windowsOwnerStartTicks(serviceOwnerStartedAt, processStartedAt);
    if (!rootStartTicks) return 'unknown';
    const initial = readWindowsOwnerTree(pid, rootStartTicks, teamPaths);
    if (initial.status === 'stopped') return 'already-dead';
    if (initial.status === 'unknown') return 'unknown';
    const deadline = Date.now() + deadlineMs;
    let result: ServiceOwnerGroupTermination = 'already-dead';
    const verified = new Set(initial.members.map(member => `${member.pid}:${member.startTicks}`));
    while (true) {
      const tree = readWindowsOwnerTree(pid, rootStartTicks, teamPaths, verified);
      if (tree.status === 'unknown') return 'unknown';
      if (tree.status === 'stopped') return result;
      for (const member of tree.members) verified.add(`${member.pid}:${member.startTicks}`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return 'deadline-exceeded';
      const targets = (tree.leaderAlive
        ? [{ pid, startTicks: rootStartTicks }, ...tree.members]
        : tree.members)
        .filter(target => target.pid > 1 && target.pid !== process.pid)
        .map(target => ({ pid: target.pid, startTicks: target.startTicks }));
      if (targets.length === 0) return 'unknown';
      const termination = await runWindowsOwnerTreeTermination(targets, remaining);
      if (termination === 'unknown') return 'unknown';
      if (termination === 'deadline-exceeded') return 'deadline-exceeded';
      if (termination === 'terminated') result = 'terminated';
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  if (pid <= 1 || pid === process.pid) return 'identity-mismatch';
  const ownGroup = captureOwnedProcessGroup(process.pid)?.processGroupId;
  if (ownGroup === undefined) return 'unknown';
  if (ownGroup === pid) return 'identity-mismatch';
  const initial = inspectServiceOwnerTree(pid, processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId);
  if (initial.status === 'stopped') return 'already-dead';
  if (initial.status === 'unknown') return 'unknown';
  const deadline = Date.now() + deadlineMs;
  let result: ServiceOwnerGroupTermination = 'already-dead';
  if (initial.pidReused) {
    // A reused PID now names an unrelated process: never signal it, its group, or its session.
    // Only marked hooks re-verified below by start time and marker may be signalled.
  } else if (initial.leaderAlive && process.platform === 'linux') {
    if (!processStartedAt.startsWith('linux:')) return 'identity-mismatch';
    const terminated = await terminateOwnedProcessGroup({
      pid, processGroupId: pid, expectedStartIdentity: processStartedAt.slice('linux:'.length),
      deadlineAt: new Date(deadline).toISOString(), force: true,
    });
    if (terminated === 'identity-mismatch' || terminated === 'unknown' || terminated === 'deadline-exceeded') return terminated;
    if (terminated === 'terminated') result = 'terminated';
  } else {
    // The leader is gone, a zombie, or a live Darwin session leader; the group was
    // already proven ours by inspectServiceOwnerGroup.
    try {
      process.kill(-pid, 'SIGKILL');
      result = 'terminated';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return 'unknown';
    }
  }
  while (true) {
    const current = inspectServiceOwnerTree(pid, processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId);
    if (current.status === 'stopped') return result;
    if (current.status === 'unknown') return 'unknown';
    if (Date.now() >= deadline) return 'deadline-exceeded';
    if (process.platform === 'linux') {
      const sessionPids = current.members.filter(member => member.hookMarker === undefined).map(member => member.pid);
      const hookMembers = current.members.filter(member => member.hookMarker !== undefined);
      if (!current.pidReused && killOwnerSessionMembers(pid, sessionPids)) result = 'terminated';
      const hooks = killOwnerFencedHooks(hookMembers);
      if (hooks === 'unknown') return 'unknown';
      if (hooks === 'killed') result = 'terminated';
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** True only when the detached owner is gone and no work remains in its process group or, on Linux, its session. */
export function isServiceOwnerGroupConfirmedStopped(
  pid: number, processStartedAt: string, serviceOwnerStartedAt?: string, teamPaths: readonly string[] = [],
  instanceId?: string,
): boolean {
  return inspectServiceOwnerGroup(pid, processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId).status === 'stopped';
}

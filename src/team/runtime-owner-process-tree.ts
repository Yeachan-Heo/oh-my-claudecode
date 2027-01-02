import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

import { getNativeContainedFs } from '../graph/runtime/native-contained-fs.js';
import { captureOwnedProcessGroup, terminateOwnedProcessGroup } from '../platform/process-utils.js';
import { readLinuxBootId, readLinuxProcStat, uniquePids } from './scale-up-descendants.js';
import {
  type OwnerGroupMember,
  type FencedOwnerHookContext,
  linuxProcEntryOwner,
  inspectorProcessPids,
  terminalAncestorPids,
  classifyFencedOwnerHook,
  linuxFencedHookContextFor,
  killOwnerFencedHooks,
  endVerifiedHooks,
  runningHooks,
  type RunningHooks,
  hookDescendants,
} from './runtime-owner-fenced-hooks.js';
import { currentProcessStartIdentity, isProcessIdentityDead, isValidProcessStartIdentity, isValidStrictProcessStartIdentity, observeProcessIdentity } from './team-owner-epoch.js';
import {
  darwinFencedHookContextFor,
  type DarwinFencedHookContext,
  inspectDarwinFencedHooks,
  killOwnerDarwinFencedHooks,
  endVerifiedDarwinHooks,
  runningDarwinHooks,
  darwinHookDescendants,
} from './runtime-owner-darwin-fenced-hooks.js';
import {
  ownerTeamTreePaths,
  inspectWindowsOwnerTree,
  terminateWindowsOwnerTree,
  windowsOwnerStartTicks,
  windowsOwnerTreeTerminationScript,
} from './runtime-owner-process-tree-windows.js';
import { hooksOutsideGroup, isOwnerPidReused, resumeHooks, resumeOwnerGroup, stopHooks, stopOwnerGroup } from './runtime-owner-stop-hooks.js';
import { type KnownHooks, unfinishedHooksOf, unfinishedProcessesOf } from './runtime-owner-unfinished-hooks.js';

export { ownerTeamTreePaths, windowsOwnerTreeTerminationScript };

type OwnerGroupInspection =
  | { status: 'stopped' }
  | { status: 'alive'; members: OwnerGroupMember[] }
  | { status: 'unknown'; unsettled?: boolean };

type DetailedOwnerGroupState =
  | { status: 'stopped' }
  /** `unsettled`: nothing of the owner was seen to run, but processes ended during every scan, as also a killed owner does until its parent reads its exit. */
  | { status: 'unknown'; pids?: number[]; unsettled?: boolean }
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


/** Passes after the first are short. A member would have to exit behind each of them to stay unseen. */
const OWNER_SCAN_PASSES = 25;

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
  replacementPid?: number,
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
  let blockingInconclusive = false;
  let hookOrDaemon = false;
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
    // Linux gives out no PID that is still the ID of a session, so everything in a session with the reused PID is newer than the owner.
    // Another session of the replacement can be older and can belong to a hook that started it.
    if (stat && live && replacementPid !== undefined && stat.session === replacementPid) {
      const found = pid === replacementPid && fencedHooks ? classifyFencedOwnerHook(pid, stat, fencedHooks, inspectorPids!) : undefined;
      if (found?.status === 'inconclusive' || (found?.status === 'hook' && found.member.startedByGit)) {
        // A hook can have started the replacement. It is never ended, but cleanup waits for it.
        inconclusive = true;
        scanState.ownUnreadable = true;
      } else settled.add(entry);
      continue;
    }
    if (fencedHooks && stat && live && stat.tty !== 0) terminalPids.push(pid);
    const inGroup = groupId !== null && stat?.pgid === groupId;
    const inSession = groupId !== null && stat?.session === groupId;
    if (stat && (inGroup || inSession) && stat.state !== 'Z' && stat.state !== 'X') {
      members.push({ pid, session: stat.session, startTicks: stat.startTicks, ...(inGroup ? {} : { leftGroup: true }) });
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
        if (hook.blocking) blockingInconclusive = true;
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
        if (!terminalAncestors.has(hook.pid)) members.push(hook);
        else if (hook.startedByGit) {
          hookOrDaemon = true;
          // Once the owner has ended, this hook can become a program that a scan does not know.
          scanState.ownUnreadable = true;
        } else settled.add(String(hook.pid));
      }
    }
  }
  if (members.length > 0) return blockingInconclusive ? null : { status: 'alive', members };
  // A hook with a terminal below it can still change the repository, but a tmux server that a hook started looks the
  // same and holds a user's sessions: block cleanup until it exits, and never kill it.
  if (hookOrDaemon) return { status: 'unknown' };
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
  replacementPid: number,
): OwnerGroupInspection {
  const settled = new Set<string>();
  const scanState = { ownUnreadable: false };
  for (let pass = 0; pass < OWNER_SCAN_PASSES; pass += 1) {
    const state = scanLinuxOwnerGroup(null, settled, scanState, fencedHooks, replacementPid);
    if (state !== null) return state;
  }
  return scanState.ownUnreadable ? { status: 'unknown' } : { status: 'stopped' };
}

/**
 * The owner's processes, or 'unresolved' while one that left its session may be its hook but cannot be judged now. Git can be the only trace
 * of such a hook, so ending the owner with its Git process would leave nothing that tells the hook from an unrelated process.
 */
function resolveOwnerHooks(ownerPid: number, fencedHooks: FencedOwnerHookContext): OwnerGroupMember[] | 'unresolved' {
  const scanState = { ownUnreadable: false };
  const found = scanLinuxOwnerGroup(ownerPid, new Set(), scanState, fencedHooks);
  // Without a list of processes, nobody knows whether there is such a hook.
  if (scanState.ownUnreadable || found?.status === 'unknown') return 'unresolved';
  return found?.status === 'alive' ? found.members : [];
}

/** The same on macOS, with only the hooks that left the session. */
function resolveDarwinOwnerHooks(ownerPid: number, fencedHooks: DarwinFencedHookContext): OwnerGroupMember[] | 'unresolved' {
  const found = inspectDarwinFencedHooks(fencedHooks, ownerPid);
  return found.status === 'unknown' ? 'unresolved' : found.status === 'alive' ? found.members : [];
}

/** The session of a macOS process, null when it has exited. Throws when the native addon cannot tell. */
function darwinSession(pid: number): number | null {
  const native = getNativeContainedFs();
  if (typeof native.processSession !== 'function') throw new Error('The native addon is too old to read process sessions');
  return native.processSession(pid);
}

/**
 * The live processes in the owner's process group or session. A Git hook can leave the group with setpgid() and stay in the session.
 * macOS `ps` reports its session column as a kernel session pointer (or 0), not a session id, so the native addon reads that one.
 * XNU forkproc() refuses a PID while it is still in pghash or the session table, so a live process at a reused PID cannot hide an older
 * group or session that shares the id.
 */
function inspectDarwinOwnerGroup(groupId: number): OwnerGroupInspection {
  // A process seen outside the session stays outside: no process can join an existing session of another one.
  const settled = new Set<number>();
  try {
    for (let pass = 0; pass < OWNER_SCAN_PASSES; pass += 1) {
      const listing = spawnSync('ps', ['-ax', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8', stdio: 'pipe', timeout: 2_000, windowsHide: true });
      if (listing.error || listing.status !== 0) return { status: 'unknown' };
      const members: OwnerGroupMember[] = [];
      let exited = false;
      for (const line of listing.stdout.split('\n')) {
        const [pidField, pgidField, state = ''] = line.trim().split(/\s+/);
        const pid = Number(pidField);
        if (!state || !Number.isInteger(pid) || pid <= 0 || pid === listing.pid || settled.has(pid)) continue;
        if (state.startsWith('Z') || state.startsWith('X')) continue;
        const session = Number(pgidField) === groupId ? groupId : darwinSession(pid);
        if (session === groupId) members.push({ pid, session, startTicks: 0, ...(Number(pgidField) === groupId ? {} : { leftGroup: true }) });
        // It can have left a child in the session that the listing does not have.
        else if (session === null) exited = true;
        else settled.add(pid);
      }
      if (members.length > 0) return { status: 'alive', members };
      if (!exited) return { status: 'stopped' };
    }
    return { status: 'unknown', unsettled: true };
  } catch {
    // Without the session, a hook that left the group cannot be ruled out.
  }
  return { status: 'unknown' };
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
    if (scanState.ownUnreadable) return { status: 'unknown' };
    return isProcessGroupConfirmedEmpty(groupId) ? { status: 'stopped' } : { status: 'unknown', unsettled: true };
  }
  if (process.platform === 'darwin') {
    return inspectDarwinOwnerGroup(groupId);
  }
  return { status: 'unknown' };
}

/**
 * A reused owner PID proves the old group and session are gone, but a marked hook that left the session can survive.
 * Inspect only those marked hooks, excluding the session of the replacement if it leads one. No signal may ever go to a
 * group or session with the reused PID.
 */
function inspectReusedLinuxOwner(
  pid: number,
  fencedHooks: FencedOwnerHookContext | undefined,
): DetailedOwnerGroupState {
  if (!fencedHooks) return { status: 'stopped' };
  const hooks = inspectLinuxFencedHooksOnly(fencedHooks, pid);
  if (hooks.status === 'unknown') return { status: 'unknown' };
  if (hooks.status === 'stopped') return { status: 'stopped' };
  const pids = uniquePids(hooks.members.map(member => member.pid));
  if (!hooks.members.every(member => member.hookMarker !== undefined && member.startTicks >= fencedHooks.ownerStartTicks)) {
    return { status: 'unknown', pids };
  }
  return { status: 'ours-running', pids, leaderAlive: false, members: hooks.members, pidReused: true };
}

/** The marked hooks of a macOS owner whose group and session are gone. `reusedPid` is the PID of the owner if another process has it now. */
function inspectDarwinHooksOnly(fencedHooks: DarwinFencedHookContext | undefined, reusedPid?: number): DetailedOwnerGroupState {
  if (!fencedHooks) return { status: 'stopped' };
  const hooks = inspectDarwinFencedHooks(fencedHooks, reusedPid, reusedPid !== undefined);
  if (hooks.status === 'unknown') return { status: 'unknown', unsettled: hooks.unsettled };
  if (hooks.status === 'stopped') return { status: 'stopped' };
  return {
    status: 'ours-running', pids: uniquePids(hooks.members.map(member => member.pid)), leaderAlive: false, members: hooks.members,
    ...(reusedPid === undefined ? {} : { pidReused: true }),
  };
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
    const tree = inspectWindowsOwnerTree(pid, rootStartTicks, teamPaths, unfinishedProcessesOf(pid, processStartedAt, teamPaths, instanceId));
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
      return inspectReusedLinuxOwner(pid, linuxFencedHookContextFor(processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId));
    }
    if (process.platform === 'darwin') {
      const hooks = inspectDarwinHooksOnly(darwinFencedHookContextFor(processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId), pid);
      return isValidStrictProcessStartIdentity(serviceOwnerStartedAt) || hooks.status !== 'ours-running' ? hooks : { status: 'unknown', pids: hooks.pids };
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
            if (currentStat.startTicks !== strict.ticks) return inspectReusedLinuxOwner(pid, fencedHooks);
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
        if (`linux:${leaderStat.startTicks}` !== processStartedAt) return inspectReusedLinuxOwner(pid, fencedHooks);
        if (!terminal) return { status: 'unknown', pids: [pid] };
      }
    }

    const group = inspectOwnerGroup(pid, fencedHooks);
    if (group.status === 'unknown') return { status: 'unknown', unsettled: group.unsettled };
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
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return { status: 'unknown' };
          alive = 'gone';
        }
        // A hook that left the group and the session of the owner can still run. The process that has the PID now is not ours.
        if (alive === 'alive') return inspectDarwinHooksOnly(darwinFencedHookContextFor(processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId), pid);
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
    if (group.status === 'unknown') return { status: 'unknown', unsettled: group.unsettled };
    if (group.status === 'alive') {
      const pids = uniquePids(group.members.map(member => member.pid));
      if (!strictValid) return { status: 'unknown', pids };
      return { status: 'ours-running', pids, leaderAlive: false, members: group.members };
    }
    const fencedHooks = darwinFencedHookContextFor(processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId);
    if (!fencedHooks) return { status: 'stopped' };
    const hooks = inspectDarwinHooksOnly(fencedHooks);
    return strictValid || hooks.status !== 'ours-running' ? hooks : { status: 'unknown', pids: hooks.pids };
  }

  return { status: 'unknown' };
}

/** What is left of an owner that a scan no longer finds: hooks that an unfinished shutdown knew. */
function inspectUnfinishedHooks(pid: number, processStartedAt: string, teamPaths: readonly string[], instanceId?: string): ServiceOwnerGroupState {
  // The tree on Windows was read with them.
  if (process.platform === 'win32') return { status: 'stopped' };
  let running: RunningHooks | 'unknown';
  try {
    const record = unfinishedHooksOf(pid, processStartedAt, teamPaths, instanceId);
    const known = Array.from(record.read().values());
    if (known.length === 0) return { status: 'stopped' };
    // A child found now is known later only from here: its hook can end before the next shutdown.
    record.add(process.platform === 'darwin' ? darwinHookDescendants(known) : hookDescendants(known));
    const all = Array.from(record.read().values());
    running = process.platform === 'darwin' ? runningDarwinHooks(all) : runningHooks(all);
  } catch {
    return { status: 'unknown' };
  }
  if (running === 'unknown') return { status: 'unknown' };
  const pids = [...running.toEnd, ...running.held].map((member) => member.pid);
  return pids.length > 0 ? { status: 'ours-running', pids, leaderAlive: false } : { status: 'stopped' };
}

/**
 * Inspect the detached owner and its process group as one stopped / ours-running / unknown answer. Without the team's
 * paths (null, see ownerTeamTreePaths) work that left the group cannot be ruled out, so the answer is unknown.
 */
export function inspectServiceOwnerGroup(
  pid: number,
  processStartedAt: string,
  serviceOwnerStartedAt?: string,
  teamPaths: readonly string[] | null = [],
  instanceId?: string,
): ServiceOwnerGroupState {
  if (teamPaths === null) return { status: 'unknown' };
  const state = inspectServiceOwnerTree(pid, processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId);
  if (state.status === 'ours-running') {
    return { status: 'ours-running', pids: state.pids, leaderAlive: state.leaderAlive };
  }
  if (state.status === 'unknown') return state.pids ? { status: 'unknown', pids: state.pids } : { status: 'unknown' };
  return inspectUnfinishedHooks(pid, processStartedAt, teamPaths, instanceId);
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
      if (process.platform === 'darwin') {
        if (darwinSession(member) !== sessionId) continue;
      } else {
        const stat = readLinuxProcStat(member);
        if (!stat || stat.session !== sessionId || stat.pgid === sessionId) continue;
      }
      process.kill(member, 'SIGKILL');
      killed = true;
    } catch {
      // It exited or cannot be read; the next inspection decides.
    }
  }
  return killed;
}

/** Signal the detached owner's process group and session (Git and hooks inherit them) and wait until both are gone. */
export async function terminateServiceOwnerProcessGroup(
  pid: number,
  processStartedAt: string,
  serviceOwnerStartedAt?: string,
  deadlineMs = 2_000,
  teamPaths: readonly string[] | null = [],
  instanceId?: string,
): Promise<ServiceOwnerGroupTermination> {
  if (teamPaths === null) return 'unknown';
  if (process.platform === 'win32') {
    if (pid <= 1 || pid === process.pid) return 'identity-mismatch';
    const rootStartTicks = windowsOwnerStartTicks(serviceOwnerStartedAt, processStartedAt);
    if (!rootStartTicks) return 'unknown';
    return terminateWindowsOwnerTree(pid, rootStartTicks, deadlineMs, teamPaths, unfinishedProcessesOf(pid, processStartedAt, teamPaths, instanceId));
  }
  if (pid <= 1 || pid === process.pid) return 'identity-mismatch';
  const ownGroup = captureOwnedProcessGroup(process.pid)?.processGroupId;
  if (ownGroup === undefined) return 'unknown';
  if (ownGroup === pid) return 'identity-mismatch';
  // The hooks that left the session, also those whose Git has ended. One of them can move to where a scan no longer knows it.
  let record: ReturnType<typeof unfinishedHooksOf>;
  let ownHooks: KnownHooks;
  try {
    record = unfinishedHooksOf(pid, processStartedAt, teamPaths, instanceId);
    ownHooks = record.read();
  } catch {
    return 'unknown';
  }
  const found = inspectServiceOwnerTree(pid, processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId);
  if (found.status === 'stopped' && ownHooks.size === 0) return 'already-dead';
  if (found.status === 'unknown') return 'unknown';
  // Only hooks of an earlier shutdown are left then, so nothing else is signalled.
  const initial = found.status === 'stopped' ? { members: [], leaderAlive: false, pidReused: true } : found;
  const deadline = Date.now() + deadlineMs;
  let result: ServiceOwnerGroupTermination = 'already-dead';
  /** Before anything is ended: with its Git gone, a hook that moves is known only from the record. */
  const remember = (members: readonly OwnerGroupMember[]): boolean => {
    try {
      const hooks = hooksOutsideGroup(members, instanceId);
      for (const member of hooks) ownHooks.set(member.pid, member);
      if (hooks.length > 0) record.add(hooks);
      return true;
    } catch {
      return false;
    }
  };
  if (!remember(initial.members)) return 'unknown';
  let marker: string | undefined;
  // Without a live process in the owner's group or session, ending the other hooks removes no trace of an unresolved one.
  if (!initial.pidReused && (initial.leaderAlive || initial.members.some(member => member.hookMarker === undefined))) {
    const linuxHooks = process.platform === 'linux'
      ? linuxFencedHookContextFor(processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId) : undefined;
    const darwinHooks = process.platform === 'darwin'
      ? darwinFencedHookContextFor(processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId) : undefined;
    marker = (linuxHooks ?? darwinHooks)?.marker;
    for (;;) {
      const found = linuxHooks ? resolveOwnerHooks(pid, linuxHooks) : darwinHooks ? resolveDarwinOwnerHooks(pid, darwinHooks) : [];
      // A scan for hooks on Linux has the session too. The members of a living owner are not known without one.
      const group = linuxHooks ? undefined : inspectOwnerGroup(pid);
      if (group?.status === 'unknown' && !group.unsettled) return 'unknown';
      if (found !== 'unresolved' && group?.status !== 'unknown') {
        if (!remember(found) || !remember(group?.status === 'alive' ? group.members : [])) return 'unknown';
        break;
      }
      if (Date.now() >= deadline) return 'unknown';
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  const stopped: KnownHooks = new Map();
  let groupStopped = false;
  try {
    // First the hooks outside the group: one that sees the group stop could start a child and end itself before the next look.
    if (!await stopHooks(ownHooks, remember, stopped)) return 'unknown';
    let pidReused = initial.pidReused || isOwnerPidReused(pid, serviceOwnerStartedAt);
    if (pidReused === undefined) return 'unknown';
    if (marker !== undefined && !pidReused) {
      groupStopped = true;
      const started = await stopOwnerGroup(pid, marker, () => {
        const group = inspectOwnerGroup(pid);
        return group.status === 'unknown' ? undefined : group.status === 'alive' ? group.members : [];
      });
      if (started === 'unknown' || !remember(started)) return 'unknown';
    }
    // Then those found with the group stopped, before the owner ends.
    if (!await stopHooks(ownHooks, remember, stopped)) return 'unknown';
    // The owner can have ended during each of these waits.
    pidReused ||= isOwnerPidReused(pid, serviceOwnerStartedAt);
    if (pidReused === undefined) return 'unknown';
    if (pidReused) {
      groupStopped = false;
      // A reused PID now names an unrelated process: never signal it, its group, or its session.
      // Only marked hooks verified by a scan and re-checked below by start time may be signalled.
    } else if (initial.leaderAlive && process.platform === 'linux') {
      if (!processStartedAt.startsWith('linux:')) return 'identity-mismatch';
      const terminated = await terminateOwnedProcessGroup({
        pid, processGroupId: pid, expectedStartIdentity: processStartedAt.slice('linux:'.length),
        deadlineAt: new Date(deadline).toISOString(), force: true,
      });
      if (terminated === 'identity-mismatch' || terminated === 'unknown' || terminated === 'deadline-exceeded') return terminated;
      if (terminated === 'terminated') {
        groupStopped = false;
        result = 'terminated';
      }
    } else {
      // The leader is gone, a zombie, or a live Darwin session leader; the group was
      // already proven ours by inspectServiceOwnerGroup.
      try {
        process.kill(-pid, 'SIGKILL');
        groupStopped = false;
        result = 'terminated';
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return 'unknown';
      }
    }
    while (true) {
      const current = inspectServiceOwnerTree(pid, processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId);
      if (current.status === 'unknown' && current.unsettled && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
        continue;
      }
      if (current.status === 'unknown') return 'unknown';
      try {
        const hooks = Array.from(ownHooks.values());
        if (!remember(process.platform === 'darwin' ? darwinHookDescendants(hooks) : hookDescendants(hooks))) return 'unknown';
      } catch {
        return 'unknown';
      }
      if (current.status !== 'stopped' && !remember(current.members)) return 'unknown';
      if (!await stopHooks(ownHooks, remember, stopped)) return 'unknown';
      if (current.status === 'stopped') {
        const left = Array.from(ownHooks.values());
        const hooks = process.platform === 'darwin' ? endVerifiedDarwinHooks(left) : endVerifiedHooks(left);
        if (hooks === 'none') {
          let added: KnownHooks;
          try {
            added = record.remove(left);
          } catch {
            // Another process can have added a hook that still runs, so nobody knows yet whether all have ended.
            if (Date.now() >= deadline) return 'unknown';
            await new Promise(resolve => setTimeout(resolve, 50));
            continue;
          }
          if (added.size === 0) return result;
          // Another process found these meanwhile.
          for (const [hookPid, member] of added) ownHooks.set(hookPid, member);
          if (Date.now() >= deadline) return 'deadline-exceeded';
          continue;
        }
        if (hooks === 'unknown') return 'unknown';
        result = 'terminated';
      }
      if (Date.now() >= deadline) return 'deadline-exceeded';
      if (current.status === 'stopped') {
        // The next pass checks that they have ended.
      } else if (process.platform === 'linux') {
        const sessionPids = current.members.filter(member => member.hookMarker === undefined).map(member => member.pid);
        const hookMembers = current.members.filter(member => member.hookMarker !== undefined);
        if (!current.pidReused && killOwnerSessionMembers(pid, sessionPids)) result = 'terminated';
        const hooks = killOwnerFencedHooks(hookMembers);
        if (hooks === 'unknown') return 'unknown';
        if (hooks === 'killed') result = 'terminated';
      } else {
        if (!current.leaderAlive) {
          const sessionPids = current.members.filter(member => member.hookMarker === undefined).map(member => member.pid);
          if (killOwnerSessionMembers(pid, sessionPids)) result = 'terminated';
          if (process.platform === 'darwin') {
            const hooks = killOwnerDarwinFencedHooks(current.members.filter(member => member.hookMarker !== undefined));
            if (hooks === 'unknown') return 'unknown';
            if (hooks === 'killed') result = 'terminated';
          }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally {
    resumeHooks(stopped);
    if (groupStopped) resumeOwnerGroup(pid);
  }
}

/** True only when the detached owner is gone and no work remains in its process group or, on Linux, its session. */
export function isServiceOwnerGroupConfirmedStopped(
  pid: number, processStartedAt: string, serviceOwnerStartedAt?: string, teamPaths: readonly string[] | null = [],
  instanceId?: string,
): boolean {
  return inspectServiceOwnerGroup(pid, processStartedAt, serviceOwnerStartedAt, teamPaths, instanceId).status === 'stopped';
}

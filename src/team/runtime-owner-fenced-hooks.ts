// Git hooks of a detached owner that left its process group and session: how a Linux scan recognizes them by marker, team
// path and start time, and how they are ended. runtime-owner-process-tree.ts decides from this whether an owner is gone.
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';

import { isAgent } from './git-agents.js';
import {
  RESIDENT_RUNTIME_INSTANCE_ENV_KEY, belongsToTerminal, linuxAncestors, linuxProcPath, normalizeProcessRoots, pathIsWithinRoot,
  readLinuxProcStat,
} from './scale-up-descendants.js';
import { isValidStrictProcessStartIdentity } from './team-owner-epoch.js';

export interface OwnerGroupMember {
  pid: number;
  session: number;
  startTicks: number;
  /** Present on a Git hook that left the owner's session; holds the environment marker it was fenced by. */
  hookMarker?: string;
  /** It is still in the owner's session, where the signal to the owner's group does not reach it. */
  leftGroup?: boolean;
  /** Git started this process or one of its ancestors. */
  startedByGit?: boolean;
  /** Strict start identity where startTicks is not available (Darwin). */
  startIdentity?: string;
}

export interface FencedOwnerHookContext {
  marker: string;
  ownerStartTicks: number;
  teamRoots: readonly string[];
}

/**
 * Whether an unreadable /proc/<pid>/stat entry belongs to this user. A foreign entry cannot be a hook this owner
 * left in its session, and a denied status read (hidepid) also identifies another user's entry. A missing entry
 * means the process exited; any other read error stays inconclusive.
 */
export function linuxProcEntryOwner(pid: number): 'current' | 'other' | 'gone' | 'unknown' {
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

/** PIDs of this process and its ancestors. They are never ended: a hook can run the shutdown itself. */
export function inspectorProcessPids(): Set<number> {
  const pids = new Set<number>([process.pid]);
  try {
    for (const pid of linuxAncestors(process.pid) ?? []) pids.add(pid);
  } catch {
    // Without the parent chain only this process is ruled out.
  }
  return pids;
}

/**
 * Every ancestor of a process that has a terminal. A tmux server the owner started is such an ancestor, not a hook.
 * A hook that runs a command in a terminal is one too, so an ancestor that Git started is not ruled out by this.
 */
export function terminalAncestorPids(terminalPids: readonly number[]): Set<number> | 'unknown' {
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
  /** `blocking`: Git still waits for it, so nothing is ended while it runs. */
  | { status: 'inconclusive'; blocking?: boolean };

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
    return { kind: 'ok', value: readlinkSync(linuxProcPath(pid, 'cwd')) };
  } catch (error) {
    return procErrorRead(error);
  }
}

function readLinuxHookEnvironment(pid: number): ProcRead {
  try {
    return { kind: 'ok', value: readFileSync(linuxProcPath(pid, 'environ'), 'utf8') };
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

/** The hooks Git runs in a repository with a checkout. */
export const GIT_HOOK_NAMES: ReadonlySet<string> = new Set([
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg',
  'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'reference-transaction', 'pre-auto-gc', 'post-rewrite',
  'sendemail-validate', 'fsmonitor-watchman', 'post-index-change',
]);

/** Whether this command is Git itself. */
export const isGit = (command: string): boolean => /^git(?:-|$)/.test(basename(command));

/**
 * Whether a living Git process with the owner's marker is above this one. Git then waits for it, or for a process that started it, so
 * ending Git would remove the only trace of a hook that hid or cleared its own environment. A Git process of this user that hides its
 * environment too counts as marked, because nothing shows that it is not.
 */
function hasMarkedGitAbove(pid: number, marker: string): boolean {
  try {
    for (const ancestor of linuxAncestors(pid) ?? []) {
      const environment = readLinuxHookEnvironment(ancestor);
      if (environment.kind === 'gone' || (environment.kind === 'ok' && !environment.value.split('\0').includes(marker))) continue;
      if (!isGit(readFileSync(`/proc/${ancestor}/cmdline`, 'utf8').split('\0')[0] ?? '')) continue;
      // A failed or denied read does not show that a Git process has no marker. One of another user is not the owner's.
      if (environment.kind !== 'denied' || linuxProcEntryOwner(ancestor) !== 'other') return true;
    }
    return false;
  } catch (error) {
    return procErrorRead(error).kind !== 'gone';
  }
}

/** Whether this process in the group of the owner is Git, or runs for Git: what it started can be a hook. */
export function isGitOrBelow(pid: number, marker: string): boolean {
  const environment = readLinuxHookEnvironment(pid);
  if (environment.kind === 'gone') return false;
  const entries = environment.kind === 'ok' ? environment.value.split('\0') : [];
  if (entries.includes(marker) && entries.some((entry) => entry.startsWith('GIT_PREFIX='))) return true;
  try {
    if (isGit(readFileSync(linuxProcPath(pid, 'cmdline'), 'utf8').split('\0')[0] ?? '')) return true;
  } catch (error) {
    return procErrorRead(error).kind !== 'gone';
  }
  return hasMarkedGitAbove(pid, marker);
}

/** A process without the marker or GIT_PREFIX: one that Git still waits for can be a hook that cleared its environment. Agents never are. */
function unmarkedState(pid: number, marker: string): 'skip' | 'exited' | 'blocking' {
  if (!hasMarkedGitAbove(pid, marker)) return 'skip';
  try {
    return isAgent(readFileSync(linuxProcPath(pid, 'cmdline'), 'utf8').split('\0')) ? 'skip' : 'blocking';
  } catch (error) {
    return procErrorRead(error).kind === 'gone' ? 'exited' : 'blocking';
  }
}

/** A process of another user. It is the owner's only while Git still waits for it: a hook can change its user. It is never ended. */
function otherUserState(pid: number, marker: string): HookClassification {
  const unmarked = unmarkedState(pid, marker);
  return unmarked === 'blocking' ? { status: 'inconclusive', blocking: true } : { status: unmarked };
}

/**
 * A process of this user that hides its directory and environment (PR_SET_DUMPABLE=0). Agents do that, but a hook can too. Its
 * command line and its parents stay readable: it is a hook if it runs a hook file, or if a Git process with the owner's marker is
 * above it. It is never ended, because its own marker cannot be read. One that became another program and lost its Git parent cannot be
 * told from an unrelated process of the user, and is skipped.
 */
function hiddenHookState(pid: number, marker: string): 'skip' | 'exited' | 'inconclusive' | 'blocking' {
  let words: string[];
  try {
    words = readFileSync(linuxProcPath(pid, 'cmdline'), 'utf8').split('\0');
  } catch (error) {
    return procErrorRead(error).kind === 'gone' ? 'exited' : 'inconclusive';
  }
  if (isAgent(words)) return 'skip';
  if (hasMarkedGitAbove(pid, marker)) return 'blocking';
  return words.some((argument) => GIT_HOOK_NAMES.has(basename(argument))) ? 'inconclusive' : 'skip';
}

/**
 * A process that works outside the team paths. It belongs to a hook of the owner only if it has the owner's marker and Git
 * started it. Agents that Git starts have the same environment and must neither block cleanup nor be ended, so known ones are
 * skipped. A process that runs a hook file is a hook. Any other one can be a helper that a hook became with `exec`, which can still
 * move refs, or an agent that is not known here: it is not ended, but cleanup waits for it.
 */
function outsideHookState(pid: number, marker: string, ppid: number): 'hook' | 'skip' | 'exited' | 'inconclusive' | 'blocking' {
  const environment = readLinuxHookEnvironment(pid);
  if (environment.kind === 'gone') return 'exited';
  if (environment.kind !== 'ok') return environment.kind === 'denied' ? hiddenHookState(pid, marker) : 'inconclusive';
  const entries = environment.value.split('\0');
  if (!entries.includes(marker) || !entries.some((entry) => entry.startsWith('GIT_PREFIX='))) return unmarkedState(pid, marker);
  let command: string;
  try {
    command = readFileSync(linuxProcPath(pid, 'cmdline'), 'utf8');
  } catch (error) {
    return procErrorRead(error).kind === 'gone' ? 'exited' : 'inconclusive';
  }
  const words = command.split('\0');
  if (isAgent(words)) return 'skip';
  if (words.some((argument) => GIT_HOOK_NAMES.has(basename(argument)))) return 'hook';
  if (ppid <= 1) return 'inconclusive';
  try {
    const parent = readFileSync(`/proc/${ppid}/cmdline`, 'utf8').split('\0')[0] ?? '';
    // Git waits for a hook that replaced itself with this helper. Ending Git now would leave the helper behind.
    return isGit(parent) ? 'blocking' : 'inconclusive';
  } catch {
    return 'inconclusive';
  }
}

/**
 * Classifies a non-member process as a fenced owner hook. Its command line tells it from an agent, and outside
 * the team paths also from a helper. An ancestor of this process is not ended, but one that is
 * a hook or Git of the owner can go on after the shutdown, so cleanup waits for it.
 */
export function classifyFencedOwnerHook(
  pid: number,
  stat: NonNullable<ReturnType<typeof readLinuxProcStat>>,
  context: FencedOwnerHookContext,
  inspectorPids: ReadonlySet<number>,
): HookClassification {
  if (pid === process.pid) return { status: 'skip' };
  const found = classifyHookProcess(pid, stat, context);
  if (found.status !== 'hook' || !inspectorPids.has(pid)) return found;
  if (found.member.startedByGit) return { status: 'inconclusive', blocking: true };
  try {
    const program = readFileSync(linuxProcPath(pid, 'cmdline'), 'utf8').split('\0')[0] ?? '';
    return isGit(program) ? { status: 'inconclusive', blocking: true } : { status: 'skip' };
  } catch (error) {
    return procErrorRead(error).kind === 'gone' ? { status: 'exited' } : { status: 'inconclusive' };
  }
}

function classifyHookProcess(
  pid: number, stat: NonNullable<ReturnType<typeof readLinuxProcStat>>, context: FencedOwnerHookContext,
): HookClassification {
  // Rule for unreadable entries: only a vanished process, a process proven to belong to another user
  // (denied status under hidepid) that Git does not wait for, a terminal descendant, or a cwd permanently denied by EACCES/EPERM
  // with nothing tying it to the team may be skipped. Every other read failure is inconclusive: retry
  // it in the next scan pass, and fail closed as unknown when it stays unreadable; a transient EIO
  // is never proof that the process is unrelated.
  if (pid <= 1 || stat.startTicks < context.ownerStartTicks) return { status: 'skip' };
  const cwd = readLinuxProcCwd(pid);
  if (cwd.kind !== 'ok') {
    if (cwd.kind === 'denied') {
      const recheck = recheckHookProcess(pid, stat.startTicks);
      if (recheck === 'exited') return { status: 'exited' };
      if (recheck === 'inconclusive') return { status: 'inconclusive' };
      const owner = linuxProcEntryOwner(pid);
      if (owner === 'gone') return { status: 'exited' };
      if (owner === 'other') return otherUserState(pid, context.marker);
      if (owner === 'unknown') return { status: 'inconclusive' };
      // A permanently denied cwd (for example a non-dumpable ssh-agent) of this user is skipped only
      // when nothing readable ties it to this team. Check a readable marker before letting terminal
      // membership exempt a foreground Git hook that left the owner session and could still update refs.
      const environment = readLinuxHookEnvironment(pid);
      if (environment.kind === 'ok') {
        if (environment.value === '' || environment.value.split('\0').includes(context.marker)) {
          return { status: 'inconclusive' };
        }
        const unmarked = unmarkedState(pid, context.marker);
        return unmarked === 'blocking' ? { status: 'inconclusive', blocking: true } : { status: unmarked };
      }
      if (environment.kind === 'gone') return { status: 'exited' };
      if (environment.kind !== 'denied') return { status: 'inconclusive' };
      // A hidden hook can have its own controlling terminal too, so look for the hook before the terminal.
      const hidden = hiddenHookState(pid, context.marker);
      if (hidden === 'blocking') return { status: 'inconclusive', blocking: true };
      if (hidden !== 'skip') return { status: hidden };
      return { status: hookTerminalMembership(pid) === 'inconclusive' ? 'inconclusive' : 'skip' };
    }
    const recheck = recheckHookProcess(pid, stat.startTicks);
    if (recheck === 'exited') return { status: 'exited' };
    // A vanished cwd of a live process or a transient read error such as EIO is not proof of anything.
    return { status: 'inconclusive' };
  }
  if (!context.teamRoots.some((root) => pathIsWithinRoot(cwd.value, root))) {
    const outside = outsideHookState(pid, context.marker, stat.ppid);
    if (outside === 'blocking') return { status: 'inconclusive', blocking: true };
    if (outside !== 'hook') return { status: outside };
  }
  const environment = readLinuxHookEnvironment(pid);
  if (environment.kind !== 'ok') {
    if (environment.kind === 'gone') return { status: 'exited' };
    const owner = linuxProcEntryOwner(pid);
    if (owner === 'gone') return { status: 'exited' };
    if (owner === 'other') return otherUserState(pid, context.marker);
    // Inside a team path, an unreadable environment of this user may carry the marker: retry, never skip,
    // even for a terminal process that could be a Git hook with GIT_PREFIX and its own controlling PTY.
    return { status: 'inconclusive' };
  }
  if (!environment.value.split('\0').includes(context.marker)) {
    if (environment.value === '') {
      const recheck = recheckHookProcess(pid, stat.startTicks);
      if (recheck === 'exited') return { status: 'exited' };
      const owner = linuxProcEntryOwner(pid);
      if (owner === 'gone') return { status: 'exited' };
      if (owner === 'other') return otherUserState(pid, context.marker);
      // A hook can have emptied its environment and taken a terminal while Git still waits for it.
      const unmarked = unmarkedState(pid, context.marker);
      if (unmarked === 'blocking') return { status: 'inconclusive', blocking: true };
      if (unmarked === 'exited') return { status: 'exited' };
      if (hookTerminalMembership(pid) === 'terminal') return { status: 'skip' };
      // An empty environment can be a transient read during exec and does not prove the marker absent.
      return { status: 'inconclusive' };
    }
    const unmarked = unmarkedState(pid, context.marker);
    return unmarked === 'blocking' ? { status: 'inconclusive', blocking: true } : { status: unmarked };
  }
  // An agent that a hook started serves other repositories too, also when its directory is a team path.
  try {
    if (isAgent(readFileSync(linuxProcPath(pid, 'cmdline'), 'utf8').split('\0'))) return { status: 'skip' };
  } catch (error) {
    return { status: procErrorRead(error).kind === 'gone' ? 'exited' : 'inconclusive' };
  }
  const owner = linuxProcEntryOwner(pid);
  if (owner === 'gone') return { status: 'exited' };
  if (owner === 'unknown') return { status: 'inconclusive' };
  // Git sets GIT_PREFIX, even if empty, for every hook; the owner does not set it for what it starts itself. A hook can have removed it.
  const hasPrefix = environment.value.split('\0').some((entry) => entry.startsWith('GIT_PREFIX='));
  const startedByGit = hasPrefix || hasMarkedGitAbove(pid, context.marker);
  if (owner === 'other') {
    // A hook that changed its user can still move refs, also once its Git has ended.
    const waiting = otherUserState(pid, context.marker);
    return waiting.status === 'skip' && startedByGit ? { status: 'inconclusive' } : waiting;
  }
  const terminal = hookTerminalMembership(pid);
  // A foreground Git hook can acquire its own controlling terminal after leaving the owner session while still
  // able to update refs: keep it inconclusive instead of skipping it like a daemon behind a terminal.
  if (terminal === 'terminal') return startedByGit ? { status: 'inconclusive' } : { status: 'skip' };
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
    member: {
      pid, session: current.session, startTicks: current.startTicks, hookMarker: context.marker, startedByGit,
    },
  };
}

export function linuxFencedHookContextFor(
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
 * The processes that these hooks started and that still run: the ones below a hook, and the ones in a session that a hook leads, also once that
 * hook has ended. A scan does not know one that works outside the team paths. Agents serve other repositories and are left out.
 *
 * Another process can get the PID of an ended hook, lead a session and end too. Once nothing has that PID, a process in the session is taken only
 * if it has the marker of the hook, or if one that the hook is known to have started is still in the session, as the PID was not free then.
 * Throws when neither shows whose it is.
 */
export function hookDescendants(members: readonly OwnerGroupMember[]): OwnerGroupMember[] {
  if (members.length === 0) return [];
  const stats = new Map<number, NonNullable<ReturnType<typeof readLinuxProcStat>>>();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readLinuxProcStat(Number(entry));
      if (stat) stats.set(Number(entry), stat);
    } catch {
      // Another user can hide it.
    }
  }
  const isLive = (stat: { state: string }): boolean => stat.state !== 'Z' && stat.state !== 'X';
  // A process with the PID and another start time is not the hook, also once it has ended, and neither are its children.
  const known = new Map(members.filter(({ pid, startTicks }) => {
    const stat = stats.get(pid);
    return !stat || stat.startTicks === startTicks;
  }).map((member) => [member.pid, member]));
  const found: OwnerGroupMember[] = [];
  const isInSessionOfKnown = (session: number): boolean => Array.from(known.keys()).some((pid) => stats.get(pid)?.session === session);
  let unclear: number | undefined;
  for (let size = -1; size !== known.size;) {
    size = known.size;
    unclear = undefined;
    for (const [pid, stat] of stats) {
      if (pid === process.pid || known.has(pid) || !isLive(stat)) continue;
      const from = known.get(stat.ppid) ?? known.get(stat.session);
      if (!from || stat.startTicks < from.startTicks) continue;
      try {
        if (isAgent(readFileSync(linuxProcPath(pid, 'cmdline'), 'utf8').split('\0'))) continue;
      } catch (error) {
        if (procErrorRead(error).kind === 'gone') continue;
      }
      if (!stats.has(from.pid) && !isInSessionOfKnown(stat.session)) {
        const environment = readLinuxHookEnvironment(pid);
        if (environment.kind !== 'ok' || !environment.value.split('\0').includes(from.hookMarker ?? '')) {
          if (recheckHookProcess(pid, stat.startTicks) !== 'exited') unclear = pid;
          continue;
        }
      }
      const member = { pid, session: stat.session, startTicks: stat.startTicks, hookMarker: from.hookMarker, startedByGit: from.startedByGit };
      known.set(pid, member);
      found.push(member);
    }
  }
  if (unclear !== undefined) throw new Error(`Nothing shows whether a hook started process ${unclear}`);
  return found;
}

/** Hooks that still run: the ones to end, and the ones that cleanup only waits for. */
export interface RunningHooks { toEnd: OwnerGroupMember[]; held: OwnerGroupMember[] }

/**
 * The hooks of the owner that an earlier scan found and that still run, also where a scan no longer knows them: one that lost its Git can
 * move out of the team paths. One that has a terminal by now, or is above one, is not to be ended, as in a scan: cleanup waits for it only if Git
 * started it, because a tmux server of the owner looks the same. One that became an agent is not a hook.
 */
export function runningHooks(members: readonly OwnerGroupMember[]): RunningHooks | 'unknown' {
  const left = members.filter(({ pid, startTicks }) => {
    if (recheckHookProcess(pid, startTicks) === 'exited') return false;
    try {
      return !isAgent(readFileSync(linuxProcPath(pid, 'cmdline'), 'utf8').split('\0'));
    } catch {
      return true;
    }
  });
  if (left.length === 0) return { toEnd: [], held: [] };
  const terminals: number[] = [];
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readLinuxProcStat(Number(entry));
        if (stat && stat.tty !== 0 && stat.state !== 'Z' && stat.state !== 'X') terminals.push(Number(entry));
      } catch {
        // Another user can hide it.
      }
    }
  } catch {
    return 'unknown';
  }
  const ancestors = terminalAncestorPids(terminals);
  if (ancestors === 'unknown') return 'unknown';
  const inTerminal = ({ pid }: OwnerGroupMember): boolean => ancestors.has(pid) || terminals.includes(pid);
  return { toEnd: left.filter((member) => !inTerminal(member)), held: left.filter((member) => member.startedByGit && inTerminal(member)) };
}

/** Ends the running hooks of these. */
export function endVerifiedHooks(members: readonly OwnerGroupMember[]): 'killed' | 'none' | 'unknown' {
  const running = runningHooks(members);
  return running === 'unknown' || running.held.length > 0 ? 'unknown' : killOwnerFencedHooks(running.toEnd);
}

/** Kill, stop or resume fenced hooks that left the owner's session after re-reading their start time right before the signal. A scan has verified them: one can clear its marker after that. */
export function killOwnerFencedHooks(
  members: readonly OwnerGroupMember[], signal: 'SIGKILL' | 'SIGSTOP' | 'SIGCONT' = 'SIGKILL',
): 'killed' | 'none' | 'unknown' {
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
    try {
      process.kill(member.pid, signal);
      killed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return 'unknown';
    }
  }
  return killed ? 'killed' : 'none';
}

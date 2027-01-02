// macOS Git hooks of a detached owner that called setsid() left its process group and session: how a scan finds them
// by environment marker, team path, start time and terminal ancestry, and how they are ended.
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

import { getNativeContainedFs, type NativeContainedFs, type NativeProcessEnvironment } from '../graph/runtime/native-contained-fs.js';
import { normalizeProcessRoots, pathIsWithinRoot, RESIDENT_RUNTIME_INSTANCE_ENV_KEY } from './scale-up-descendants.js';
import { isValidStrictProcessStartIdentity } from './team-owner-epoch.js';
import { isAgent } from './git-agents.js';
import { GIT_HOOK_NAMES, isGit, type OwnerGroupMember, type RunningHooks } from './runtime-owner-fenced-hooks.js';

/** Passes after the first are short. A member would have to exit behind each of them to stay unseen. */
const OWNER_DARWIN_SCAN_PASSES = 25;

export interface DarwinFencedHookContext {
  marker: string;
  ownerStartSeconds: number;
  ownerStartMicroseconds: number;
  teamRoots: readonly string[];
}

export type DarwinFencedHooksInspection =
  | { status: 'stopped' }
  | { status: 'alive'; members: OwnerGroupMember[] }
  /** `unsettled`: processes ended during every scan, so a later one can tell. */
  | { status: 'unknown'; unsettled?: boolean };

type NativeProcessReader = Pick<NativeContainedFs, 'processStartTime' | 'processEnvironment' | 'processCwd' | 'processSession'>;

interface DarwinProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  tty: string;
  stat: string;
}

interface DarwinProcessListing {
  entries: Map<number, DarwinProcessEntry>;
  psPid: number;
}

interface ProcessStart {
  seconds: number;
  microseconds: number;
}

function darwinProcessReader(): NativeProcessReader | null {
  try {
    const native = getNativeContainedFs();
    if (typeof native.processStartTime !== 'function'
      || typeof native.processEnvironment !== 'function'
      || typeof native.processCwd !== 'function') return null;
    return native;
  } catch {
    return null;
  }
}

function validStart(value: ProcessStart | null): value is ProcessStart {
  return value !== null && typeof value === 'object'
    && Number.isSafeInteger(value.seconds) && value.seconds > 0
    && Number.isSafeInteger(value.microseconds) && value.microseconds >= 0
    && value.microseconds < 1_000_000;
}

function formatDarwinStart(started: ProcessStart): string {
  return `darwin:${started.seconds}:${started.microseconds}`;
}

function startedBeforeOwner(started: ProcessStart, context: DarwinFencedHookContext): boolean {
  return started.seconds < context.ownerStartSeconds
    || (started.seconds === context.ownerStartSeconds && started.microseconds < context.ownerStartMicroseconds);
}

export function readDarwinProcessListing(): DarwinProcessListing | null {
  const listing = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,pgid=,uid=,tty=,stat='], {
    encoding: 'utf8', stdio: 'pipe', timeout: 2_000, windowsHide: true,
  });
  if (listing.error || listing.status !== 0) return null;
  const entries = new Map<number, DarwinProcessEntry>();
  for (const line of listing.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [pidField, ppidField, pgidField, uidField, ttyField, stateField] = line.trim().split(/\s+/);
    const pid = Number(pidField);
    const ppid = Number(ppidField);
    const pgid = Number(pgidField);
    const uid = Number(uidField);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0
      || !Number.isInteger(pgid) || pgid < 0 || !Number.isInteger(uid) || uid < 0
      || !ttyField || !stateField) return null;
    entries.set(pid, { pid, ppid, pgid, uid, tty: ttyField, stat: stateField });
  }
  return { entries, psPid: listing.pid ?? -1 };
}

function hasControllingTerminal(tty: string): boolean {
  return tty !== '??' && tty !== '?' && tty !== '-' && tty !== 'none' && tty !== '';
}

function hasTerminalOrTerminalAncestor(entry: DarwinProcessEntry, entries: ReadonlyMap<number, DarwinProcessEntry>): boolean {
  let current: DarwinProcessEntry | undefined = entry;
  const seen = new Set<number>();
  while (current && !seen.has(current.pid)) {
    seen.add(current.pid);
    if (hasControllingTerminal(current.tty)) return true;
    if (current.ppid <= 1) return false;
    current = entries.get(current.ppid);
  }
  return false;
}

/**
 * Whether a process with a terminal and a hidden environment, which works in a team path, can come from a hook of the owner. A shell that
 * a user opened, or a pane of tmux, looks the same but has a parent outside the team: the terminal program or the tmux server.
 */
function canComeFromHook(
  entry: DarwinProcessEntry, entries: ReadonlyMap<number, DarwinProcessEntry>, native: NativeProcessReader, context: DarwinFencedHookContext,
): boolean {
  let top = entry;
  const seen = new Set<number>([entry.pid]);
  while (top.ppid > 1 && !seen.has(top.ppid)) {
    const parent = entries.get(top.ppid);
    if (!parent) return true; // it ended since the parent of this process was read
    seen.add(parent.pid);
    top = parent;
  }
  if (top === entry) return true;
  if (top.uid !== process.getuid?.()) return false;
  try {
    const started = native.processStartTime(top.pid);
    if (started === null) return true;
    if (validStart(started) && startedBeforeOwner(started, context)) return false;
    const environment = native.processEnvironment(top.pid);
    if (environment === null) return true;
    if (Array.isArray(environment)) return isMarkedHook(environment, context.marker);
    const cwd = native.processCwd(top.pid);
    return cwd === null || context.teamRoots.some((root) => pathIsWithinRoot(cwd, root));
  } catch {
    return true;
  }
}

/** Git gives its hooks GIT_PREFIX. A tmux server that the owner started has the marker, but not that. */
function isMarkedHook(environment: readonly string[], marker: string): boolean {
  return environment.includes(marker) && environment.some((variable) => variable.startsWith('GIT_PREFIX='));
}

/**
 * The command line of a process, split at spaces because `ps` does not show where an argument ends. Null if it has ended.
 * The title of a shared SSH connection, `ssh: <socket> [mux]`, stays one argument, as Linux shows it.
 */
function readDarwinCommand(pid: number): string[] | null {
  const shown = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], {
    encoding: 'utf8', stdio: 'pipe', timeout: 2_000, windowsHide: true,
  });
  if (shown.error) throw shown.error;
  const command = shown.stdout.trim();
  if (shown.status !== 0 || !command) return null;
  return isAgent([command]) ? [command] : command.split(/\s+/);
}

/** Whether a living Git process with the owner's marker is above this one. */
function hasMarkedGitAbove(
  entry: DarwinProcessEntry, entries: ReadonlyMap<number, DarwinProcessEntry>, marker: string, native: NativeProcessReader,
): boolean {
  const seen = new Set<number>([entry.pid]);
  let current = entries.get(entry.ppid);
  while (current && current.pid > 1 && !seen.has(current.pid)) {
    seen.add(current.pid);
    const environment = native.processEnvironment(current.pid);
    if (environment !== null && (!Array.isArray(environment) || environment.includes(marker))
      && isGit(readDarwinCommand(current.pid)?.[0] ?? '')) return true;
    current = entries.get(current.ppid);
  }
  return false;
}

/**
 * A process that its own environment does not show to be a hook: the marker is missing or hidden, or it has a terminal. As on Linux, cleanup
 * waits for it while a Git process of the owner is above it, unless it is an agent: ending Git would remove the only trace of a hook that
 * cleared its environment. macOS hides the environment of its own Git, also of one that a user runs, so that one counts only in a team path,
 * and for a process with a terminal only if the terminal can come from a hook.
 */
function belowGitState(
  entry: DarwinProcessEntry, entries: ReadonlyMap<number, DarwinProcessEntry>, inTerminal: boolean, native: NativeProcessReader, context: DarwinFencedHookContext,
): 'skip' | 'exited' | 'unknown' {
  const isOwnersGit = ({ pid, uid }: DarwinProcessEntry): boolean => {
    if (uid !== process.getuid?.()) return false;
    let environment: NativeProcessEnvironment | 'failed';
    try {
      environment = native.processEnvironment(pid);
    } catch {
      environment = 'failed';
    }
    if (environment === null) return false;
    if (Array.isArray(environment)) return environment.includes(context.marker) && isGit(readDarwinCommand(pid)?.[0] ?? '');
    const cwd = native.processCwd(pid);
    return cwd !== null && context.teamRoots.some((root) => pathIsWithinRoot(cwd, root)) && isGit(readDarwinCommand(pid)?.[0] ?? '')
      && (!inTerminal || canComeFromHook(entry, entries, native, context));
  };
  const seen = new Set<number>([entry.pid]);
  let current = entries.get(entry.ppid);
  while (current && current.pid > 1 && !seen.has(current.pid)) {
    seen.add(current.pid);
    if (isOwnersGit(current)) {
      const command = readDarwinCommand(entry.pid);
      if (command === null) return 'exited';
      return isAgent(command) ? 'skip' : 'unknown';
    }
    current = entries.get(current.ppid);
  }
  return 'skip';
}

/**
 * A marked process that works outside the team paths, judged as on Linux: an agent, or a process that Git did not start, is
 * skipped; one that runs a hook file is a hook; any other one is not ended, but cleanup waits for it.
 */
function outsideMarkedState(
  entry: DarwinProcessEntry, entries: ReadonlyMap<number, DarwinProcessEntry>, environment: readonly string[], marker: string,
  native: NativeProcessReader,
): 'hook' | 'skip' | 'exited' | 'unknown' {
  const command = readDarwinCommand(entry.pid);
  if (command === null) return 'exited';
  if (isAgent(command)) return 'skip';
  if (!environment.some((variable) => variable.startsWith('GIT_PREFIX='))) {
    return hasMarkedGitAbove(entry, entries, marker, native) ? 'unknown' : 'skip';
  }
  return command.some((argument) => GIT_HOOK_NAMES.has(basename(argument))) ? 'hook' : 'unknown';
}

/** Every ancestor of a process that has a terminal. A tmux server has no terminal of its own, but its panes have one. */
function terminalAncestorPids(entries: ReadonlyMap<number, DarwinProcessEntry>): Set<number> {
  const ancestors = new Set<number>();
  for (const entry of entries.values()) {
    if (!hasControllingTerminal(entry.tty) || entry.stat.startsWith('Z') || entry.stat.startsWith('X')) continue;
    let parent = entry.ppid;
    while (parent > 1 && !ancestors.has(parent)) {
      ancestors.add(parent);
      parent = entries.get(parent)?.ppid ?? 0;
    }
  }
  return ancestors;
}

/** PIDs of this process and its ancestors. They are never ended: a hook can run the shutdown itself. */
function inspectorProcessPids(entries: ReadonlyMap<number, DarwinProcessEntry>): Set<number> {
  const pids = new Set<number>([process.pid]);
  const seen = new Set<number>([process.pid]);
  let current = entries.get(process.pid);
  while (current && current.ppid > 1 && !seen.has(current.ppid)) {
    pids.add(current.ppid);
    seen.add(current.ppid);
    current = entries.get(current.ppid);
  }
  return pids;
}

/**
 * Find marked hooks of the owner that left its process group and session. Only processes of this user that started at
 * or after the owner are considered, and ones of another user below a Git process of the owner, which make the answer unknown. One with a terminal (or an ancestor with one) is never killed: it makes the answer
 * unknown if it has the marker and Git started it, else it is skipped, such as a tmux server of the owner and its panes.
 * A hidden environment is never killed either: inside a team path it makes the answer unknown, elsewhere it is skipped,
 * and so is one in a terminal that does not come from a hook. Below a Git process of the owner, a process without a
 * readable marker makes the answer unknown too. Nothing in the session of `excludedPid` is considered. The exception is that process itself
 * if it got the PID after the owner ended (`pidReused`): a hook can have started it. It is never ended, but cleanup waits for it.
 */
export function inspectDarwinFencedHooks(context: DarwinFencedHookContext, excludedPid?: number, pidReused = false): DarwinFencedHooksInspection {
  const native = darwinProcessReader();
  if (!native) return { status: 'unknown' };
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid === undefined) return { status: 'unknown' };
  const settled = new Set<number>();
  for (let pass = 0; pass < OWNER_DARWIN_SCAN_PASSES; pass += 1) {
    const listing = readDarwinProcessListing();
    if (!listing) return { status: 'unknown' };
    const inspectorPids = inspectorProcessPids(listing.entries);
    const terminalAncestors = terminalAncestorPids(listing.entries);
    const members: OwnerGroupMember[] = [];
    let exited = false;
    for (const entry of listing.entries.values()) {
      if (entry.pid <= 1 || entry.pid === listing.psPid || entry.pid === process.pid || settled.has(entry.pid)) continue;
      if (entry.stat.startsWith('Z') || entry.stat.startsWith('X')) continue;
      if (entry.uid !== uid) {
        // A hook can change its user while Git waits for it. Its environment cannot be read then, but Git above it shows whose it is.
        let below: 'skip' | 'exited' | 'unknown';
        try {
          below = belowGitState(entry, listing.entries, hasTerminalOrTerminalAncestor(entry, listing.entries), native, context);
        } catch {
          return { status: 'unknown' };
        }
        if (below === 'unknown') return { status: 'unknown' };
        if (below === 'exited') exited = true;
        else settled.add(entry.pid);
        continue;
      }
      let isReplacement = false;
      if (excludedPid !== undefined) {
        // A process with the reused PID of the owner can be in the session of an older hook that started it.
        const session = native.processSession?.(entry.pid);
        if (session === undefined ? entry.pid === excludedPid || entry.pgid === excludedPid : session === excludedPid) {
          if (!pidReused || entry.pid !== excludedPid) continue;
          isReplacement = true;
        }
      }
      const inTerminal = hasTerminalOrTerminalAncestor(entry, listing.entries);
      let started: ProcessStart | null;
      try {
        started = native.processStartTime(entry.pid);
      } catch {
        return { status: 'unknown' };
      }
      if (started === null) {
        exited = true;
        continue;
      }
      if (!validStart(started)) return { status: 'unknown' };
      if (startedBeforeOwner(started, context)) {
        settled.add(entry.pid);
        continue;
      }
      let environment: NativeProcessEnvironment | 'failed';
      try {
        environment = native.processEnvironment(entry.pid);
      } catch {
        environment = 'failed';
      }
      if (environment === null) {
        exited = true;
        continue;
      }
      if (inTerminal || !Array.isArray(environment) || !environment.includes(context.marker)) {
        let below: 'skip' | 'exited' | 'unknown';
        try {
          below = belowGitState(entry, listing.entries, inTerminal, native, context);
        } catch {
          return { status: 'unknown' };
        }
        if (below === 'unknown') return { status: 'unknown' };
        if (below === 'exited') {
          exited = true;
          continue;
        }
      }
      if (inspectorPids.has(entry.pid)) {
        // A hook or Git of the owner that runs this shutdown can go on after it, so cleanup waits for it.
        try {
          if (Array.isArray(environment) && environment.includes(context.marker)
            && (isMarkedHook(environment, context.marker) || hasMarkedGitAbove(entry, listing.entries, context.marker, native)
              || isGit(readDarwinCommand(entry.pid)?.[0] ?? ''))) return { status: 'unknown' };
        } catch {
          return { status: 'unknown' };
        }
        settled.add(entry.pid);
        continue;
      }
      if (inTerminal && Array.isArray(environment)) {
        // Such a hook can still change refs after it took a terminal.
        if (isMarkedHook(environment, context.marker)) return { status: 'unknown' };
        settled.add(entry.pid);
        continue;
      }
      if (Array.isArray(environment)) {
        if (!environment.includes(context.marker)) {
          settled.add(entry.pid);
          continue;
        }
        let outside: 'hook' | 'skip' | 'exited' | 'unknown';
        try {
          const cwd = native.processCwd(entry.pid);
          if (cwd === null) outside = 'exited';
          else if (typeof cwd !== 'string') outside = 'unknown';
          else if (context.teamRoots.some((root) => pathIsWithinRoot(cwd, root))) {
            const command = readDarwinCommand(entry.pid);
            // An agent that a hook started serves other repositories too.
            outside = command === null ? 'exited' : isAgent(command) ? 'skip' : 'hook';
          } else outside = outsideMarkedState(entry, listing.entries, environment, context.marker, native);
          // A tmux server holds a user's sessions. One that a hook started looks like a hook, so cleanup waits for it.
          if (outside === 'hook' && terminalAncestors.has(entry.pid)) {
            outside = isMarkedHook(environment, context.marker)
              || hasMarkedGitAbove(entry, listing.entries, context.marker, native) ? 'unknown' : 'skip';
          }
        } catch {
          return { status: 'unknown' };
        }
        if (outside === 'unknown') return { status: 'unknown' };
        if (outside === 'exited') {
          exited = true;
          continue;
        }
        if (outside === 'skip') {
          settled.add(entry.pid);
          continue;
        }
        let rechecked: ProcessStart | null;
        try {
          rechecked = native.processStartTime(entry.pid);
        } catch {
          return { status: 'unknown' };
        }
        if (rechecked === null) {
          exited = true;
          continue;
        }
        if (!validStart(rechecked)) return { status: 'unknown' };
        if (rechecked.seconds !== started.seconds || rechecked.microseconds !== started.microseconds) {
          exited = true;
          continue;
        }
        if (isReplacement) {
          try {
            if (isMarkedHook(environment, context.marker)
              || hasMarkedGitAbove(entry, listing.entries, context.marker, native)) return { status: 'unknown' };
          } catch {
            return { status: 'unknown' };
          }
          settled.add(entry.pid);
          continue;
        }
        let startedByGit: boolean;
        try {
          startedByGit = isMarkedHook(environment, context.marker) || hasMarkedGitAbove(entry, listing.entries, context.marker, native);
        } catch {
          return { status: 'unknown' };
        }
        members.push({
          pid: entry.pid,
          session: entry.pid,
          startTicks: 0,
          hookMarker: context.marker,
          startedByGit,
          startIdentity: formatDarwinStart(rechecked),
        });
        continue;
      }
      let cwd: string | null;
      try {
        cwd = native.processCwd(entry.pid);
      } catch {
        return { status: 'unknown' };
      }
      if (cwd === null) {
        exited = true;
        continue;
      }
      if (typeof cwd !== 'string') return { status: 'unknown' };
      if (context.teamRoots.some((root) => pathIsWithinRoot(cwd, root))
        && (!inTerminal || canComeFromHook(entry, listing.entries, native, context))) {
        // As on Linux, an agent is known by its command line, which stays readable.
        let command: string[] | null;
        try {
          command = readDarwinCommand(entry.pid);
        } catch {
          return { status: 'unknown' };
        }
        if (command === null) {
          exited = true;
          continue;
        }
        if (!isAgent(command)) return { status: 'unknown' };
      }
      settled.add(entry.pid);
    }
    if (members.length > 0) return { status: 'alive', members };
    if (!exited) return { status: 'stopped' };
  }
  return { status: 'unknown', unsettled: true };
}

/** Whether a process that macOS gave no data for has ended. It also gives none when a read fails. Throws when the list cannot be read. */
function hasEnded(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
  }
  const listing = readDarwinProcessListing();
  if (!listing) throw new Error('The processes cannot be read');
  return /^[ZX]/.test(listing.entries.get(pid)?.stat ?? 'X');
}

/** The start of a process, null once it has ended. Throws when macOS cannot tell. */
export function darwinStartOf(pid: number): string | null {
  const native = darwinProcessReader();
  if (!native) throw new Error('The processes cannot be read');
  const started = native.processStartTime(pid);
  if (validStart(started)) return formatDarwinStart(started);
  if (!hasEnded(pid)) throw new Error(`The start of process ${pid} cannot be read`);
  return null;
}

/** As isGitOrBelow() on Linux, for these processes at once. Throws when the processes cannot be read. */
export function darwinGitOrBelow(pids: readonly number[], marker: string): number[] {
  const [native, listing] = [darwinProcessReader(), readDarwinProcessListing()];
  if (!native || !listing) throw new Error('The processes cannot be read');
  return pids.filter((pid) => {
    const entry = listing.entries.get(pid);
    if (!entry || /^[ZX]/.test(entry.stat)) return false;
    const environment = native.processEnvironment(pid);
    return (Array.isArray(environment) && isMarkedHook(environment, marker)) || isGit(readDarwinCommand(pid)?.[0] ?? '')
      || hasMarkedGitAbove(entry, listing.entries, marker, native);
  });
}

/** So many lists of processes are read while a hook ends right after each of them. */
const HOOK_LOOKS = 5;

/** As hookDescendants() on Linux: the processes that these hooks started and that still run. Throws when macOS cannot tell. */
export function darwinHookDescendants(members: readonly OwnerGroupMember[]): OwnerGroupMember[] {
  if (members.length === 0) return [];
  const native = darwinProcessReader();
  if (!native) throw new Error('The processes cannot be read');
  const identityOf = darwinStartOf;
  let listing: DarwinProcessListing | null;
  let starts: Map<number, string | null>;
  let looks = 0;
  do {
    listing = readDarwinProcessListing();
    if (!listing || looks === HOOK_LOOKS) throw new Error('The processes cannot be read');
    looks += 1;
    const { entries } = listing;
    starts = new Map(members.filter(({ pid }) => entries.has(pid)).map(({ pid }) => [pid, identityOf(pid)]));
    // One that ended since the list was read can have been the hook or another process with its PID. A new list shows which.
  } while (Array.from(starts.values()).includes(null));
  // A process with the PID and another start time is not the hook, also once it has ended, and neither are its children.
  const known = new Map(members.filter(({ pid, startIdentity }) => !starts.has(pid) || starts.get(pid) === startIdentity).map((member) => [member.pid, member]));
  const sessions = new Map(Array.from(listing.entries.keys(), (pid) => [pid, native.processSession?.(pid) ?? 0]));
  const found: OwnerGroupMember[] = [];
  const { entries } = listing;
  const isInSessionOfKnown = (session: number): boolean => Array.from(known.keys()).some((pid) => entries.has(pid) && sessions.get(pid) === session);
  let unclear: number | undefined;
  for (let size = -1; size !== known.size;) {
    size = known.size;
    unclear = undefined;
    for (const { pid, ppid, stat } of listing.entries.values()) {
      if (pid === process.pid || pid === listing.psPid || known.has(pid) || /^[ZX]/.test(stat)) continue;
      const from = known.get(ppid) ?? known.get(sessions.get(pid)!);
      if (!from) continue;
      const [startIdentity, command] = [identityOf(pid), readDarwinCommand(pid)];
      if (command === null && !hasEnded(pid)) throw new Error(`The command of process ${pid} cannot be read`);
      if (startIdentity === null || command === null || isAgent(command)) continue;
      // As on Linux: the PID of the hook can have been that of another session leader since.
      if (!entries.has(from.pid) && !isInSessionOfKnown(sessions.get(pid)!)) {
        const environment = native.processEnvironment(pid);
        if (!Array.isArray(environment) || !environment.includes(from.hookMarker ?? '')) {
          if (!hasEnded(pid)) unclear = pid;
          continue;
        }
      }
      const member = { pid, session: sessions.get(pid)!, startTicks: 0, hookMarker: from.hookMarker, startedByGit: from.startedByGit, startIdentity };
      known.set(pid, member);
      found.push(member);
    }
  }
  if (unclear !== undefined) throw new Error(`Nothing shows whether a hook started process ${unclear}`);
  return found;
}

/** As runningHooks() on Linux: the hooks of the owner that an earlier scan found and that still run, also where a scan no longer knows them. */
export function runningDarwinHooks(members: readonly OwnerGroupMember[]): RunningHooks | 'unknown' {
  const native = darwinProcessReader();
  if (!native) return 'unknown';
  try {
    const left = members.filter(({ pid, startIdentity }) => {
      const started = native.processStartTime(pid);
      if (validStart(started) && formatDarwinStart(started) !== startIdentity) return false;
      const command = started === null ? null : readDarwinCommand(pid);
      if (command !== null) return !isAgent(command);
      if (!hasEnded(pid)) throw new Error(`Process ${pid} cannot be read`);
      return false;
    });
    if (left.length === 0) return { toEnd: [], held: [] };
    const listing = readDarwinProcessListing();
    if (!listing) return 'unknown';
    const ancestors = terminalAncestorPids(listing.entries);
    const live = left.filter(({ pid }) => !/^[ZX]/.test(listing.entries.get(pid)?.stat ?? 'X'));
    const inTerminal = ({ pid }: OwnerGroupMember): boolean => ancestors.has(pid) || hasTerminalOrTerminalAncestor(listing.entries.get(pid)!, listing.entries);
    return { toEnd: live.filter((member) => !inTerminal(member)), held: live.filter((member) => member.startedByGit && inTerminal(member)) };
  } catch {
    return 'unknown';
  }
}

/** Ends the running hooks of these. */
export function endVerifiedDarwinHooks(members: readonly OwnerGroupMember[]): 'killed' | 'none' | 'unknown' {
  const running = runningDarwinHooks(members);
  return running === 'unknown' || running.held.length > 0 ? 'unknown' : killOwnerDarwinFencedHooks(running.toEnd);
}

/** Kill, stop or resume fenced hooks that left the owner's session after re-reading their start time right before the signal. A scan has verified them: one can clear its marker after that. */
export function killOwnerDarwinFencedHooks(
  members: readonly OwnerGroupMember[], signal: 'SIGKILL' | 'SIGSTOP' | 'SIGCONT' = 'SIGKILL',
): 'killed' | 'none' | 'unknown' {
  const native = darwinProcessReader();
  if (!native) return 'unknown';
  let killed = false;
  for (const member of members) {
    if (member.pid <= 1 || member.pid === process.pid || member.hookMarker === undefined) continue;
    if (member.startIdentity === undefined) return 'unknown';
    let started: ProcessStart | null;
    try {
      started = native.processStartTime(member.pid);
      if (started === null && hasEnded(member.pid)) continue;
    } catch {
      return 'unknown';
    }
    if (!validStart(started)) return 'unknown';
    if (formatDarwinStart(started) !== member.startIdentity) return 'unknown';
    try {
      process.kill(member.pid, signal);
      killed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return 'unknown';
    }
  }
  return killed ? 'killed' : 'none';
}

export function darwinFencedHookContextFor(
  processStartedAt: string,
  serviceOwnerStartedAt: string | undefined,
  teamPaths: readonly string[],
  instanceId: string | undefined,
): DarwinFencedHookContext | undefined {
  if (!instanceId || teamPaths.length === 0) return undefined;
  const teamRoots = normalizeProcessRoots(teamPaths);
  if (teamRoots.length === 0) return undefined;
  const strict = isValidStrictProcessStartIdentity(serviceOwnerStartedAt, 'darwin')
    ? serviceOwnerStartedAt
    : isValidStrictProcessStartIdentity(processStartedAt, 'darwin') ? processStartedAt : undefined;
  if (strict === undefined) return undefined;
  const match = /^darwin:([1-9]\d*):(\d+)$/.exec(strict);
  if (!match) return undefined;
  const ownerStartSeconds = Number(match[1]);
  const ownerStartMicroseconds = Number(match[2]);
  if (!Number.isSafeInteger(ownerStartSeconds) || !Number.isSafeInteger(ownerStartMicroseconds)
    || ownerStartMicroseconds <= 0 || ownerStartMicroseconds >= 1_000_000) return undefined;
  return {
    marker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId}`,
    ownerStartSeconds,
    ownerStartMicroseconds,
    teamRoots,
  };
}

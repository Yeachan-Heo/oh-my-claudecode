// macOS Git hooks of a detached owner that called setsid() left its process group and session: how a scan finds them
// by environment marker, team path, start time and terminal ancestry, and how they are ended.
import { spawnSync } from 'node:child_process';

import { getNativeContainedFs, type NativeContainedFs, type NativeProcessEnvironment } from '../graph/runtime/native-contained-fs.js';
import { normalizeProcessRoots, pathIsWithinRoot, RESIDENT_RUNTIME_INSTANCE_ENV_KEY } from './scale-up-descendants.js';
import { isValidStrictProcessStartIdentity } from './team-owner-epoch.js';
import type { OwnerGroupMember } from './runtime-owner-fenced-hooks.js';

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
  | { status: 'unknown' };

type NativeProcessReader = Pick<NativeContainedFs, 'processStartTime' | 'processEnvironment' | 'processCwd'>;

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

function readDarwinProcessListing(): DarwinProcessListing | null {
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

/** PIDs of this process and its ancestors; never a hook left behind by the owner. */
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
 * or after the owner are considered. One with a terminal (or an ancestor with one) is never killed: it makes the answer
 * unknown if it has the marker and Git started it, else it is skipped, such as a tmux server of the owner and its panes.
 * A hidden environment is never killed either: inside a team path it makes the answer unknown, elsewhere it is skipped.
 */
export function inspectDarwinFencedHooks(context: DarwinFencedHookContext): DarwinFencedHooksInspection {
  const native = darwinProcessReader();
  if (!native) return { status: 'unknown' };
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid === undefined) return { status: 'unknown' };
  const settled = new Set<number>();
  for (let pass = 0; pass < OWNER_DARWIN_SCAN_PASSES; pass += 1) {
    const listing = readDarwinProcessListing();
    if (!listing) return { status: 'unknown' };
    const inspectorPids = inspectorProcessPids(listing.entries);
    const members: OwnerGroupMember[] = [];
    let exited = false;
    for (const entry of listing.entries.values()) {
      if (entry.pid <= 1 || entry.pid === listing.psPid || inspectorPids.has(entry.pid) || settled.has(entry.pid)) continue;
      if (entry.stat.startsWith('Z') || entry.stat.startsWith('X')) continue;
      if (entry.uid !== uid) continue;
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
      if (inTerminal) {
        // Git gives its hooks GIT_PREFIX. Such a hook can still change refs after it took a terminal.
        if (Array.isArray(environment) && environment.includes(context.marker)
          && environment.some((variable) => variable.startsWith('GIT_PREFIX='))) return { status: 'unknown' };
        settled.add(entry.pid);
        continue;
      }
      if (Array.isArray(environment)) {
        if (!environment.includes(context.marker)) {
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
        members.push({
          pid: entry.pid,
          session: entry.pid,
          startTicks: 0,
          hookMarker: context.marker,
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
      if (context.teamRoots.some((root) => pathIsWithinRoot(cwd, root))) return { status: 'unknown' };
      settled.add(entry.pid);
    }
    if (members.length > 0) return { status: 'alive', members };
    if (!exited) return { status: 'stopped' };
  }
  return { status: 'unknown' };
}

/** Kill fenced hooks that left the owner's session after re-reading their start time and marker right before the signal. */
export function killOwnerDarwinFencedHooks(members: readonly OwnerGroupMember[]): 'killed' | 'none' | 'unknown' {
  const native = darwinProcessReader();
  if (!native) return 'unknown';
  let killed = false;
  for (const member of members) {
    if (member.pid <= 1 || member.pid === process.pid || member.hookMarker === undefined) continue;
    if (member.startIdentity === undefined) return 'unknown';
    let started: ProcessStart | null;
    try {
      started = native.processStartTime(member.pid);
    } catch {
      return 'unknown';
    }
    if (started === null) continue;
    if (!validStart(started)) return 'unknown';
    if (formatDarwinStart(started) !== member.startIdentity) return 'unknown';
    let environment: NativeProcessEnvironment;
    try {
      environment = native.processEnvironment(member.pid);
    } catch {
      return 'unknown';
    }
    if (!Array.isArray(environment) || !environment.includes(member.hookMarker)) return 'unknown';
    try {
      process.kill(member.pid, 'SIGKILL');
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

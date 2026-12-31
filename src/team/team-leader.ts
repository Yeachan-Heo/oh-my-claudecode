import { hostProcess, machineIdNow, pidNamespaceNow, processInfo, windowsProcessInfo } from '../../scripts/lib/session-recover.mjs';
import { resolveHostPid } from '../../scripts/lib/session-owner.mjs';
import { hostBootNow, isTeamFromEarlierBoot, readBootId } from './host-boot.js';
import {
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  isValidStrictProcessStartIdentity,
  PROCESS_START_PROBE_TIMEOUT_MS,
} from './team-owner-epoch.js';
import type { TeamConfig, TeamLeaderProcess } from './types.js';

type HostBoot = NonNullable<TeamConfig['host_boot']>;

/**
 * The strict start identity of `pid`, or null. On Windows the probe is one PowerShell call that `timeoutMs` bounds. It yields the same
 * `win32:<ticks>` token as the strict probe, so a bounded read compares equal to an unbounded one.
 */
function strictStartIdentity(pid: number, timeoutMs?: number): string | null {
  if (process.platform !== 'win32') return currentStrictProcessStartIdentity(pid);
  const identity = currentProcessStartIdentity(pid, timeoutMs);
  return identity !== null && isValidStrictProcessStartIdentity(identity) ? identity : null;
}

/** The strict start identity of a process, bounded by the hook probe timeout, or null. Never throws. */
function readStartIdentity(pid: number): string | null {
  try {
    return strictStartIdentity(pid, PROCESS_START_PROBE_TIMEOUT_MS);
  } catch {
    return null;
  }
}

/**
 * The machine id a leader record names: the id host-boot.ts records. On macOS that id comes from a process (ioreg), which a hook does
 * not start, so the record keeps null there.
 */
function recordedMachineId(): string | null {
  return process.platform === 'darwin' ? null : machineIdNow();
}

/**
 * The process that runs the leader session as a team records it. Undefined when its strict start identity cannot be read within
 * `timeoutMs` (the hook probe timeout by default). Never throws.
 */
export function leaderProcessOf(pid: number, timeoutMs: number = PROCESS_START_PROBE_TIMEOUT_MS): TeamLeaderProcess | undefined {
  try {
    const startIdentity = strictStartIdentity(pid, timeoutMs);
    if (startIdentity === null || !isValidStrictProcessStartIdentity(startIdentity)) return undefined;
    return {
      pid,
      start_identity: startIdentity,
      boot_id: readBootId(),
      pid_namespace: pidNamespaceNow(),
      machine_id: recordedMachineId(),
    };
  } catch {
    return undefined;
  }
}

/** What a hook could read of the leader process. `pid` is always known; `process` is absent when its start identity is unreadable. */
export interface LeaderReading {
  pid: number;
  process?: TeamLeaderProcess;
}

/** The host pid of the session, as the session owner reads it (resolveHostPid), and the process that pid names as a team records it. */
export function readLeaderReading(): LeaderReading {
  const pid = resolveHostPid();
  const leaderProcess = leaderProcessOf(pid);
  return leaderProcess ? { pid, process: leaderProcess } : { pid };
}

/**
 * The leader process of a team started from a command. A valid OMC_SESSION_OWNER_PID names it; otherwise it is the claude host among the
 * ancestors of this process. The parent process is not used: when the command runs in a tool's shell, that shell would be recorded as the
 * leader. `timeoutMs` bounds the Windows probes, so a caller with a time budget (the SessionStart hook) passes it. Undefined when there is
 * no host, the chain cannot be read, or the host's start identity cannot be read. Never throws.
 */
export function currentLeaderProcess(timeoutMs?: number): TeamLeaderProcess | undefined {
  try {
    // Same rule as resolveHostPid in session-owner.mjs.
    const configured = Number(process.env.OMC_SESSION_OWNER_PID);
    if (Number.isSafeInteger(configured) && configured > 1) return leaderProcessOf(configured, timeoutMs);
    // The search reads the process chain; on Windows each link is one PowerShell call, so each one is bounded as well.
    const lookup = timeoutMs !== undefined && process.platform === 'win32'
      ? (pid: number) => windowsProcessInfo(pid, timeoutMs)
      : processInfo;
    const host = hostProcess(process.ppid, lookup);
    return host ? leaderProcessOf(host.pid, timeoutMs) : undefined;
  } catch {
    return undefined;
  }
}

export type TeamLeaderState = 'alive' | 'dead' | 'unknown';
export type TeamLeaderReason = 'previous_boot' | 'no_record' | 'foreign_host' | 'process_ended' | 'same_process' | 'unreadable';

export interface TeamLeaderDescription {
  state: TeamLeaderState;
  reason: TeamLeaderReason;
}

/** The reads describeTeamLeader makes. The default reads the live host; tests substitute each one. */
export interface TeamLeaderReaders {
  hostBoot: () => HostBoot;
  bootId: () => string | null;
  pidNamespace: () => string | null;
  processEnded: (leader: TeamLeaderProcess) => boolean;
  startIdentity: (pid: number) => string | null;
}

/**
 * Whether the recorded process is proven ended: its pid is gone, or the pid now has a valid strict identity that differs. An unreadable
 * or timed-out identity is never proof of death.
 */
function leaderProcessEnded(leader: TeamLeaderProcess): boolean {
  if (!Number.isSafeInteger(leader.pid) || leader.pid < 1 || !isValidStrictProcessStartIdentity(leader.start_identity)) return false;
  try {
    process.kill(leader.pid, 0);
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
  const observed = strictStartIdentity(leader.pid, PROCESS_START_PROBE_TIMEOUT_MS);
  return observed !== null && isValidStrictProcessStartIdentity(observed) && observed !== leader.start_identity;
}

const DEFAULT_READERS: TeamLeaderReaders = {
  hostBoot: hostBootNow,
  bootId: readBootId,
  pidNamespace: pidNamespaceNow,
  processEnded: (leader) => {
    try {
      return leaderProcessEnded(leader);
    } catch {
      return false;
    }
  },
  startIdentity: readStartIdentity,
};

/**
 * Whether the leader process of a team is alive, judged by the rules in order; the first one that applies decides.
 * A leader record that names another machine is unknown, whatever its pid says. A record of this boot whose strict start identity matches
 * is alive, even when the team itself was started on an earlier boot: the identity names one incarnation, boot included. A team from an
 * earlier boot is otherwise dead, unless its leader record belongs to this boot. A record without a boot id belongs to this boot when its
 * start identity matches; when that identity cannot be read, the result is unknown unless the process is proven ended. Anything that
 * cannot be compared is unknown, never dead.
 */
export function describeTeamLeader(
  config: Pick<TeamConfig, 'host_boot' | 'leader_process'>,
  readers: TeamLeaderReaders = DEFAULT_READERS,
): TeamLeaderDescription {
  const now = readers.hostBoot();
  const leader = config.leader_process;
  if (config.host_boot && config.host_boot.machine_id !== now.machine_id) return { state: 'unknown', reason: 'foreign_host' };
  if (leader && typeof leader.machine_id === 'string' && leader.machine_id !== now.machine_id) {
    return { state: 'unknown', reason: 'foreign_host' };
  }

  // Read at most once per call. Only the leader record is ever passed in, so the pid is always the leader's.
  let startRead: { identity: string | null } | undefined;
  const startNow = (pid: number): string | null => (startRead ??= { identity: readers.startIdentity(pid) }).identity;

  const namespace = readers.pidNamespace();
  const sameNamespace = (record: TeamLeaderProcess): boolean =>
    record.pid_namespace === null || namespace === null || record.pid_namespace === namespace;

  if (leader && (leader.boot_id === null || leader.boot_id === readers.bootId()) && sameNamespace(leader)
    && startNow(leader.pid) === leader.start_identity) {
    return { state: 'alive', reason: 'same_process' };
  }

  if (isTeamFromEarlierBoot(config, now)) {
    if (!leader) return { state: 'dead', reason: 'previous_boot' };
    if (leader.boot_id !== null) {
      if (leader.boot_id !== readers.bootId()) return { state: 'dead', reason: 'previous_boot' };
    } else {
      const start = startNow(leader.pid);
      if (start === null) {
        // The record cannot be placed in this boot, so the team is not dead unless its process is proven ended.
        if (!readers.processEnded(leader)) return { state: 'unknown', reason: 'unreadable' };
        return { state: 'dead', reason: 'previous_boot' };
      }
      if (start !== leader.start_identity) return { state: 'dead', reason: 'previous_boot' };
    }
  }

  if (!leader) return { state: 'unknown', reason: 'no_record' };

  const bootId = readers.bootId();
  if (leader.boot_id !== null && bootId !== null && leader.boot_id !== bootId) return { state: 'unknown', reason: 'foreign_host' };
  if (!sameNamespace(leader)) return { state: 'unknown', reason: 'foreign_host' };

  if (readers.processEnded(leader)) return { state: 'dead', reason: 'process_ended' };

  if (startNow(leader.pid) === leader.start_identity) return { state: 'alive', reason: 'same_process' };
  return { state: 'unknown', reason: 'unreadable' };
}

export function observeTeamLeader(
  config: Pick<TeamConfig, 'host_boot' | 'leader_process'>,
  readers?: TeamLeaderReaders,
): TeamLeaderState {
  return describeTeamLeader(config, readers).state;
}

/**
 * The leader process a team records after a leader rebind. A readable process wins, except that a resume of the same session keeps the
 * recorded process while it is alive and the reading names another pid. Without a readable process, a resume keeps the recorded process
 * only when the reading names the same pid; a hand-over to another session, or a dead or unknown recorded process, clears it.
 */
export function nextLeaderProcess(
  config: Pick<TeamConfig, 'host_boot' | 'leader_process'>,
  reading: LeaderReading,
  sameSession: boolean,
  readers: TeamLeaderReaders = DEFAULT_READERS,
): TeamLeaderProcess | undefined {
  const current = config.leader_process;
  if (sameSession && current && reading.pid !== current.pid && describeTeamLeader(config, readers).state === 'alive') return current;
  if (reading.process) return reading.process;
  if (sameSession && current && reading.pid === current.pid) return current;
  return undefined;
}

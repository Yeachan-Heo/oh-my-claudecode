import { readFileSync } from 'node:fs';
import { machineIdNow, pidNamespaceNow } from '../../scripts/lib/session-recover.mjs';
import { resolveHostPid } from '../../scripts/lib/session-owner.mjs';
import { hostBootNow, isTeamFromEarlierBoot } from './host-boot.js';
import {
  currentProcessStartIdentity,
  isProcessIdentityDead,
  isValidProcessStartIdentity,
  PROCESS_START_PROBE_TIMEOUT_MS,
} from './team-owner-epoch.js';
import type { TeamConfig, TeamLeaderProcess } from './types.js';

type HostBoot = NonNullable<TeamConfig['host_boot']>;

const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

function currentBootId(): string | null {
  if (process.platform !== 'linux') return null;
  try {
    return readFileSync(BOOT_ID_PATH, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** The start identity of a process, or null when the probe fails, times out or gives an invalid token. Never throws. */
function readStartIdentity(pid: number): string | null {
  try {
    const identity = currentProcessStartIdentity(pid, PROCESS_START_PROBE_TIMEOUT_MS);
    return isValidProcessStartIdentity(identity) ? identity : null;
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

/** The process that runs the leader session as a team records it. Undefined when its start identity cannot be read. Never throws. */
export function leaderProcessOf(pid: number): TeamLeaderProcess | undefined {
  try {
    const startIdentity = readStartIdentity(pid);
    if (startIdentity === null) return undefined;
    return {
      pid,
      start_identity: startIdentity,
      boot_id: currentBootId(),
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

export function currentLeaderProcess(): TeamLeaderProcess | undefined {
  return readLeaderReading().process;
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

const DEFAULT_READERS: TeamLeaderReaders = {
  hostBoot: hostBootNow,
  bootId: currentBootId,
  pidNamespace: pidNamespaceNow,
  processEnded: (leader) => {
    try {
      return isProcessIdentityDead({ pid: leader.pid, process_started_at: leader.start_identity }, PROCESS_START_PROBE_TIMEOUT_MS);
    } catch {
      return false;
    }
  },
  startIdentity: readStartIdentity,
};

/**
 * Whether the leader process of a team is alive, judged by the rules in order; the first one that applies decides.
 * A leader record that names another machine is unknown, whatever its pid says. A team from an earlier boot is dead, unless its leader
 * record belongs to this boot. Anything that cannot be compared is unknown, never dead.
 */
export function describeTeamLeader(
  config: Pick<TeamConfig, 'host_boot' | 'leader_process'>,
  readers: TeamLeaderReaders = DEFAULT_READERS,
): TeamLeaderDescription {
  const now = readers.hostBoot();
  const leader = config.leader_process;
  if (leader && typeof leader.machine_id === 'string' && leader.machine_id !== now.machine_id) {
    return { state: 'unknown', reason: 'foreign_host' };
  }

  // Probed at most once: the start identity decides whether a record without a boot id belongs to this boot, and whether it is alive.
  // Only the leader record is ever passed in.
  let sameStart: boolean | undefined;
  const hasRecordedStart = (current: TeamLeaderProcess): boolean =>
    (sameStart ??= readers.startIdentity(current.pid) === current.start_identity);
  const fromThisBoot = (current: TeamLeaderProcess): boolean =>
    current.boot_id !== null ? current.boot_id === readers.bootId() : hasRecordedStart(current);
  if (isTeamFromEarlierBoot(config, now) && !(leader && fromThisBoot(leader))) return { state: 'dead', reason: 'previous_boot' };

  if (!leader) return { state: 'unknown', reason: 'no_record' };

  const bootId = readers.bootId();
  if (leader.boot_id !== null && bootId !== null && leader.boot_id !== bootId) return { state: 'unknown', reason: 'foreign_host' };

  const namespace = readers.pidNamespace();
  if (leader.pid_namespace !== null && namespace !== null && leader.pid_namespace !== namespace) return { state: 'unknown', reason: 'foreign_host' };

  if (readers.processEnded(leader)) return { state: 'dead', reason: 'process_ended' };

  if (hasRecordedStart(leader)) return { state: 'alive', reason: 'same_process' };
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

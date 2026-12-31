import { readFileSync } from 'node:fs';
import { hostProcess, pidNamespaceNow } from '../../scripts/lib/session-recover.mjs';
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

/** The process that runs the leader session as a team records it. Undefined when its start identity cannot be read. Never throws. */
export function leaderProcessOf(pid: number): TeamLeaderProcess | undefined {
  try {
    const startIdentity = readStartIdentity(pid);
    if (startIdentity === null) return undefined;
    return { pid, start_identity: startIdentity, boot_id: currentBootId(), pid_namespace: pidNamespaceNow() };
  } catch {
    return undefined;
  }
}

/** The pid of the claude host of this process, or undefined when no host is found or the process chain cannot be read. */
export function currentLeaderPid(): number | undefined {
  try {
    return hostProcess(process.ppid)?.pid;
  } catch {
    return undefined;
  }
}

/** What a hook could read of the leader process. `pid` can be known while `process` is not, when its start identity is unreadable. */
export interface LeaderReading {
  pid?: number;
  process?: TeamLeaderProcess;
}

export function readLeaderReading(): LeaderReading {
  const pid = currentLeaderPid();
  if (pid === undefined) return {};
  const leaderProcess = leaderProcessOf(pid);
  return leaderProcess ? { pid, process: leaderProcess } : { pid };
}

export function currentLeaderProcess(): TeamLeaderProcess | undefined {
  return readLeaderReading().process;
}

/**
 * The leader process a team records after a leader rebind. A readable process wins. Without one, a resume of the same session keeps the
 * recorded process only when the reading names the same pid; a hand-over to another session, or an unknown pid, clears it.
 */
export function nextLeaderProcess(
  current: TeamLeaderProcess | undefined,
  reading: LeaderReading,
  sameSession: boolean,
): TeamLeaderProcess | undefined {
  if (reading.process) return reading.process;
  if (sameSession && reading.pid !== undefined && current?.pid === reading.pid) return current;
  return undefined;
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
 * A team from an earlier boot is dead. Anything that cannot be compared is unknown, never dead.
 */
export function describeTeamLeader(
  config: Pick<TeamConfig, 'host_boot' | 'leader_process'>,
  readers: TeamLeaderReaders = DEFAULT_READERS,
): TeamLeaderDescription {
  const now = readers.hostBoot();
  if (isTeamFromEarlierBoot(config, now)) return { state: 'dead', reason: 'previous_boot' };

  const leader = config.leader_process;
  if (!leader) return { state: 'unknown', reason: 'no_record' };

  const bootId = readers.bootId();
  if (leader.boot_id !== null && bootId !== null && leader.boot_id !== bootId) return { state: 'unknown', reason: 'foreign_host' };

  const namespace = readers.pidNamespace();
  if (leader.pid_namespace !== null && namespace !== null && leader.pid_namespace !== namespace) return { state: 'unknown', reason: 'foreign_host' };

  if (readers.processEnded(leader)) return { state: 'dead', reason: 'process_ended' };

  const observed = readers.startIdentity(leader.pid);
  if (observed !== null && observed === leader.start_identity) return { state: 'alive', reason: 'same_process' };
  return { state: 'unknown', reason: 'unreadable' };
}

export function observeTeamLeader(
  config: Pick<TeamConfig, 'host_boot' | 'leader_process'>,
  readers?: TeamLeaderReaders,
): TeamLeaderState {
  return describeTeamLeader(config, readers).state;
}

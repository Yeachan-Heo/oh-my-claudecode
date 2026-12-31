import { hostProcess, pidNamespaceNow } from '../../scripts/lib/session-recover.mjs';
import { hostBootNow, isTeamFromEarlierBoot, readBootId } from './host-boot.js';
import { currentStrictProcessStartIdentity, observeProcessIdentity } from './team-owner-epoch.js';
import type { TeamConfig, TeamLeaderProcess } from './types.js';

export type TeamLeaderState = 'alive' | 'dead' | 'unknown';

export type TeamLeaderReason = 'previous_boot' | 'no_record' | 'foreign_host' | 'process_ended' | 'same_process' | 'unreadable';

export interface TeamLeaderDescription {
  state: TeamLeaderState;
  reason: TeamLeaderReason;
}

/** The leader process record of a process on this host. Undefined when its strict start identity cannot be read. */
export function leaderProcessOf(pid: number): TeamLeaderProcess | undefined {
  const startIdentity = currentStrictProcessStartIdentity(pid);
  if (startIdentity === null) return undefined;
  return {
    pid,
    start_identity: startIdentity,
    boot_id: readBootId(),
    pid_namespace: pidNamespaceNow(),
  };
}

/** The process that runs the session calling this code: the claude host above this process. Undefined when it cannot be found. */
export function currentLeaderProcess(): TeamLeaderProcess | undefined {
  try {
    const host = hostProcess(process.ppid);
    return host ? leaderProcessOf(host.pid) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the process a team recorded as its leader still runs, as far as this host can tell. */
export function describeTeamLeader(config: Pick<TeamConfig, 'host_boot' | 'leader_process'>): TeamLeaderDescription {
  const now = hostBootNow();
  if (isTeamFromEarlierBoot(config, now)) return { state: 'dead', reason: 'previous_boot' };
  const leader = config.leader_process;
  if (!leader) return { state: 'unknown', reason: 'no_record' };
  // Another machine's pids say nothing about this host's process table.
  if (config.host_boot && config.host_boot.machine_id !== now.machine_id) return { state: 'unknown', reason: 'foreign_host' };
  if (leader.boot_id !== null && now.boot_id !== null && leader.boot_id !== now.boot_id) return { state: 'unknown', reason: 'foreign_host' };
  const namespace = pidNamespaceNow();
  if (leader.pid_namespace !== null && namespace !== null && leader.pid_namespace !== namespace) {
    return { state: 'unknown', reason: 'foreign_host' };
  }
  const observed = observeProcessIdentity({ pid: leader.pid, process_started_at: leader.start_identity });
  if (observed === 'dead') return { state: 'dead', reason: 'process_ended' };
  if (observed === 'matching') return { state: 'alive', reason: 'same_process' };
  return { state: 'unknown', reason: 'unreadable' };
}

export function observeTeamLeader(config: Pick<TeamConfig, 'host_boot' | 'leader_process'>): TeamLeaderState {
  return describeTeamLeader(config).state;
}

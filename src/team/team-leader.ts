import { hostProcess, pidNamespaceNow, processInfo, windowsProcessInfo } from '../../scripts/lib/session-recover.mjs';
import { hostBootNow, isTeamFromEarlierBoot, readBootId } from './host-boot.js';
import {
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  isValidStrictProcessStartIdentity,
  observeProcessIdentity,
} from './team-owner-epoch.js';
import type { ProcessIdentityObservation } from './team-owner-epoch.js';
import type { TeamConfig, TeamLeaderProcess } from './types.js';

export type TeamLeaderState = 'alive' | 'dead' | 'unknown';

export type TeamLeaderReason = 'previous_boot' | 'no_record' | 'foreign_host' | 'process_ended' | 'same_process' | 'unreadable';

export interface TeamLeaderDescription {
  state: TeamLeaderState;
  reason: TeamLeaderReason;
}

/**
 * The strict start identity of `pid`. On Windows the probe is one PowerShell call that `timeoutMs` bounds. It yields the same
 * `win32:<ticks>` token as the strict probe, so a bounded read compares equal to an unbounded one.
 */
function strictStartIdentity(pid: number, timeoutMs?: number): string | null {
  if (process.platform !== 'win32') return currentStrictProcessStartIdentity(pid);
  const identity = currentProcessStartIdentity(pid, timeoutMs);
  return identity !== null && isValidStrictProcessStartIdentity(identity) ? identity : null;
}

/** The leader process record of a process on this host. Undefined when its strict start identity cannot be read. `timeoutMs` bounds the Windows probe. */
export function leaderProcessOf(pid: number, timeoutMs?: number): TeamLeaderProcess | undefined {
  const startIdentity = strictStartIdentity(pid, timeoutMs);
  if (startIdentity === null) return undefined;
  return {
    pid,
    start_identity: startIdentity,
    boot_id: readBootId(),
    pid_namespace: pidNamespaceNow(),
  };
}

/**
 * The process that runs the session calling this code: the claude host. OMC_SESSION_OWNER_PID names it when it is a valid pid (run.cjs
 * sets it for every hook); otherwise the host is searched from the parent process. Undefined when it cannot be found. `timeoutMs`
 * bounds the Windows probes, so a caller with a time budget (the SessionStart hook) passes it.
 */
export function currentLeaderProcess(timeoutMs?: number): TeamLeaderProcess | undefined {
  try {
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

/**
 * observeProcessIdentity with the Windows probe bounded by `timeoutMs`. The same rules apply: an unavailable probe is unknown, and
 * only a missing process or a different start identity is dead.
 */
function observeLeaderProcess(leader: TeamLeaderProcess, timeoutMs?: number): ProcessIdentityObservation {
  if (timeoutMs === undefined) return observeProcessIdentity({ pid: leader.pid, process_started_at: leader.start_identity });
  if (!Number.isSafeInteger(leader.pid) || leader.pid < 1 || !isValidStrictProcessStartIdentity(leader.start_identity)) return 'unknown';
  try {
    process.kill(leader.pid, 0);
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown';
  }
  const observed = strictStartIdentity(leader.pid, timeoutMs);
  if (observed === null || !isValidStrictProcessStartIdentity(observed)) return 'unknown';
  return observed === leader.start_identity ? 'matching' : 'dead';
}

/**
 * Whether the process a team recorded as its leader still runs, as far as this host can tell. `timeoutMs` bounds the Windows probe.
 */
export function describeTeamLeader(config: Pick<TeamConfig, 'host_boot' | 'leader_process'>, timeoutMs?: number): TeamLeaderDescription {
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
  const observed = observeLeaderProcess(leader, timeoutMs);
  if (observed === 'dead') return { state: 'dead', reason: 'process_ended' };
  if (observed === 'matching') return { state: 'alive', reason: 'same_process' };
  return { state: 'unknown', reason: 'unreadable' };
}

export function observeTeamLeader(config: Pick<TeamConfig, 'host_boot' | 'leader_process'>, timeoutMs?: number): TeamLeaderState {
  return describeTeamLeader(config, timeoutMs).state;
}

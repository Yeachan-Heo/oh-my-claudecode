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

/**
 * The leader process record of process `pid` on this host, from its strict start identity as already read. Undefined when that identity
 * is missing or malformed. The boot and the pid namespace of this host are read here.
 */
export function leaderProcessFromStart(pid: number, startIdentity: string | null): TeamLeaderProcess | undefined {
  if (startIdentity === null || !isValidStrictProcessStartIdentity(startIdentity)) return undefined;
  return {
    pid,
    start_identity: startIdentity,
    boot_id: readBootId(),
    pid_namespace: pidNamespaceNow(),
  };
}

/** The leader process record of a process on this host. Undefined when its strict start identity cannot be read. `timeoutMs` bounds the Windows probe. */
export function leaderProcessOf(pid: number, timeoutMs?: number): TeamLeaderProcess | undefined {
  return leaderProcessFromStart(pid, strictStartIdentity(pid, timeoutMs));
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
 * Whether `leader` may name a process of this host: the machine of the team's record, this boot and this pid namespace. A record of
 * another host says nothing about this host's process table.
 */
function leaderOnThisHost(
  config: Pick<TeamConfig, 'host_boot'>,
  leader: TeamLeaderProcess,
  now: NonNullable<TeamConfig['host_boot']>,
): boolean {
  if (config.host_boot && config.host_boot.machine_id !== now.machine_id) return false;
  if (leader.boot_id !== null && now.boot_id !== null && leader.boot_id !== now.boot_id) return false;
  const namespace = pidNamespaceNow();
  return leader.pid_namespace === null || namespace === null || leader.pid_namespace === namespace;
}

/**
 * observeProcessIdentity with the Windows probe bounded by `timeoutMs`. The same rules apply: an unavailable probe is unknown, and
 * only a missing process or a different start identity is dead. `host` is this host's process that the caller has just read: a record
 * of the same pid is then decided by that read, without another probe.
 */
function observeLeaderProcess(leader: TeamLeaderProcess, timeoutMs?: number, host?: TeamLeaderProcess): ProcessIdentityObservation {
  if (host !== undefined && host.pid === leader.pid && isValidStrictProcessStartIdentity(host.start_identity)) {
    return host.start_identity === leader.start_identity ? 'matching' : 'dead';
  }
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
 *
 * The recorded process is judged by its strict start identity first. That identity names one incarnation (the boot is part of it), so a
 * match is alive whatever `host_boot` says: a leader taken over after a restart keeps the boot of the team's earlier record. The earlier
 * boot counts only when the record does not name a process of this host. `host` is this host's process that the caller has just read.
 */
export function describeTeamLeader(
  config: Pick<TeamConfig, 'host_boot' | 'leader_process'>,
  timeoutMs?: number,
  host?: TeamLeaderProcess,
): TeamLeaderDescription {
  const now = hostBootNow();
  const leader = config.leader_process;
  const observed = leader && leaderOnThisHost(config, leader, now) ? observeLeaderProcess(leader, timeoutMs, host) : undefined;
  if (observed === 'matching') return { state: 'alive', reason: 'same_process' };
  if (observed === undefined && isTeamFromEarlierBoot(config, now)) return { state: 'dead', reason: 'previous_boot' };
  if (!leader) return { state: 'unknown', reason: 'no_record' };
  if (observed === undefined) return { state: 'unknown', reason: 'foreign_host' };
  if (observed === 'dead') return { state: 'dead', reason: 'process_ended' };
  return { state: 'unknown', reason: 'unreadable' };
}

export function observeTeamLeader(config: Pick<TeamConfig, 'host_boot' | 'leader_process'>, timeoutMs?: number): TeamLeaderState {
  return describeTeamLeader(config, timeoutMs).state;
}

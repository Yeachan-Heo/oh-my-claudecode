import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';
import { currentProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../team/team-owner-epoch.js';
import { resolveHostPid } from '../../../scripts/lib/session-owner.mjs';

// The SessionEnd hook calls recordTeamLeaderTransition as its first action after reading stdin. It reaches this module through
// foreground-bootstrap.js, so that module's graph loads before the call. Besides the worktree and process-identity helpers, this
// module uses resolveHostPid from the session owner library. resolveHostPid keeps its ancestor search once it succeeds, so the
// SessionEnd budget does not pay for a second process-chain read.

// An end older than this does not act.
export const TEAM_TRANSITION_MAX_AGE_MS = 30 * 60_000;

export interface TeamLeaderTransitionEnd {
  session_id: string;
  // When this session ended. Its teams are handed over only within TEAM_TRANSITION_MAX_AGE_MS of this time; a later end on the host does not extend it.
  ended_at: string;
}

export interface TeamLeaderTransitionMarker {
  schema_version: 1;
  reason: 'clear' | 'resume';
  // The leader sessions that ended on this host with /clear or /resume and whose teams no SessionStart has handed over yet, oldest first.
  sessions: TeamLeaderTransitionEnd[];
  host_pid: number;
  host_started_at: string;
}

// The host pid is the one resolveHostPid names, the same pid that readLeaderReading records for the team leader, so the marker and
// the leader record agree. resolveHostPid takes the claude host among the ancestors of this process when it finds one, then
// OMC_SESSION_OWNER_PID (run.cjs and the standalone forwarder set it), then the parent process.
export function teamTransitionHostPid(): number {
  return resolveHostPid();
}

/**
 * The directory that getOmcRoot() resolves the hand-over marker and the teams of a session from: the git worktree root (the same
 * root resolveToWorktreeRoot picks inside git), or the directory itself outside git. Outside git, getOmcRoot() does not put `.omc/`
 * into that directory: it uses the non-git state anchor (the workspace root when one exists, else the home directory), or the
 * centralized dir when OMC_STATE_DIR is set. The SessionEnd writer and the SessionStart reader both resolve through this function,
 * so they cannot disagree.
 */
export function teamTransitionRoot(directory: string): string {
  const resolved = path.resolve(directory);
  const root = process.env.OMC_STATE_DIR ? getGitTopLevel(resolved) : getWorktreeRoot(resolved);
  return root ?? resolved;
}

export function teamTransitionMarkerPath(directory: string, hostPid: number): string {
  return path.join(getOmcRoot(teamTransitionRoot(directory)), 'state', 'team-leader-transition', `${hostPid}.json`);
}

/**
 * The marker at `markerPath` when it is readable and names this host and its start identity, without the ends older than the age
 * limit; null when it is unreadable, names another host, or has no end left. The SessionStart side hands the teams over from it,
 * and the SessionEnd side keeps its predecessors.
 */
export function readPendingTransitionMarker(markerPath: string, hostPid: number, hostStartedAt: string): TeamLeaderTransitionMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch {
    return null;
  }
  const marker = parsed as Partial<TeamLeaderTransitionMarker> | null;
  if (!marker || marker.schema_version !== 1 || (marker.reason !== 'clear' && marker.reason !== 'resume')
    || !Array.isArray(marker.sessions) || marker.sessions.length === 0
    || !marker.sessions.every(isTransitionEnd)
    || marker.host_pid !== hostPid || marker.host_started_at !== hostStartedAt) return null;
  const now = Date.now();
  const sessions = marker.sessions.filter((end) => {
    const ageMs = now - Date.parse(end.ended_at);
    return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= TEAM_TRANSITION_MAX_AGE_MS;
  });
  return sessions.length === 0 ? null : { ...(marker as TeamLeaderTransitionMarker), sessions };
}

function isTransitionEnd(value: unknown): value is TeamLeaderTransitionEnd {
  const end = value as Partial<TeamLeaderTransitionEnd> | null;
  return !!end && typeof end.session_id === 'string' && end.session_id !== '' && typeof end.ended_at === 'string';
}

/** SessionEnd side: a /clear or /resume records the ending session for its host. Other reasons write nothing. */
export function recordTeamLeaderTransition(directory: string, sessionId: string, reason: string): void {
  if (reason !== 'clear' && reason !== 'resume') return;
  const hostPid = teamTransitionHostPid();
  const hostStartedAt = currentProcessStartIdentity(hostPid, PROCESS_START_PROBE_TIMEOUT_MS);
  if (!hostStartedAt) {
    process.stderr.write(`[omc] team leader hand-over: host pid ${hostPid} has no start identity; the ${reason} marker is not recorded and the teams keep their leader.\n`);
    return;
  }
  const markerPath = teamTransitionMarkerPath(directory, hostPid);
  // A marker whose hand-over has not run yet keeps its predecessors: a later end on this host must not drop them.
  const pending = readPendingTransitionMarker(markerPath, hostPid, hostStartedAt);
  const marker: TeamLeaderTransitionMarker = {
    schema_version: 1,
    reason,
    sessions: [
      ...(pending?.sessions ?? []).filter((end) => end.session_id !== sessionId),
      { session_id: sessionId, ended_at: new Date().toISOString() },
    ],
    host_pid: hostPid,
    host_started_at: hostStartedAt,
  };
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  atomicWriteJsonSync(markerPath, marker);
}

/** The marker file's text, or null when there is no file. The SessionStart side waits on it to see whether an end is still writing. */
export function readTransitionMarkerText(markerPath: string): string | null {
  try {
    return fs.readFileSync(markerPath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * SessionStart side, after a complete hand-over: drops the handed-over sessions from the marker. A session that ended on this host
 * while the hand-over ran stays in it; the file is removed only when no session is left.
 */
export function releaseHandedOverPredecessors(markerPath: string, hostPid: number, hostStartedAt: string, handedOver: ReadonlySet<string>): void {
  const latest = readPendingTransitionMarker(markerPath, hostPid, hostStartedAt);
  const remaining = latest?.sessions.filter((end) => !handedOver.has(end.session_id)) ?? [];
  if (!latest || remaining.length === 0) {
    fs.rmSync(markerPath, { force: true });
    return;
  }
  atomicWriteJsonSync(markerPath, { ...latest, sessions: remaining });
}

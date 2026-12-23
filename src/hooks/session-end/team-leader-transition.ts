import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';
import { currentProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../team/team-owner-epoch.js';

// The SessionEnd hook calls recordTeamLeaderTransition as its first action after reading stdin. It reaches this module through
// foreground-bootstrap.js, so that module's graph loads before the call. This module adds no dependencies beyond the worktree
// and process-identity helpers.

// A marker older than this does not act.
export const TEAM_TRANSITION_MAX_AGE_MS = 30 * 60_000;

export interface TeamLeaderTransitionMarker {
  schema_version: 1;
  reason: 'clear' | 'resume';
  // The leader sessions that ended on this host with /clear or /resume and whose teams no SessionStart has handed over yet, oldest first.
  session_ids: string[];
  host_pid: number;
  host_started_at: string;
  created_at: string;
}

// OMC_SESSION_OWNER_PID names the host (run.cjs and the standalone forwarder set it); the parent process is the fallback.
export function teamTransitionHostPid(): number {
  const configured = Number(process.env.OMC_SESSION_OWNER_PID);
  return Number.isSafeInteger(configured) && configured > 1 ? configured : process.ppid;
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
 * The marker at `markerPath` when it is readable, names this host and its start identity, and is not older than the age limit;
 * otherwise null. The SessionStart side hands the teams over from it, and the SessionEnd side keeps its predecessors.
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
    || !Array.isArray(marker.session_ids) || marker.session_ids.length === 0
    || !marker.session_ids.every((id) => typeof id === 'string' && id !== '')
    || marker.host_pid !== hostPid || marker.host_started_at !== hostStartedAt
    || typeof marker.created_at !== 'string') return null;
  const ageMs = Date.now() - Date.parse(marker.created_at);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > TEAM_TRANSITION_MAX_AGE_MS) return null;
  return marker as TeamLeaderTransitionMarker;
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
    session_ids: [...(pending?.session_ids ?? []).filter((id) => id !== sessionId), sessionId],
    host_pid: hostPid,
    host_started_at: hostStartedAt,
    created_at: new Date().toISOString(),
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
  const remaining = latest?.session_ids.filter((id) => !handedOver.has(id)) ?? [];
  if (!latest || remaining.length === 0) {
    fs.rmSync(markerPath, { force: true });
    return;
  }
  atomicWriteJsonSync(markerPath, { ...latest, session_ids: remaining });
}

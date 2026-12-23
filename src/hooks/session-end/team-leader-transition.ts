import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';
import { currentProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../team/team-owner-epoch.js';

// The SessionEnd hook calls recordTeamLeaderTransition as its first action after reading stdin. It reaches this module through
// foreground-bootstrap.js, so that module's graph loads before the call. This module adds no dependencies beyond the worktree
// and process-identity helpers.

export interface TeamLeaderTransitionMarker {
  schema_version: 1;
  reason: 'clear' | 'resume';
  session_id: string;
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

/** SessionEnd side: a /clear or /resume records the ending session for its host. Other reasons write nothing. */
export function recordTeamLeaderTransition(directory: string, sessionId: string, reason: string): void {
  if (reason !== 'clear' && reason !== 'resume') return;
  const hostPid = teamTransitionHostPid();
  const hostStartedAt = currentProcessStartIdentity(hostPid, PROCESS_START_PROBE_TIMEOUT_MS);
  if (!hostStartedAt) return;
  const marker: TeamLeaderTransitionMarker = {
    schema_version: 1,
    reason,
    session_id: sessionId,
    host_pid: hostPid,
    host_started_at: hostStartedAt,
    created_at: new Date().toISOString(),
  };
  const markerPath = teamTransitionMarkerPath(directory, hostPid);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  atomicWriteJsonSync(markerPath, marker);
}

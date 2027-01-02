import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { spawn, spawnSync } from 'child_process';
import { runSessionEndDeferredAction } from './callbacks.js';
import { getOMCConfig } from '../../features/auto-update.js';
import { buildConfigFromEnv, getEnabledPlatforms, getNotificationConfig } from '../../notifications/config.js';
import { secretsEnvironment } from '../../notifications/secrets-helper.js';
import type { NotificationPlatform } from '../../notifications/types.js';
import { cleanupBridgeSessions } from '../../tools/python-repl/bridge-manager.js';
import { resolveToWorktreeRoot, getOmcRoot, validateSessionId, isValidTranscriptPath, resolveSessionStatePaths, withProjectIdentifierScope } from '../../lib/worktree-paths.js';
import { SESSION_END_MODE_STATE_FILES, SESSION_METRICS_MODE_FILES } from '../../lib/mode-names.js';
import { sweepStaleCheckpoints, sweepStaleSessionState } from './stale-state.js';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { releaseOwnerClaims } from '../../../scripts/lib/file-edit-claims.mjs';
import { presenceProfileForState, presenceProfilesConfigured, type PresenceReading } from '../../lib/presence.js';
import { canClearStateForSession, clearModeStateFile, clearStateFileLockedIf, readModeStateWithMeta } from '../../lib/mode-state-io.js';
import { completeForegroundCleanup, completeForegroundCleanupAndSealCore, keepTeamsAfterRestart, prepareSessionEndManifest, readSessionEndJob } from './cleanup-manifest.js';
import { planChainEnqueue } from './chain-enqueuer.js';
import { sessionResumedAfterJob, spawnSessionEndWorker } from './worker.js';
import { currentProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../team/team-owner-epoch.js';
import { readLeaderReading, type LeaderReading } from '../../team/team-leader.js';
import { readPendingTransitionMarker, readTransitionMarkerText, releaseHandedOverPredecessors, teamTransitionHostPid, teamTransitionMarkerPath, teamTransitionRoot } from './team-leader-transition.js';
import { replayFileName } from '../subagent-tracker/session-replay.js';
import {
  AGENT_YIELD_DIRS,
  agentResultRetentionDays,
  removeEndingSessionAgentState,
  sweepAgentResults,
} from './agent-result-retention.js';
import { getSessionEndStalePrdWarning } from '../ralph/stale-prd.js';
import { isOffRecordEgress } from '../../../scripts/lib/off-record-gate.mjs';
import { pruneReportMetricFiles, removeSessionReportMetrics } from '../../../scripts/lib/report-metric.mjs';
import { isValidTeamInstanceId, isValidLeaderSessionId } from '../../team/types.js';
import { recordSkillCuratorSessionEnd } from '../learner/curator.js';
import { sweepTempCleanup } from '../../../scripts/lib/temp-tracker.mjs';

export interface SessionEndInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode: string;
  hook_event_name: 'SessionEnd';
  reason: 'clear' | 'resume' | 'logout' | 'prompt_input_exit' | 'other';
}

export interface SessionMetrics {
  session_id: string;
  started_at?: string;
  ended_at: string;
  reason: string;
  duration_ms?: number;
  agents_spawned: number;
  agents_completed: number;
  modes_used: string[];
}

export interface HookOutput {
  continue: boolean;
}

interface SessionOwnedTeamCleanupResult {
  attempted: string[];
  cleaned: string[];
  failed: Array<{ teamName: string; error: string }>;
}

type LegacyStopCallbackPlatform = 'file' | 'telegram' | 'discord' | 'slack';
const SESSION_STARTED_MARKER_FILE = 'session-started.json';
const LAST_START_FILE = 'last-start.json';
const LAST_START_RETENTION_MS = 30 * 24 * 3600 * 1000;

const DEFAULT_SESSION_END_CLEANUP_BUDGET_MS = 2_000;
const MAX_SESSION_END_CLEANUP_BUDGET_MS = 10_000;
const SESSION_END_CLEANUP_BUDGET_ENV = 'OMC_SESSIONEND_CLEANUP_BUDGET_MS';

export interface SessionEndCleanupWorkerPayload {
  directory: string;
  sessionId: string;
  transcriptPath: string;
  cleanupBudgetMs: number;
  initialTeamNames?: string[];
}


const SESSION_END_SAFE_TEAM_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

function normalizeSessionEndTeamName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SESSION_END_SAFE_TEAM_NAME_PATTERN.test(trimmed)) return null;
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return null;
  return trimmed;
}


export function resolveSessionEndCleanupBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[SESSION_END_CLEANUP_BUDGET_ENV];
  if (raw == null || raw.trim() === '') {
    return DEFAULT_SESSION_END_CLEANUP_BUDGET_MS;
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_SESSION_END_CLEANUP_BUDGET_MS;
  }

  return Math.min(Math.floor(parsed), MAX_SESSION_END_CLEANUP_BUDGET_MS);
}


export function hasExplicitNotificationConfig(profileName?: string): boolean {
  const config = getOMCConfig();

  if (profileName) {
    const profile = config.notificationProfiles?.[profileName];
    if (profile && typeof profile.enabled === 'boolean') {
      return true;
    }
  }

  if (config.notifications && typeof config.notifications.enabled === 'boolean') {
    return true;
  }

  return buildConfigFromEnv(secretsEnvironment()) !== null;
}

function getLegacyPlatformsCoveredByNotifications(
  enabledPlatforms: NotificationPlatform[]
): LegacyStopCallbackPlatform[] {
  const overlappingPlatforms: LegacyStopCallbackPlatform[] = [];

  if (enabledPlatforms.includes('telegram')) {
    overlappingPlatforms.push('telegram');
  }

  if (enabledPlatforms.includes('discord')) {
    overlappingPlatforms.push('discord');
  }

  if (enabledPlatforms.includes('slack')) {
    overlappingPlatforms.push('slack');
  }

  return overlappingPlatforms;
}

/**
 * Read agent tracking to get spawn/completion counts.
 *
 * The subagent tracker writes `subagent-tracking-state.json`, session-scoped
 * when the session id is known. Plain `subagent-tracking.json` is the file
 * from before session scoping, still read so older installs keep working.
 */
function getAgentCounts(directory: string, sessionId?: string): { spawned: number; completed: number } {
  const candidates: string[] = [];
  try {
    const paths = resolveSessionStatePaths('subagent-tracking', sessionId || undefined, directory);
    candidates.push(paths.effectiveRead, paths.legacy);
  } catch {
    // An invalid session id must not be used to build a path.
    candidates.push(resolveSessionStatePaths('subagent-tracking', undefined, directory).legacy);
  }
  candidates.push(path.join(getOmcRoot(directory), 'state', 'subagent-tracking.json'));

  for (const trackingPath of new Set(candidates)) {
    if (!fs.existsSync(trackingPath)) continue;
    try {
      const content = fs.readFileSync(trackingPath, 'utf-8');
      const tracking = JSON.parse(content);

      interface AgentTrackingEntry { status: string }
      const spawned = tracking.agents?.length || 0;
      const completed = tracking.agents?.filter((a: AgentTrackingEntry) => a.status === 'completed').length || 0;

      return { spawned, completed };
    } catch (_error) {
      continue;
    }
  }

  return { spawned: 0, completed: 0 };
}

/**
 * The state of the given modes that the session owns, read from state/sessions/<session>/ (readModeStateWithMeta applies
 * the owner check). An invalid session id has no session state.
 */
function readSessionOwnedModeStates(
  directory: string,
  sessionId: string,
  modes: readonly string[],
): { mode: string; state: Record<string, unknown> }[] {
  const owned: { mode: string; state: Record<string, unknown> }[] = [];
  for (const mode of modes) {
    let state: unknown;
    try {
      state = readModeStateWithMeta(mode, directory, sessionId);
    } catch {
      return [];
    }
    if (state && typeof state === 'object') owned.push({ mode, state: state as Record<string, unknown> });
  }
  return owned;
}

// Modes whose session-owned state can hold the session's start time. SESSION_END_MODE_STATE_FILES omits ultrawork and
// ultragoal because they are not session-end cleanup files, but keyword-detector writes them under
// state/sessions/<session>/ as well.
const SESSION_START_MODE_NAMES: readonly string[] = [
  ...SESSION_END_MODE_STATE_FILES.map(({ mode }) => mode),
  'ultrawork',
  'ultragoal',
];

/**
 * Detect which modes were used during the session. The session's own state decides when it has any; otherwise the legacy
 * state files count, except those that name another session.
 */
function getModesUsed(directory: string, sessionId?: string): string[] {
  if (sessionId) {
    const sessionModes = readSessionOwnedModeStates(directory, sessionId, SESSION_METRICS_MODE_FILES.map(({ mode }) => mode));
    if (sessionModes.length > 0) return sessionModes.map(({ mode }) => mode);
  }

  const stateDir = path.join(getOmcRoot(directory), 'state');
  const modes: string[] = [];

  if (!fs.existsSync(stateDir)) {
    return modes;
  }

  for (const { file, mode } of SESSION_METRICS_MODE_FILES) {
    const statePath = path.join(stateDir, file);
    if (!fs.existsSync(statePath)) continue;
    if (sessionId) {
      let legacy: unknown = null;
      try {
        legacy = readModeStateWithMeta(mode, directory);
      } catch {
        // An unreadable state root cannot name another session: the file counts as before.
      }
      if (legacy && typeof legacy === 'object' && !canClearStateForSession(legacy as Record<string, unknown>, sessionId)) continue;
    }
    modes.push(mode);
  }

  return modes;
}

/** The earliest started_at among the values that parse as a date; undefined when none does. */
function earliestStartedAt(values: readonly unknown[]): string | undefined {
  let earliest: string | undefined;
  let earliestEpoch = Infinity;
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;
    const ts = Date.parse(value);
    if (Number.isFinite(ts) && ts < earliestEpoch) {
      earliestEpoch = ts;
      earliest = value;
    }
  }
  return earliest;
}

/**
 * Get session start time from state files.
 *
 * When sessionId is provided, only state files whose session_id matches are
 * considered.  State files that carry a *different* session_id are treated as
 * stale leftovers and skipped — this is the fix for issue #573 where stale
 * state files caused grossly overreported session durations.
 *
 * Legacy state files (no session_id field) are used as a fallback so that
 * older state formats still work.
 *
 * When multiple files match, the earliest started_at is returned so that
 * duration reflects the full session span (e.g. autopilot started before
 * ultrawork).
 *
 * The session's own mode state in state/sessions/<session>/ is read first; the flat state files above are read only when
 * that gives no start time.
 */
export function getSessionStartTime(directory: string, sessionId?: string): string | undefined {
  if (sessionId) {
    const sessionStart = earliestStartedAt(
      readSessionOwnedModeStates(directory, sessionId, SESSION_START_MODE_NAMES)
        .map(({ state }) => state.started_at),
    );
    if (sessionStart) return sessionStart;
  }

  const stateDir = path.join(getOmcRoot(directory), 'state');

  if (!fs.existsSync(stateDir)) {
    return undefined;
  }

  const stateFiles = fs.readdirSync(stateDir).filter(f => f.endsWith('.json'));

  let matchedStartTime: string | undefined;
  let matchedEpoch = Infinity;
  let legacyStartTime: string | undefined;
  let legacyEpoch = Infinity;

  for (const file of stateFiles) {
    try {
      const statePath = path.join(stateDir, file);
      const content = fs.readFileSync(statePath, 'utf-8');
      const state = JSON.parse(content);

      if (!state.started_at) {
        continue;
      }

      const ts = Date.parse(state.started_at);
      if (!Number.isFinite(ts)) {
        continue; // skip invalid / malformed timestamps
      }

      if (sessionId && state.session_id === sessionId) {
        // State belongs to the current session — prefer earliest
        if (ts < matchedEpoch) {
          matchedEpoch = ts;
          matchedStartTime = state.started_at;
        }
      } else if (!state.session_id) {
        // Legacy state without session_id — fallback only
        if (ts < legacyEpoch) {
          legacyEpoch = ts;
          legacyStartTime = state.started_at;
        }
      }
      // else: state has a different session_id — stale, skip
    } catch (_error) {
      continue;
    }
  }

  return matchedStartTime ?? legacyStartTime;
}

/**
 * Record session metrics
 */
export function recordSessionMetrics(directory: string, input: SessionEndInput): SessionMetrics {
  const endedAt = new Date().toISOString();
  const startedAt = getSessionStartTime(directory, input.session_id);
  const { spawned, completed } = getAgentCounts(directory, input.session_id);
  const modesUsed = getModesUsed(directory, input.session_id);

  const metrics: SessionMetrics = {
    session_id: input.session_id,
    started_at: startedAt,
    ended_at: endedAt,
    reason: input.reason,
    agents_spawned: spawned,
    agents_completed: completed,
    modes_used: modesUsed,
  };

  // Calculate duration if start time is available
  if (startedAt) {
    try {
      const startTime = new Date(startedAt).getTime();
      const endTime = new Date(endedAt).getTime();
      metrics.duration_ms = endTime - startTime;
    } catch (_error) {
      // Invalid date, skip duration
    }
  }

  return metrics;
}

/** True when `filePath` changed within LAST_START_RETENTION_MS of `nowMs`. A file that cannot be read is not recent. */
function changedWithinRetention(filePath: string, nowMs: number): boolean {
  try {
    return nowMs - fs.statSync(filePath).mtimeMs <= LAST_START_RETENTION_MS;
  } catch (_error) {
    return false;
  }
}

/**
 * True when the session is alive: its session-started.json or the transcript that marker names changed within
 * LAST_START_RETENTION_MS. A live session keeps writing its transcript, so its start record stays past the retention window.
 */
function isSessionAlive(sessionDir: string, nowMs: number): boolean {
  const markerPath = path.join(sessionDir, SESSION_STARTED_MARKER_FILE);
  if (changedWithinRetention(markerPath, nowMs)) return true;
  try {
    const record = JSON.parse(fs.readFileSync(markerPath, 'utf-8')) as { transcript_path?: unknown } | null;
    const transcript = record?.transcript_path;
    return typeof transcript === 'string' && transcript.length > 0 && changedWithinRetention(transcript, nowMs);
  } catch (_error) {
    return false;
  }
}

/**
 * Removes last-start.json of a session that is not alive and whose file is older than LAST_START_RETENTION_MS.
 * Returns 1 when it removed the file.
 */
function pruneStaleLastStart(sessionDir: string, nowMs: number): number {
  const file = path.join(sessionDir, LAST_START_FILE);
  try {
    if (nowMs - fs.statSync(file).mtimeMs <= LAST_START_RETENTION_MS) return 0;
    if (isSessionAlive(sessionDir, nowMs)) return 0;
    fs.unlinkSync(file);
    return 1;
  } catch (_error) {
    // Missing or busy file: nothing to prune.
    return 0;
  }
}

/**
 * Clean up transient state files.
 *
 * @param directory - Worktree root (or any path under it).
 * @param endingSessionId - Optional id of the session that is ending.
 *   When provided, per-session transient caches (HUD stdin cache) are
 *   removed only from that session's directory so other concurrent
 *   sessions keep their live state. When omitted (e.g. legacy callers
 *   or tests), the previous behavior is preserved for compatibility.
 */
export function cleanupTransientState(directory: string, endingSessionId?: string): number {
  let filesRemoved = 0;
  const omcDir = getOmcRoot(directory);

  if (!fs.existsSync(omcDir)) {
    return filesRemoved;
  }

  // Remove transient agent tracking
  const trackingPath = path.join(omcDir, 'state', 'subagent-tracking.json');
  if (fs.existsSync(trackingPath)) {
    try {
      fs.unlinkSync(trackingPath);
      filesRemoved++;
    } catch (_error) {
      // Ignore removal errors
    }
  }

  // Clean checkpoints older than 24 hours whose session is gone (see stale-state.ts)
  filesRemoved += sweepStaleCheckpoints(path.join(omcDir, 'state'));

  // Remove .tmp files in .omc/. Only files older than the in-flight grace
  // window are deleted: atomic writers publish via write-then-rename within
  // milliseconds, so a fresh temp may belong to a concurrent session that is
  // mid-publication and unlinked temps break its rename.
  const tmpFileGraceMs = 5 * 60 * 1000;
  const removeTmpFiles = (dir: string) => {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          removeTmpFiles(fullPath);
        } else if (entry.name.endsWith('.tmp')) {
          try {
            const stats = fs.statSync(fullPath);
            if (stats.mtimeMs < Date.now() - tmpFileGraceMs) {
              // Re-stat immediately before unlink: another session may have
              // republished the same fixed-name temp between the first stat
              // and now, and unlinking it would break its rename.
              const latest = fs.statSync(fullPath);
              if (latest.mtimeMs < Date.now() - tmpFileGraceMs) {
                fs.unlinkSync(fullPath);
                filesRemoved++;
              }
            }
          } catch (_error) {
            // Temp vanished mid-sweep or is unreadable; skip it.
          }
        }
      }
    } catch (_error) {
      // Ignore errors
    }
  };

  removeTmpFiles(omcDir);

  // State files of sessions that show no life sign (session-end/stale-state.ts). Pruning moved here from the setup hook.
  filesRemoved += sweepStaleSessionState(
    path.join(omcDir, 'state'),
    new Set([...SESSION_END_MODE_STATE_FILES.map((entry) => entry.file), 'ultrawork-state.json']),
  );

  // Remove transient state files that accumulate across sessions
  const stateDir = path.join(omcDir, 'state');
  if (fs.existsSync(stateDir)) {
    const transientPatterns = [
      /^agent-replay-.*\.jsonl$/,
      /^last-tool-error\.json$/,
      /^hud-state\.json$/,
      /^hud-stdin-cache\.json$/,
      /^idle-notif-cooldown\.json$/,
      /^.*-stop-breaker\.json$/,
    ];

    try {
      const stateFiles = fs.readdirSync(stateDir);
      for (const file of stateFiles) {
        // With an ending session id, only that session's replay log is transient; other sessions' logs stay.
        if (endingSessionId && file.startsWith('agent-replay-') && file !== replayFileName(endingSessionId)) continue;
        if (transientPatterns.some(p => p.test(file))) {
          try {
            fs.unlinkSync(path.join(stateDir, file));
            filesRemoved++;
          } catch (_error) {
            // Ignore removal errors
          }
        }
      }
    } catch (_error) {
      // Ignore errors
    }

    // Clean up cancel signal files, stale per-session transient caches,
    // and empty session directories.
    const sessionsDir = path.join(stateDir, 'sessions');
    if (fs.existsSync(sessionsDir)) {
      // Saved subagent results past their retention, in every session (OMC_AGENT_RESULT=1 only, the switch the results are written under).
      const agentResultDays = process.env.OMC_AGENT_RESULT === '1' ? agentResultRetentionDays() : 0;
      if (agentResultDays > 0) filesRemoved += sweepAgentResults(sessionsDir, agentResultDays);
      // Yields, pending declarations and owned jobs: the same retention, in every session, whatever the switch (a record of an old run is
      // not read again). The directories of the session that ends go at once.
      const agentStateDays = agentResultRetentionDays();
      if (agentStateDays > 0) filesRemoved += sweepAgentResults(sessionsDir, agentStateDays, Date.now(), AGENT_YIELD_DIRS);
      if (endingSessionId) removeEndingSessionAgentState(sessionsDir, endingSessionId);
      // Patterns that are safe to delete across every session dir:
      // these are short-lived markers/breakers that do not represent
      // live per-session state an active concurrent session is reading.
      const crossSessionSafePatterns: RegExp[] = [];
      // Patterns that must only be deleted from the session that is
      // actually ending — deleting them from a still-running session
      // would reintroduce cross-session interference.
      const endingSessionOnlyPatterns = [
        /^cancel-signal/,
        /stop-breaker/,
        // HUD's stdin cache is session-scoped (see `src/hud/stdin.ts`)
        // and consumed by `omc hud --watch` for the owning session.
        /^hud-stdin-cache\.json$/,
        // HUD's call count checkpoint (see `src/hud/call-counter.ts`) and
        // what an interrupted write of it leaves behind. A resumed session
        // counts its transcript again.
        /^hud-call-counts\.json$/,
        /^\.hud-call-counts\.json\.tmp\./,
        /^hud-call-counts\.json\.rollback\./,
        // Finalize gate markers: the armed session marker and its per-HEAD block counter.
        /^finalize-required\.json$/,
        /^finalize-gate\.json$/,
        // Source of a downscaled Read (scripts/lib/png-resize.mjs) that failed, so PostToolUse never took it.
        /^image-source-[0-9a-f]{12}-state\.json$/,
      ];
      // Directories of the ending session only: the pending subagent questions (scripts/lib/subagent-need.mjs), one file per
      // agent, and the claims of the saved <remember> notes (scripts/lib/remember-tags.mjs). These are removed with their contents;
      // the file patterns above remove files only.
      const endingSessionDirPatterns = [/^subagent-need$/, /^remember-claims$/];
      const isEndingSession = (sid: string): boolean =>
        typeof endingSessionId === 'string'
        && endingSessionId.length > 0
        && sid === endingSessionId;
      try {
        const sessionDirs = fs.readdirSync(sessionsDir);
        for (const sid of sessionDirs) {
          const sessionDir = path.join(sessionsDir, sid);
          try {
            const stat = fs.statSync(sessionDir);
            if (!stat.isDirectory()) continue;

            // report_metric charts (see scripts/lib/report-metric.mjs): the ending session's go with it, and files not written
            // for 14 days go in every session.
            if (isEndingSession(sid)) removeSessionReportMetrics(sessionDir);
            pruneReportMetricFiles(sessionDir, Date.now());
            // The ending session keeps its own start record; other sessions' records expire after 30 days unless the session is alive.
            if (!isEndingSession(sid)) filesRemoved += pruneStaleLastStart(sessionDir, Date.now());

            const activePatterns = isEndingSession(sid)
              ? [...crossSessionSafePatterns, ...endingSessionOnlyPatterns]
              : crossSessionSafePatterns;
            const activeDirPatterns = isEndingSession(sid) ? endingSessionDirPatterns : [];

            const sessionFiles = fs.readdirSync(sessionDir);
            for (const file of sessionFiles) {
              if (activeDirPatterns.some(p => p.test(file))) {
                try {
                  fs.rmSync(path.join(sessionDir, file), { recursive: true, force: true });
                  filesRemoved++;
                } catch (_error) { /* ignore */ }
              } else if (activePatterns.some(p => p.test(file))) {
                try {
                  fs.unlinkSync(path.join(sessionDir, file));
                  filesRemoved++;
                } catch (_error) { /* ignore */ }
              }
            }

            // Remove empty session directories
            const remaining = fs.readdirSync(sessionDir);
            if (remaining.length === 0) {
              try {
                fs.rmdirSync(sessionDir);
                filesRemoved++;
              } catch (_error) { /* ignore */ }
              }
          } catch (_error) {
            // Ignore per-session errors
          }
        }
      } catch (_error) {
        // Ignore errors
      }
    }
  }

  return filesRemoved;
}

/**
 * Mode state files that should be cleaned up on session end.
 * Imported from the shared mode-names module (issue #1058).
 */

const PYTHON_REPL_TOOL_NAMES = new Set(['python_repl', 'mcp__t__python_repl']);

/**
 * Extract python_repl research session IDs from transcript JSONL.
 * These sessions are terminated on SessionEnd to prevent bridge leaks.
 */
export async function extractPythonReplSessionIdsFromTranscript(transcriptPath: string): Promise<string[]> {
  // Security: validate transcript path is within allowed directories
  if (!transcriptPath || !isValidTranscriptPath(transcriptPath) || !fs.existsSync(transcriptPath)) {
    return [];
  }

  const sessionIds = new Set<string>();
  const stream = fs.createReadStream(transcriptPath, { encoding: 'utf-8' });
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  try {
    for await (const line of rl) {
      if (!line.trim()) {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      const entry = parsed as { message?: { content?: unknown[] } };
      const contentBlocks = entry.message?.content;
      if (!Array.isArray(contentBlocks)) {
        continue;
      }

      for (const block of contentBlocks) {
        const toolUse = block as {
          type?: string;
          name?: string;
          input?: { researchSessionID?: unknown };
        };

        if (toolUse.type !== 'tool_use' || !toolUse.name || !PYTHON_REPL_TOOL_NAMES.has(toolUse.name)) {
          continue;
        }

        const sessionId = toolUse.input?.researchSessionID;
        if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
          sessionIds.add(sessionId.trim());
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return [...sessionIds];
}

/**
 * Clean up mode state files on session end.
 *
 * This prevents stale state from causing the stop hook to malfunction
 * in subsequent sessions. When a session ends normally, all active modes
 * should be considered terminated.
 *
 * @param directory - The project directory
 * @param sessionId - Optional session ID to match. Only cleans states belonging to this session.
 * @returns Object with counts of files removed and modes cleaned
 */
export function cleanupModeStates(directory: string, sessionId?: string): { filesRemoved: number; modesCleaned: string[] } {
  let filesRemoved = 0;
  const modesCleaned: string[] = [];
  const stateDir = path.join(getOmcRoot(directory), 'state');

  if (!fs.existsSync(stateDir)) {
    return { filesRemoved, modesCleaned };
  }

  // Retired workflows are absent from active mode registries, but their state
  // files remain eligible for bounded upgrade cleanup at session end.
  const cleanupStateFiles = [
    ...SESSION_END_MODE_STATE_FILES,
    { file: 'ultrawork-state.json', mode: 'ultrawork' },
  ];

  for (const { file, mode } of cleanupStateFiles) {
    const localPath = path.join(stateDir, file);
    const sessionPath = sessionId ? resolveSessionStatePaths(mode, sessionId, directory).sessionScoped : undefined;

    try {
      // For JSON files, check if active before removing
      if (file.endsWith('.json')) {
        const sessionState = sessionId
          ? readModeStateWithMeta<Record<string, unknown>>(mode, directory, sessionId)
          : null;

        let shouldCleanup = sessionState?.active === true && (!sessionId || canClearStateForSession(sessionState, sessionId));

        if (!shouldCleanup && fs.existsSync(localPath)) {
          const content = fs.readFileSync(localPath, 'utf-8');
          const state = JSON.parse(content);

          // Only clean if marked as active AND belongs to this session
          // (prevents removing other concurrent sessions' states)
          if (state.active === true) {
            // If sessionId is provided, only clean matching states
            // If state has no session_id, it's legacy - clean it
            // If state.session_id matches our sessionId, clean it
            if (!sessionId || canClearStateForSession(state, sessionId)) {
              shouldCleanup = true;
            }
          }
        }

        if (shouldCleanup) {
          const hadLocalPath = fs.existsSync(localPath);
          const hadSessionPath = Boolean(sessionPath && fs.existsSync(sessionPath));

          if (clearModeStateFile(mode, directory, sessionId)) {
            if (hadLocalPath && !fs.existsSync(localPath)) {
              filesRemoved++;
            }
            if (sessionPath && hadSessionPath && !fs.existsSync(sessionPath)) {
              filesRemoved++;
            }
            if (!modesCleaned.includes(mode)) {
              modesCleaned.push(mode);
            }
          }
        }
      } else if (fs.existsSync(localPath)) {
        // For marker files, always remove
        fs.unlinkSync(localPath);
        filesRemoved++;
        if (!modesCleaned.includes(mode)) {
          modesCleaned.push(mode);
        }
      }
    } catch {
      // Ignore errors, continue with other files
    }
  }

  return { filesRemoved, modesCleaned };
}

/**
 * Removes the mission state file of this session (state/sessions/<id>/mission-state.json). It belongs to the ending
 * session alone, so the attention queue stops listing its missions. The shared file is cleaned by cleanupMissionState.
 */
export function cleanupSessionMissionState(directory: string, sessionId: string): boolean {
  try {
    const sessionPath = resolveSessionStatePaths('mission-state', sessionId, directory).sessionScoped;
    if (!fs.existsSync(sessionPath)) return false;
    fs.rmSync(sessionPath, { force: true });
    return true;
  } catch {
    // Best-effort, as the other cleanups of the session end.
    return false;
  }
}

/**
 * Clean up mission-state.json entries belonging to this session.
 * Without this, the HUD keeps showing stale mode/mission info after session end.
 *
 * When sessionId is provided, only removes missions whose source is 'session'
 * and whose id is `session:<sessionId>` or starts with `session:<sessionId>:`.
 * When sessionId is omitted, removes all session-sourced missions.
 */
export function cleanupMissionState(directory: string, sessionId?: string): number {
  const missionStatePath = path.join(getOmcRoot(directory), 'state', 'mission-state.json');

  if (!fs.existsSync(missionStatePath)) {
    return 0;
  }

  try {
    const content = fs.readFileSync(missionStatePath, 'utf-8');
    const parsed = JSON.parse(content) as {
      updatedAt?: string;
      missions?: Array<Record<string, unknown>>;
    };

    if (!Array.isArray(parsed.missions)) {
      return 0;
    }

    const before = parsed.missions.length;
    parsed.missions = parsed.missions.filter((mission) => {
      // Keep non-session missions.
      if (mission.source !== 'session') return true;

      // If sessionId provided, only remove missions for this session
      if (sessionId) {
        const missionId = typeof mission.id === 'string' ? mission.id : '';
        return !(missionId === `session:${sessionId}` || missionId.startsWith(`session:${sessionId}:`));
      }

      // No sessionId: remove all session-sourced missions
      return false;
    });

    const removed = before - parsed.missions.length;
    if (removed > 0) {
      parsed.updatedAt = new Date().toISOString();
      fs.writeFileSync(missionStatePath, JSON.stringify(parsed, null, 2));
    }

    return removed;
  } catch {
    return 0;
  }
}

function cleanupSessionStartedMarker(directory: string, sessionId: string): void {
  try {
    validateSessionId(sessionId);
  } catch {
    return;
  }

  try {
    const markerPath = path.join(getOmcRoot(directory), 'state', 'sessions', sessionId, SESSION_STARTED_MARKER_FILE);
    if (fs.existsSync(markerPath)) {
      clearStateFileLockedIf(markerPath, current => canClearStateForSession(current, sessionId));
    }
  } catch {
    // Best-effort marker cleanup only; SessionEnd cleanup must continue.
  }
}

function extractTeamNameFromState(state: Record<string, unknown> | null): string | null {
  if (!state || typeof state !== 'object') return null;
  return normalizeSessionEndTeamName(state.team_name ?? state.teamName);
}

function extractConfigOwnerSessionId(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const sessionId = (value as { leader_session_id?: unknown }).leader_session_id;
  return isValidLeaderSessionId(sessionId) ? sessionId : null;
}

function extractManifestOwnerSessionId(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const leader = (value as { leader?: unknown }).leader;
  if (!leader || typeof leader !== 'object' || Array.isArray(leader)) return null;
  const sessionId = (leader as { session_id?: unknown }).session_id;
  return isValidLeaderSessionId(sessionId) ? sessionId : null;
}

export async function findSessionOwnedTeams(directory: string, sessionId: string): Promise<string[]> {
  return (await scanSessionOwnedTeams(directory, sessionId)).teamNames;
}

/**
 * The team that this session's mode state names, counted only when that team's directory exists.
 * A native /team leaves state that names a team with no directory; production creates the directory on reservation.
 * Every path that turns this state into a team name goes through here, so the rule is defined once.
 */
function sessionStateTeamName(directory: string, sessionId: string): string | null {
  const teamState = readModeStateWithMeta<Record<string, unknown>>('team', directory, sessionId);
  const name = canClearStateForSession(teamState, sessionId) ? extractTeamNameFromState(teamState) : null;
  if (!name) return null;
  const teamDir = path.join(getOmcRoot(directory), 'state', 'team', name);
  return fs.statSync(teamDir, { throwIfNoEntry: false })?.isDirectory() ? name : null;
}

/** The teams that name this session as leader, and the teams whose config is unreadable and not matched by the manifest. */
async function scanSessionOwnedTeams(directory: string, sessionId: string): Promise<{ teamNames: string[]; unreadable: string[] }> {
  const teamNames = new Set<string>();
  const unreadable: string[] = [];
  const stateTeamName = sessionStateTeamName(directory, sessionId);
  if (stateTeamName) teamNames.add(stateTeamName);
  const teamRoot = path.join(getOmcRoot(directory), 'state', 'team');
  if (!fs.existsSync(teamRoot)) {
    return { teamNames: [...teamNames], unreadable };
  }

  const { teamReadManifest, teamReadConfig } = await import('../../team/team-ops.js');

  try {
    const entries = fs.readdirSync(teamRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const teamName = entry.name;
      let configReadable = true;
      try {
        const config = await teamReadConfig(teamName, directory);
        if (extractConfigOwnerSessionId(config) === sessionId) {
          teamNames.add(teamName);
          continue;
        }
      } catch {
        // Continue with manifest scan when config is unreadable.
        configReadable = false;
      }
      try {
        const manifest = await teamReadManifest(teamName, directory);
        if (extractManifestOwnerSessionId(manifest) === sessionId) {
          teamNames.add(teamName);
          continue;
        }
      } catch {
        // Ignore malformed team state and continue scanning.
      }
      // An unreadable config may name this session as leader: the team cannot be ruled out.
      if (!configReadable) unreadable.push(teamName);
    }
  } catch {
    // Best-effort only — session end must not fail because team discovery failed.
  }

  return { teamNames: [...teamNames], unreadable };
}

// /clear and /resume end the leader session, and a new session continues the same workflow in the same pane: a team of this leader keeps running.
const TEAM_KEEPING_SESSION_END_REASONS = new Set(['clear', 'resume']);

// The marker is written by the SessionEnd hook of a /clear or /resume (team-leader-transition.ts). The SessionStart of the successor
// session hands the teams over; each end in the marker expires TEAM_TRANSITION_MAX_AGE_MS after it was recorded (that module).
// A SessionStart that finds teams of another leader waits this long in total for the SessionEnd of its host to write the marker,
// or to change a marker left by a hand-over that failed: the SessionEnd records its marker first, before anything else.
const TEAM_TRANSITION_MARKER_WAIT_MS = 500;
const TEAM_TRANSITION_MARKER_POLL_MS = 50;

/**
 * SessionStart side, source clear or resume: moves the teams of the ending session to this session when the marker names
 * this host, its start identity and its age are current. A consumed marker acts at most once; a marker that cannot be checked
 * because the host start probe failed stays for a later SessionStart.
 */
async function hasTeamLedByOtherSession(directory: string, sessionId: string, namedLeaders: readonly string[]): Promise<boolean> {
  const teamRoot = path.join(getOmcRoot(directory), 'state', 'team');
  if (!fs.existsSync(teamRoot)) return false;
  const { teamReadConfig } = await import('../../team/team-ops.js');
  for (const entry of fs.readdirSync(teamRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const owner = extractConfigOwnerSessionId(await teamReadConfig(entry.name, directory));
      if (typeof owner === 'string' && owner !== sessionId && !namedLeaders.includes(owner)) return true;
    } catch {
      // An unreadable team is not a hand-over candidate.
    }
  }
  return false;
}

async function waitForTransitionMarkerChange(markerPath: string, before: string | null): Promise<void> {
  const deadline = Date.now() + TEAM_TRANSITION_MARKER_WAIT_MS;
  for (let remaining = deadline - Date.now(); remaining > 0 && readTransitionMarkerText(markerPath) === before; remaining = deadline - Date.now()) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(TEAM_TRANSITION_MARKER_POLL_MS, remaining)));
  }
}

/**
 * A resume re-records the leader process of the teams this session already leads, so a restarted session does not keep a stale pid.
 * rebindTeamLeaderSession keeps the recorded process while it is alive and the reading names another pid; a dead or unknown one is replaced.
 * The process is read only when this session leads a team.
 */
async function refreshOwnLeaderProcesses(
  root: string,
  sessionId: string,
  readLeader: () => LeaderReading,
  isAbandoned: () => boolean,
): Promise<void> {
  const { rebindTeamLeaderSession } = await import('../../team/monitor.js');
  const { teamNames } = await scanSessionOwnedTeams(root, sessionId);
  if (teamNames.length === 0) return;
  const stateTeamName = sessionStateTeamName(root, sessionId);
  for (const teamName of teamNames) {
    if (isAbandoned()) return;
    // A team that only the mode state names has no leader record to refresh while it has no config: it is skipped without a message.
    if (teamName === stateTeamName && !fs.existsSync(path.join(getOmcRoot(root), 'state', 'team', teamName, 'config.json'))) continue;
    // The process is read for the first team that has a config; readLeader is memoized by the caller, so it is read once.
    const reading = readLeader();
    try {
      await rebindTeamLeaderSession(teamName, root, sessionId, sessionId, reading);
    } catch (error) {
      process.stderr.write(`[omc] team ${teamName}: leader process was not refreshed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}

/** The teams whose former_leaders name `sessionId`: a takeover replaced it there. A team whose config cannot be read is reported. */
async function teamsFormerlyLedBy(root: string, sessionId: string): Promise<{ teamNames: string[]; unreadable: string[] }> {
  const teamNames: string[] = [];
  const unreadable: string[] = [];
  const teamRoot = path.join(getOmcRoot(root), 'state', 'team');
  if (!fs.existsSync(teamRoot)) return { teamNames, unreadable };
  const { teamReadConfig } = await import('../../team/team-ops.js');
  for (const entry of fs.readdirSync(teamRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const config = await teamReadConfig(entry.name, root);
      if (config?.former_leaders?.some((former) => former.session_id === sessionId)) teamNames.push(entry.name);
    } catch {
      unreadable.push(entry.name);
    }
  }
  return { teamNames, unreadable };
}

/**
 * SessionStart side of a /clear or /resume: moves the teams of the sessions the marker names to `sessionId`, and adds `sessionId` to the
 * former leaders of the teams that already list a predecessor there. `isAbandoned` tells that the SessionStart gave the hand-over up: it
 * then stops between teams and returns what it moved so far, and the marker stays whole for the next SessionStart of this host.
 */
export async function rebindSessionOwnedTeamsOnTransition(
  directory: string,
  sessionId: string,
  source: string,
  isAbandoned: () => boolean = () => false,
): Promise<string[]> {
  if (source !== 'clear' && source !== 'resume') return [];
  const root = teamTransitionRoot(directory);
  // Read once per hook, and only when a team has to be written: each read is bounded by PROCESS_START_PROBE_TIMEOUT_MS, and the hand-over
  // and the refresh share it.
  let reading: LeaderReading | undefined;
  const readLeader = (): LeaderReading => (reading ??= readLeaderReading());
  try {
    return await handOverMarkedTeams(root, sessionId, source, readLeader, isAbandoned);
  } finally {
    // Also after an early exit of the marker handling: a resume refreshes the teams this session leads either way.
    if (source === 'resume') await refreshOwnLeaderProcesses(root, sessionId, readLeader, isAbandoned);
  }
}

/** The marker part of the SessionStart hand-over: moves the teams of the sessions the marker names to `sessionId`. */
async function handOverMarkedTeams(
  root: string,
  sessionId: string,
  source: string,
  readLeader: () => LeaderReading,
  isAbandoned: () => boolean,
): Promise<string[]> {
  if (isAbandoned()) return [];
  const hostPid = teamTransitionHostPid();
  const markerPath = teamTransitionMarkerPath(root, hostPid);
  // The probe comes first: a probe that fails keeps the marker for a later SessionStart of this host.
  const hostStartedAt = currentProcessStartIdentity(hostPid, PROCESS_START_PROBE_TIMEOUT_MS);
  if (!hostStartedAt) return [];
  const markerBefore = readTransitionMarkerText(markerPath);
  const namedLeaders = readPendingTransitionMarker(markerPath, hostPid, hostStartedAt)?.sessions.map((end) => end.session_id) ?? [];
  // A team led by a session the marker does not name may belong to a SessionEnd of this host that is still writing the marker.
  if (await hasTeamLedByOtherSession(root, sessionId, namedLeaders)) await waitForTransitionMarkerChange(markerPath, markerBefore);
  if (!fs.existsSync(markerPath)) return [];
  const marker = readPendingTransitionMarker(markerPath, hostPid, hostStartedAt);
  if (!marker) {
    fs.rmSync(markerPath, { force: true });
    return [];
  }
  // A marker of the other reason is not this hand-over's to consume; it stays for the SessionStart it names or expires by age.
  if (marker.reason !== source) return [];

  // The marker is released only when every predecessor's teams are handed over. A failed hand-over leaves it whole for the next
  // SessionStart of this host, which repeats the hand-over; a hand-over that moved a team already finds no team to move then.
  const { rebindTeamLeaderSession, addFormerLeaderSession } = await import('../../team/monitor.js');
  const { teamReadConfig } = await import('../../team/team-ops.js');
  const predecessors = marker.sessions.map((end) => end.session_id);
  const moved: string[] = [];
  let complete = true;
  for (const predecessorSessionId of predecessors) {
    if (predecessorSessionId === sessionId) continue;
    if (isAbandoned()) return moved;
    const { teamNames, unreadable } = await scanSessionOwnedTeams(root, predecessorSessionId);
    for (const teamName of unreadable) {
      complete = false;
      process.stderr.write(`[omc] team ${teamName}: config is unreadable, so whether session ${predecessorSessionId} leads it is unknown; the marker stays for the next SessionStart of this host.\n`);
    }
    for (const teamName of teamNames) {
      if (isAbandoned()) return moved;
      try {
        // A live process of another pid holds the team: the leader stays the predecessor, and only the user can take it over.
        if (await rebindTeamLeaderSession(teamName, root, predecessorSessionId, sessionId, readLeader())) moved.push(teamName);
        else if (extractConfigOwnerSessionId(await teamReadConfig(teamName, root)) === predecessorSessionId) {
          process.stderr.write(`[omc] team ${teamName}: a live leader process of another pid holds it, so it was not handed over; run omc team takeover ${teamName}\n`);
        }
      } catch (error) {
        complete = false;
        process.stderr.write(`[omc] team ${teamName}: leader hand-over from session ${predecessorSessionId} failed: ${error instanceof Error ? error.message : String(error)}; the marker stays for the next SessionStart of this host.\n`);
      }
    }
    // Only /clear: a session that a takeover replaced and that /clear gave a new id keeps its place, so the new id joins the former
    // leaders too. A /resume replaces no leader; joining a resumed conversation there would refuse its writes to the team.
    if (source !== 'clear') continue;
    const formerLed = await teamsFormerlyLedBy(root, predecessorSessionId);
    for (const teamName of formerLed.unreadable) {
      complete = false;
      process.stderr.write(`[omc] team ${teamName}: config is unreadable, so whether session ${predecessorSessionId} was replaced in it is unknown; the marker stays for the next SessionStart of this host.\n`);
    }
    for (const teamName of formerLed.teamNames) {
      if (isAbandoned()) return moved;
      try {
        await addFormerLeaderSession(teamName, root, predecessorSessionId, sessionId);
      } catch (error) {
        complete = false;
        process.stderr.write(`[omc] team ${teamName}: former leader ${predecessorSessionId} could not be joined by session ${sessionId}: ${error instanceof Error ? error.message : String(error)}; the marker stays for the next SessionStart of this host.\n`);
      }
    }
  }
  if (complete) releaseHandedOverPredecessors(markerPath, hostPid, hostStartedAt, new Set(predecessors));
  return moved;
}

/** `systemctl is-system-running` answers `stopping` while the system shuts down. No answer within a second counts as not stopping. */
function systemIsStopping(): boolean {
  const probe = spawnSync('systemctl', ['is-system-running'], { encoding: 'utf8', timeout: 1_000, windowsHide: true });
  return probe.error === undefined && typeof probe.stdout === 'string' && probe.stdout.trim() === 'stopping';
}

export async function cleanupSessionOwnedTeams(
  directory: string,
  sessionId: string,
  initialTeamNames: string[] = [],
  reason?: string,
): Promise<SessionOwnedTeamCleanupResult> {
  const attempted: string[] = [];
  const cleaned: string[] = [];
  const failed: Array<{ teamName: string; error: string }> = [];
  if (reason !== undefined && TEAM_KEEPING_SESSION_END_REASONS.has(reason)) return { attempted, cleaned, failed };
  const discoveredTeamNames = await findSessionOwnedTeams(directory, sessionId);
  const teamNames = [
    ...new Set(
      [...initialTeamNames, ...discoveredTeamNames]
        .map(normalizeSessionEndTeamName)
        .filter((teamName): teamName is string => teamName !== null),
    ),
  ];

  if (teamNames.length === 0) {
    return { attempted, cleaned, failed };
  }

  // A system that is stopping is going down: its teams are kept for the next start instead of being shut down now.
  if (keepTeamsAfterRestart() && process.platform === 'linux' && systemIsStopping()) {
    return { attempted, cleaned, failed };
  }

  const { teamReadConfig, teamReadManifest } = await import('../../team/team-ops.js');
  const { shutdownTeamV2 } = await import('../../team/runtime-v2.js');

  await Promise.all(teamNames.map(async (teamName) => {
    attempted.push(teamName);
    try {
      const config = await teamReadConfig(teamName, directory) as unknown;
      if (!config || typeof config !== 'object') {
        failed.push({ teamName, error: 'team-shutdown-preserved:config_missing_cleanup_evidence' });
        return;
      }

      // A team asleep or partly asleep keeps its state and workers for omc team wake: the leader's session end leaves it alone.
      const sleepPhase = (config as { sleep?: { phase?: unknown } }).sleep?.phase;
      if (sleepPhase === 'asleep' || sleepPhase === 'partial') return;

      // Legacy configs and unclassified state are readable evidence only. A
      // session-end name hint never authorizes destructive cleanup by itself.
      if (Array.isArray((config as { agentTypes?: unknown[] }).agentTypes)
        || !Array.isArray((config as { workers?: unknown[] }).workers)) {
        failed.push({ teamName, error: 'team-shutdown-preserved:config_cleanup_unsupported' });
        return;
      }

      let manifest: unknown = null;
      try {
        manifest = await teamReadManifest(teamName, directory);
      } catch (error) {
        failed.push({
          teamName,
          error: `team-shutdown-preserved:ownership_recheck_failed:${error instanceof Error ? error.message : String(error)}`,
        });
        return;
      }

      // Authoritative Claude-session owner lives on config (`leader_session_id`).
      // Manifest `leader.session_id` is a projection and may still contain a
      // tmux target on older records; it cannot authorize this cleanup.
      const configLeaderSessionId = extractConfigOwnerSessionId(config);
      if (configLeaderSessionId === null) {
        failed.push({ teamName, error: 'team-shutdown-preserved:session_owner_missing' });
        return;
      }
      if (configLeaderSessionId !== sessionId) {
        failed.push({ teamName, error: 'team-shutdown-preserved:session_owner_mismatch' });
        return;
      }

      const instanceId = (config as { instance_id?: unknown }).instance_id;
      if (!isValidTeamInstanceId(instanceId)) {
        failed.push({ teamName, error: 'team-shutdown-preserved:instance_identity_missing' });
        return;
      }
      const manifestInstanceId = manifest && typeof manifest === 'object' && !Array.isArray(manifest)
        ? (manifest as { instance_id?: unknown }).instance_id
        : undefined;
      if (!isValidTeamInstanceId(manifestInstanceId)) {
        failed.push({ teamName, error: 'team-shutdown-preserved:instance_identity_missing' });
        return;
      }
      if (manifestInstanceId.toLowerCase() !== instanceId.toLowerCase()) {
        failed.push({ teamName, error: 'team-shutdown-preserved:instance_identity_mismatch' });
        return;
      }

      // A session resumed while the team was read leads it now: the team is left alone, as the worker's check before the call does.
      if (sessionResumedAfterJob(directory, sessionId)) return;
      const shutdown = await shutdownTeamV2(teamName, directory, {
        instanceId,
        force: true,
        timeoutMs: 0,
        closedBy: 'leader-session-ended',
      });
      if (shutdown.outcome === 'cleaned') {
        cleaned.push(teamName);
      } else {
        failed.push({ teamName, error: `team-shutdown-${shutdown.outcome}:${shutdown.reason}` });
      }
    } catch (error) {
      failed.push({
        teamName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }));

  return { attempted, cleaned, failed };
}

/**
 * Export session summary to .omc/sessions/
 */
export function exportSessionSummary(directory: string, metrics: SessionMetrics): void {
  const sessionsDir = path.join(getOmcRoot(directory), 'sessions');

  // Create sessions directory if it doesn't exist
  if (!fs.existsSync(sessionsDir)) {
    fs.mkdirSync(sessionsDir, { recursive: true });
  }

  // Validate session_id to prevent path traversal
  try {
    validateSessionId(metrics.session_id);
  } catch {
    // Invalid session_id - skip export to prevent path traversal
    return;
  }

  // Write session summary
  const sessionFile = path.join(sessionsDir, `${metrics.session_id}.json`);

  try {
    fs.writeFileSync(sessionFile, JSON.stringify(metrics, null, 2), 'utf-8');
  } catch (_error) {
    // Ignore write errors
  }
}



export async function cleanupSessionPython(directory: string, sessionId: string, fallbackTranscriptPath = ''): Promise<void> {
  // Read the existing job only: preparing a core manifest here with an empty payload would overwrite the transcript path the session wrote.
  const job = readSessionEndJob(directory, sessionId);
  const jobTranscriptPath = job?.actions['python-cleanup']?.payload.transcriptPath;
  const transcriptPath = typeof jobTranscriptPath === 'string' && jobTranscriptPath !== '' ? jobTranscriptPath : fallbackTranscriptPath;
  const sessionIds = await extractPythonReplSessionIdsFromTranscript(transcriptPath);
  if (sessionIds.length > 0) {
    await cleanupBridgeSessions(sessionIds, { gracePeriodMs: 500, sigtermGraceMs: 500, finalWaitMs: 250, parallel: true });
  }
}

/** Compatibility export; durable ownership is handled by the manifest worker. */
export async function processSessionEndCleanupWorker(payload: SessionEndCleanupWorkerPayload): Promise<void> {
  await cleanupSessionPython(payload.directory, payload.sessionId, payload.transcriptPath);
}

export async function cleanupSessionReplies(sessionId: string): Promise<void> {
  const { removeSession, loadAllMappings } = await import('../../notifications/session-registry.js');
  if (!removeSession(sessionId)) throw new Error('reply-registry-remove-lock-failed');
  if (loadAllMappings().length === 0) {
    // A running service owns the listener and keeps it for the next session; stopping it would end the service.
    const { serviceOwns } = await import('../../features/service/status.js');
    if (serviceOwns('reply-listener')) return;
    const { stopReplyListener } = await import('../../notifications/reply-listener.js');
    const result = await stopReplyListener();
    if (!result.success) throw new Error('reply-listener-stop-failed');
  }
}

function deferredSessionEndSnapshot(directory: string, sessionId: string): { metrics: SessionMetrics; input: { session_id: string; cwd: string; transcript_path?: string; reason?: string } } {
  const payload = readSessionEndJob(directory, sessionId)?.actions.callback.payload;
  const metrics = payload?.metrics as SessionMetrics | undefined;
  const input = payload?.input as { session_id?: unknown; cwd?: unknown; transcript_path?: unknown; reason?: unknown } | undefined;
  if (metrics && input?.session_id === sessionId && typeof input.cwd === 'string') {
    return { metrics, input: input as { session_id: string; cwd: string; transcript_path?: string; reason?: string } };
  }
  return {
    metrics: recordSessionMetrics(directory, { session_id: sessionId, transcript_path: '', cwd: directory, permission_mode: '', hook_event_name: 'SessionEnd', reason: 'other' }),
    input: { session_id: sessionId, cwd: directory },
  };
}

/** The presence reading the worker recorded for this job; undefined when no switch needed one. */
function sessionEndPresence(directory: string, sessionId: string): PresenceReading | undefined {
  return readSessionEndJob(directory, sessionId)?.presence;
}

/** Notification profile of a session-end action: OMC_NOTIFY_PROFILE, else the presence choice that notify() makes. */
function sessionEndProfileName(presence: PresenceReading | undefined): string | undefined {
  const explicit = process.env.OMC_NOTIFY_PROFILE;
  if (explicit || !presenceProfilesConfigured() || !presence) return explicit;
  return presenceProfileForState(presence.state);
}

/**
 * An off-record session sends nothing at its end (OMC_OFF_RECORD=1 and the session is switched off). The worker and the
 * action runner start with an allowlisted environment that has neither OMC_OFF_RECORD nor OMC_JEV_LOG_DIR, so the state
 * the foreground hook saw in the durable payload counts as well as the environment of this process.
 */
function endsOffRecord(directory: string, sessionId: string): boolean {
  return isOffRecordEgress({ sessionId }) || readSessionEndJob(directory, sessionId)?.actions.callback.payload?.offRecord === true;
}

export async function runSessionEndCallbacks(directory: string, sessionId: string, idempotencyKey?: string, strict = false): Promise<void> {
  if (endsOffRecord(directory, sessionId)) return;
  const { metrics, input } = deferredSessionEndSnapshot(directory, sessionId);
  const profileName = sessionEndProfileName(sessionEndPresence(directory, sessionId));
  const config = getNotificationConfig(profileName);
  const platforms = config && hasExplicitNotificationConfig(profileName) ? getEnabledPlatforms(config, 'session-end') : [];
  const outcome = await runSessionEndDeferredAction({ name: 'legacy-callback', class: 'best-effort', idempotencyKey, payload: { skipPlatforms: platforms.length > 0 ? getLegacyPlatformsCoveredByNotifications(platforms) : [], idempotencyKey }, budgetMs: 2_000 }, { directory, sessionId, transcriptPath: input.transcript_path ?? '', metrics, input, deadlineAt: new Date(Date.now() + 2_000).toISOString(), action: { name: 'legacy-callback', class: 'best-effort', idempotencyKey, payload: { idempotencyKey }, budgetMs: 2_000 } });
  if (strict && outcome.status !== 'completed' && outcome.status !== 'skipped') throw new Error(`legacy-callback-${outcome.status}`);
}

/**
 * Removes the queued questions and idle notices of the ending session from the chat queue (OMC_NOTIFY_OUTBOX=1 only).
 * Never throws: a failure leaves the queue as it is and the session end goes on.
 */
async function dropEndingSessionQueuedChats(sessionId: string): Promise<void> {
  try {
    const { chatOutboxEnabled, dropQueuedChats } = await import('../../notifications/chat-outbox.js');
    if (chatOutboxEnabled()) dropQueuedChats(sessionId);
  } catch {
    // Best effort: the queue keeps its entries.
  }
}

/**
 * Settles the open question of the ending session on the chat (OMC_NOTIFY_OUTBOX=1 only). The edit runs in a detached process,
 * so the session end never waits for the network. Never throws.
 */
async function settleEndingSessionQuestion(sessionId: string): Promise<void> {
  try {
    const { chatOutboxEnabled } = await import('../../notifications/chat-outbox.js');
    if (!chatOutboxEnabled()) return;
    const openAlertsUrl = new URL('../../notifications/open-alerts.js', import.meta.url).href;
    const childSource = `import(${JSON.stringify(openAlertsUrl)})\n` +
      `  .then((alerts) => alerts.settleAlert(${JSON.stringify(`ask:${sessionId}`)}, "closed"))\n` +
      `  .catch(() => {});`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Best effort: the open question stays as it is.
  }
}

export async function runSessionEndNotifications(directory: string, sessionId: string, strict = false): Promise<void> {
  // A session resumed after this end's job owns its queued questions and open question now: they stay, as reply-cleanup leaves them.
  const resumed = sessionResumedAfterJob(directory, sessionId);
  if (!resumed) await dropEndingSessionQueuedChats(sessionId);
  if (endsOffRecord(directory, sessionId)) return;
  if (!resumed) await settleEndingSessionQuestion(sessionId);
  const presence = sessionEndPresence(directory, sessionId);
  const profileName = sessionEndProfileName(presence);
  const config = getNotificationConfig(profileName);
  if (!config || !hasExplicitNotificationConfig(profileName)) return;
  const { metrics, input } = deferredSessionEndSnapshot(directory, sessionId);
  const outcome = await runSessionEndDeferredAction({ name: 'notification', class: 'best-effort', payload: { profileName, presence }, budgetMs: 2_000 }, { directory, sessionId, transcriptPath: input.transcript_path ?? '', metrics, input, deadlineAt: new Date(Date.now() + 2_000).toISOString(), action: { name: 'notification', class: 'best-effort', payload: { profileName, presence }, budgetMs: 2_000 } });
  if (strict && outcome.status !== 'completed' && outcome.status !== 'skipped') throw new Error(`notification-${outcome.status}`);
}

export async function runSessionEndOpenClaw(directory: string, sessionId: string, strict = false): Promise<void> {
  if (endsOffRecord(directory, sessionId)) return;
  const { metrics, input } = deferredSessionEndSnapshot(directory, sessionId);
  const outcome = await runSessionEndDeferredAction({ name: 'openclaw-wake', class: 'best-effort', payload: { enabled: process.env.OMC_OPENCLAW === '1', reason: metrics.reason, sessionId }, budgetMs: 2_000 }, { directory, sessionId, transcriptPath: input.transcript_path ?? '', metrics, input, deadlineAt: new Date(Date.now() + 2_000).toISOString(), action: { name: 'openclaw-wake', class: 'best-effort', payload: {}, budgetMs: 2_000 } });
  if (strict && outcome.status !== 'completed' && outcome.status !== 'skipped') throw new Error(`openclaw-wake-${outcome.status}`);
}

/**
 * OMC_TEMP_CLEANUP=clean: delete this session's tracked test files and temp files older than seven days
 * (scripts/lib/temp-tracker.mjs). Best-effort: a failure here never fails the session end.
 */
function cleanupTrackedTempFiles(directory: string, sessionId: string): { deleted: number } | null {
  try {
    const result = sweepTempCleanup({ stateDir: path.join(getOmcRoot(directory), 'state'), endingSessionId: sessionId });
    return { deleted: result.deleted.length };
  } catch {
    return null;
  }
}

/** Foreground cleanup has no network/process waits and records its result before the core producer is sealed. */
export async function runForegroundSessionEndCleanup(directory: string, sessionId: string, persistResult = true): Promise<Record<string, unknown>> {
  const removed = cleanupTransientState(directory, sessionId);
  cleanupModeStates(directory, sessionId);
  cleanupMissionState(directory, sessionId);
  // Only with OMC_ATTENTION=1: without it an ended session would drop out of omc mission-board at once.
  if (process.env.OMC_ATTENTION === '1') cleanupSessionMissionState(directory, sessionId);
  cleanupSessionStartedMarker(directory, sessionId);
  // The main thread's file edit claims of this session end with it (OMC_FILE_LOCKS=1). Best-effort: the lease ends them otherwise.
  try {
    releaseOwnerClaims({ stateDir: path.join(getOmcRoot(directory), 'state'), agentId: 'main', sessionId });
  } catch { /* the lease ends the claim */ }
  const outcome: Record<string, unknown> = { removedTransientFiles: removed, completedAt: new Date().toISOString() };
  // Only mode clean adds the key: with the switch off the outcome keeps the shape it had before temp tracking.
  // The literal name keeps this read in the OMC_* inventory, which scans src/ for literal reads.
  if (process.env.OMC_TEMP_CLEANUP === 'clean') outcome.tempCleanup = cleanupTrackedTempFiles(directory, sessionId);
  if (persistResult) {
    const completed = completeForegroundCleanup(directory, sessionId, outcome);
    if (!completed) throw new Error('foreground-cleanup-result-not-durable');
  }
  return outcome;
}

export async function prepareSessionEndWorkerInput(directory: string, input: SessionEndInput): Promise<Record<string, unknown>> {
  const metrics = recordSessionMetrics(directory, input);
  const teamNames = await findSessionOwnedTeams(directory, input.session_id);
  return { transcriptPath: input.transcript_path, cwd: input.cwd, reason: input.reason, input, metrics, initialTeamNames: teamNames };
}

/** Foreground path: only durable local state and worker launch; deferred adapters are worker-owned. */
function buildDurableSessionEndPayload(directory: string, input: SessionEndInput, metrics: SessionMetrics): Record<string, unknown> {
  const teamName = sessionStateTeamName(directory, input.session_id);
  // Keep only routing identifiers and booleans: credentials remain in the inherited worker environment.
  return {
    transcriptPath: input.transcript_path,
    cwd: input.cwd,
    reason: input.reason,
    input,
    metrics,
    initialTeamNames: teamName ? [teamName] : [],
    notificationProfile: typeof process.env.OMC_NOTIFY_PROFILE === 'string' ? process.env.OMC_NOTIFY_PROFILE : undefined,
  };
}

export async function processSessionEnd(input: SessionEndInput): Promise<HookOutput> {
  return withProjectIdentifierScope(async () => {
    recordSkillCuratorSessionEnd(input.session_id, Date.now());
    const directory = resolveToWorktreeRoot(input.cwd);

    // Stale-unfinished-PRD warning (#3669): surface the divergence at session end
    // BEFORE mode-state cleanup removes the ralph state (the abnormal-exit
    // signal). Never blocks session end.
    const stalePrdWarning = getSessionEndStalePrdWarning(directory, input.session_id);
    if (stalePrdWarning) {
      console.warn(stalePrdWarning);
    }

    const metrics = recordSessionMetrics(directory, input);
    const payload = buildDurableSessionEndPayload(directory, input, metrics);
    const chain = planChainEnqueue(directory, input.session_id, input.reason);
    const manifest = prepareSessionEndManifest(directory, input.session_id, chain ? { ...payload, chain } : payload);
    // Another process holds the job and does the cleanup. It can still need the state that the cleanup removes.
    if (manifest === 'busy') return { continue: true };
    try { exportSessionSummary(directory, metrics); } catch { /* an unwritable sessions directory never blocks session end */ }
    // The manifest already carries the enqueued chain, so the worker must be
    // launched even when inline cleanup or core sealing fails — the worker's
    // post-grace path owns deferred foreground cleanup + recovery, and without
    // a spawn the enqueued chain stalls with no executor at all.
    let foregroundOutcome: Record<string, unknown> | undefined;
    try { foregroundOutcome = await runForegroundSessionEndCleanup(directory, input.session_id, false); } catch { /* worker post-grace path recovers */ }
    // Without a job only its own work is skipped; the local cleanup and the summary do not need it.
    if (!manifest) return { continue: true };
    if (foregroundOutcome !== undefined) {
      try { completeForegroundCleanupAndSealCore(directory, input.session_id, foregroundOutcome); } catch { /* another writer holds the lease; it continues */ }
    }
    spawnSessionEndWorker({ directory, sessionId: input.session_id });
    return { continue: true };
  });
}

export async function handleSessionEnd(input: SessionEndInput): Promise<HookOutput> {
  return processSessionEnd(input);
}

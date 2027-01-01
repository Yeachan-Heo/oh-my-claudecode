/**
 * Persistent Mode Hook
 *
 * Unified handler for persistent work modes (ralph, autopilot, autoresearch, ralplan, team, skill-active).
 * This hook intercepts Stop events and enforces work continuation based on:
 * 1. Active ralph loop (until cancelled via /oh-my-claudecode:cancel)
 * 2. Any pending todos (general enforcement)
 *
 * Priority order: Ralph > Todo Continuation
 */

import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { constants, existsSync, readdirSync, readFileSync, unlinkSync, statSync, fstatSync, openSync, readSync, closeSync, mkdirSync } from 'fs';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'path';
import { getHardMaxIterations } from '../../lib/security-config.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getGlobalOmcConfigCandidates } from '../../utils/paths.js';
import { resolveToWorktreeRoot, resolveSessionStatePaths, getOmcRoot } from '../../lib/worktree-paths.js';
import { isProcessIdentityDead, isValidProcessStartIdentity } from '../../team/team-owner-epoch.js';
import { tokenizeBash, wordValue } from '../../../scripts/lib/shell-parse.mjs';
import {
  captureModeStateCleanup,
  captureStateFileGeneration,
  clearModeStateFile,
  clearStateFileLockedIf,
  canClearStateForSession,
  getStateSessionOwner,
  readModeState,
  readModeStateWithMeta,
  recoverEmergencyStateFile,
  writeModeState,
  writeStateFileLockedIf,
  withStateFileMutationLock,
  type ModeStateCleanupSnapshot,
} from '../../lib/mode-state-io.js';
import {
  readRalphState,
  writeRalphState,
  restoreRalphStateIfAbsent,
  incrementRalphIteration,
  clearRalphState,
  findPrdPath,
  getPrdCompletionStatus,
  getRalphContext,
  readPrd,
  getStory,
  markStoryIncomplete,
  consumeStoryArchitectApproval,
  consumeCompletionArchitectApproval,
  getPrdGoverningCriteriaRevision,
  readVerificationState,
  startVerification,
  recordArchitectFeedback,
  getArchitectVerificationPrompt,
  getArchitectRejectionContinuationPrompt,
  detectArchitectApproval,
  detectArchitectRejection,
  hasRejectionSignal,
  clearVerificationState,
  consumeVerificationRequest,
  restoreVerificationRequestIfAbsent,
  type VerificationState,
} from '../ralph/index.js';
import { StopContext, isUserAbort, isContextLimitStop, isRateLimitStop, isExplicitCancelCommand, isAuthenticationError, isScheduledWakeupStop, isOversizeToolResultRedirectStop } from '../todo-continuation/index.js';
import {
  isAutopilotActive,
  readAutopilotState,
} from '../autopilot/index.js';
import { checkAutopilot } from '../autopilot/enforcement.js';
import { readTeamPipelineState } from '../team-pipeline/state.js';
import type { TeamPipelinePhase } from '../team-pipeline/types.js';
import { getActiveAgentSnapshot } from '../subagent-tracker/index.js';
import type { IdleNotificationRepoState } from './idle-repo-state.js';
import { applyLoopContinuationShadow } from './jev-shadow.js';
import { truncatePromptForEcho } from '../../lib/truncate-prompt.js';
import { isModeActive } from '../mode-registry/index.js';
import { namedWorkflowRuntimeSupported, validateNamedWorkflowState } from '../autopilot/named-workflow-resume-validator.js';
import type { AutopilotState } from '../autopilot/types.js';
import type { RalphLoopState } from '../ralph/loop.js';
import { checkResearchGate } from '../../../scripts/lib/research-gate.mjs';

export interface ToolErrorState {
  /** 2 for a repeated-failure series state (post-tool-use-failure hook); absent for the plain error. */
  version?: number;
  tool_name: string;
  tool_input_preview?: string;
  error: string;
  timestamp: string;
  retry_count: number;
}

export interface PersistentModeResult {
  /** Whether to block the stop event */
  shouldBlock: boolean;
  /** Message to inject into context */
  message: string;
  /**
   * Which mode triggered the block.
   * @deprecated 'todo-continuation' is no longer produced (the todo gate was unreachable from every entry point); the member is removed in the next major.
   */
  mode: 'ralph' | 'todo-continuation' | 'autopilot' | 'autoresearch' | 'team' | 'ralplan' | 'skill-active' | 'research-gate' | 'none';
  /** Additional metadata */
  metadata?: {
    todoCount?: number;
    iteration?: number;
    maxIterations?: number;
    reinforcementCount?: number;
    /** @deprecated No longer set; removed in the next major. */
    todoContinuationAttempts?: number;
    phase?: string;
    tasksCompleted?: number;
    tasksTotal?: number;
    toolError?: ToolErrorState;
  };
}

const CANCEL_SIGNAL_TTL_MS = 30_000;
const CANCEL_SIGNAL_CLOCK_SKEW_MS = 5_000;
const STALE_STATE_THRESHOLD_MS = 2 * 60 * 60 * 1000;
const PENDING_ASYNC_STATE_STALE_MS = 24 * 60 * 60 * 1000;
const OVERSIZE_TOOL_RESULT_REDIRECT_STOP_MAX = 3;
const OVERSIZE_TOOL_RESULT_REDIRECT_STOP_TTL_MS = 5 * 60 * 1000;
const TERMINAL_WORKFLOW_SLOT_MODES = new Set(['autopilot', 'ralph', 'ralplan']);
const TERMINAL_WORKFLOW_PHASES = new Set([
  'complete',
  'completed',
  'failed',
  'cancelled',
  'canceled',
  'cancel',
  'done',
  'stopped',
]);
/**
 * Non-blocking results that only report an inactive or terminal mode. Such a result
 * releases the stop for its own mode. With OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1,
 * resolvePersistentModeBlock asks the lower-priority modes first and returns it only
 * when none of them blocks.
 */
const inactiveModeResults = new WeakSet<PersistentModeResult>();

/** Tags a non-blocking inactive or terminal result so resolvePersistentModeBlock can fall through past it. */
function markInactive(result: PersistentModeResult): PersistentModeResult {
  inactiveModeResults.add(result);
  return result;
}

/** Deterministic test-only publication between request consumption and cleanup. */
function forceTerminalCleanupReplacementForTest(): void {
  if (
    process.env.NODE_ENV !== 'test' ||
    !process.env.OMC_TEST_TERMINAL_CLEANUP_REPLACEMENTS_BASE64
  ) {
    return;
  }

  try {
    const replacements = JSON.parse(
      Buffer.from(process.env.OMC_TEST_TERMINAL_CLEANUP_REPLACEMENTS_BASE64, 'base64').toString('utf8'),
    ) as Array<{ path?: unknown; content?: unknown }>;
    for (const replacement of replacements) {
      if (typeof replacement?.path !== 'string' || replacement.path.length === 0) continue;
      atomicWriteJsonSync(replacement.path, replacement.content);
    }
  } finally {
    delete process.env.OMC_TEST_TERMINAL_CLEANUP_REPLACEMENTS_BASE64;
  }
}

function resolveVerificationStatePath(workingDir: string, sessionId?: string): string {
  return sessionId
    ? resolveSessionStatePaths('ralph-verification', sessionId, workingDir).sessionScoped
    : join(getOmcRoot(workingDir), 'ralph-verification.json');
}

function hasNamedWorkflowMarkers(state: unknown): boolean {
  return Boolean(
    state &&
      typeof state === 'object' &&
      ['workflow', 'workflowRunId', 'pipelineTracking'].some((marker) =>
        Object.prototype.hasOwnProperty.call(state, marker),
      ),
  );
}

/**
 * Whether the Ralph loop of this session is released because its autopilot parent is paused. Needs a Ralph slot in the ledger
 * (see ralphUnderAutopilot). Only a loop that started no later than the pause is released: a `/ralph` run after the pause is
 * a new loop. The start is the later readable time of the ledger slot and of the loop state, since a restarted `/ralph` keeps
 * the old slot time. A loop without a readable start is not released. A run of another session is not paused for this one.
 */
function isRalphReleasedWithPausedAutopilot(directory: string, sessionId: string | undefined, slotStartedAt: unknown): boolean {
  const autopilot = readAutopilotState(directory, sessionId);
  if (autopilot === null || autopilot.session_id !== sessionId) return false;
  const pausedAt = parseTimestamp(autopilot.paused_at);
  if (pausedAt === null) return false;
  const starts = [parseTimestamp(slotStartedAt), parseTimestamp(readRalphState(directory, sessionId)?.started_at)]
    .filter((value): value is number => value !== null);
  return starts.length > 0 && Math.max(...starts) <= pausedAt;
}

function isEnforceableNamedAutopilotState(
  state: Record<string, unknown> | null,
  directory: string,
  sessionId?: string,
): boolean {
  if (
    !state ||
    !sessionId ||
    !hasNamedWorkflowMarkers(state) ||
    state.active !== true ||
    state.session_id !== sessionId ||
    isTerminalWorkflowModeState(state) ||
    typeof state.project_path !== 'string' ||
    !namedWorkflowRuntimeSupported()
  ) {
    return false;
  }

  try {
    return resolveToWorktreeRoot(state.project_path) === resolveToWorktreeRoot(directory)
      && Boolean(validateNamedWorkflowState(state as unknown as AutopilotState, sessionId));
  } catch {
    return false;
  }
}


export function shouldWriteStateBack(statePath: string | null | undefined): boolean {
  return Boolean(statePath && existsSync(statePath));
}

interface LoadedAutopilotTarget {
  path: string;
  state: Record<string, unknown>;
}

interface SessionCancelCheck {
  autopilotCancellation: boolean;
  nonAutopilotCancellation: boolean;
  enforceableAutopilot?: LoadedAutopilotTarget;
}

function resolveAutopilotTargetPath(directory: string, sessionId?: string): string {
  return sessionId
    ? resolveSessionStatePaths('autopilot', sessionId, directory).sessionScoped
    : resolveSessionStatePaths('autopilot', undefined, directory).legacy;
}

function readAutopilotTarget(directory: string, sessionId?: string): LoadedAutopilotTarget | null {
  const path = resolveAutopilotTargetPath(directory, sessionId);
  if (!recoverEmergencyStateFile(path)) return null;
  const state = readModeStateWithMeta<Record<string, unknown>>('autopilot', directory, sessionId);
  return state && typeof state === 'object' && !Array.isArray(state)
    ? { path, state }
    : null;
}

function isCurrentAutopilotTarget(
  state: Record<string, unknown>,
  directory: string,
  sessionId?: string,
): boolean {
  if (
    state.active !== true ||
    state.session_id !== sessionId ||
    typeof state.project_path !== 'string' ||
    isTerminalWorkflowModeState(state)
  ) {
    return false;
  }
  try {
    return resolveToWorktreeRoot(state.project_path) === resolveToWorktreeRoot(directory);
  } catch {
    return false;
  }
}

function isAuthenticatedAutopilotCancelSignal(
  signal: Record<string, unknown>,
  target: LoadedAutopilotTarget,
): boolean {
  if (signal.active !== true || signal.mode !== 'autopilot' || typeof signal.source !== 'string' || signal.source.length === 0) {
    return false;
  }
  const now = Date.now();
  const requestedAt = typeof signal.requested_at === 'string' ? new Date(signal.requested_at).getTime() : NaN;
  const expiresAt = typeof signal.expires_at === 'string' ? new Date(signal.expires_at).getTime() : NaN;
  if (
    !Number.isFinite(requestedAt) ||
    requestedAt > now + CANCEL_SIGNAL_CLOCK_SKEW_MS ||
    now - requestedAt > CANCEL_SIGNAL_TTL_MS ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= requestedAt ||
    expiresAt - requestedAt > CANCEL_SIGNAL_TTL_MS ||
    expiresAt <= now
  ) {
    return false;
  }
  const digest = createHash('sha256').update(JSON.stringify(target.state)).digest('hex');
  if (
    typeof signal.target_state_sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(signal.target_state_sha256) ||
    signal.target_state_sha256 !== digest
  ) {
    return false;
  }
  const workflowRunId = target.state.workflowRunId;
  return typeof workflowRunId === 'string'
    ? signal.target_workflow_run_id === workflowRunId
    : signal.target_workflow_run_id === undefined;
}

function isSessionCancelInProgress(directory: string, sessionId?: string): SessionCancelCheck {
  const autopilotPath = resolveAutopilotTargetPath(directory, sessionId);
  let cancelSignalPath: string | undefined;
  let cancelSignalSessionId: string | undefined;
  if (sessionId) {
    try {
      cancelSignalPath = resolveSessionStatePaths('cancel-signal', sessionId, directory).sessionScoped;
      cancelSignalSessionId = sessionId;
    } catch {
      // Fall through to the legacy path.
    }
  }
  if (!cancelSignalPath) {
    cancelSignalPath = join(getOmcRoot(directory), 'state', 'cancel-signal-state.json');
  }

  const validateSignal = (target: LoadedAutopilotTarget | null): boolean => {
    const locked = withStateFileMutationLock(cancelSignalPath, () => {
      const raw = readModeStateWithMeta<Record<string, unknown>>(
        'cancel-signal',
        directory,
        cancelSignalSessionId,
      );
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      // Legacy/shared signal paths are not session-scoped by location, so
      // enforce their embedded owner before accepting or removing them.
      if (sessionId && !canClearStateForSession(raw, sessionId)) return false;
      const now = Date.now();
      const requestedAt = typeof raw.requested_at === 'string' ? new Date(raw.requested_at).getTime() : NaN;
      const expiresAt = typeof raw.expires_at === 'string' ? new Date(raw.expires_at).getTime() : NaN;
      if (target) {
        if (Number.isFinite(expiresAt) && expiresAt <= now && existsSync(cancelSignalPath!)) unlinkSync(cancelSignalPath!);
        return isAuthenticatedAutopilotCancelSignal(raw, target);
      }
      // A requested-at-only signal belongs to Ralph. It must never be
      // interpreted as an unauthenticated autopilot cancellation.
      if (
        raw.mode === 'autopilot' ||
        raw.target_state_sha256 !== undefined ||
        raw.target_workflow_run_id !== undefined
      ) {
        return false;
      }
      const effectiveExpiry = Number.isFinite(expiresAt)
        ? expiresAt
        : Number.isFinite(requestedAt) ? requestedAt + CANCEL_SIGNAL_TTL_MS : NaN;
      if (
        !Number.isFinite(requestedAt) ||
        requestedAt > now + CANCEL_SIGNAL_CLOCK_SKEW_MS ||
        now - requestedAt > CANCEL_SIGNAL_TTL_MS ||
        !Number.isFinite(effectiveExpiry) ||
        effectiveExpiry <= requestedAt ||
        effectiveExpiry - requestedAt > CANCEL_SIGNAL_TTL_MS ||
        effectiveExpiry <= now
      ) {
        if (Number.isFinite(effectiveExpiry) && effectiveExpiry <= now && existsSync(cancelSignalPath!)) unlinkSync(cancelSignalPath!);
        return false;
      }
      return true;
    }, target !== null);
    return locked.acquired && locked.value === true;
  };

  // A target-bearing signal must hold both locks. On runtimes without flock,
  // requested-at-only Ralph cancellation may proceed only after
  // canonical discovery proves this session has no enforceable autopilot state.
  const locked = withStateFileMutationLock(autopilotPath, () => {
    const current = readAutopilotTarget(directory, sessionId);
    if (!current || !isCurrentAutopilotTarget(current.state, directory, sessionId)) {
      return { autopilotCancellation: false, nonAutopilotCancellation: validateSignal(null) };
    }
    // Named integrity failures deliberately fail closed so checkAutopilot()
    // can propagate its diagnostic instead of a forged cancel hiding it.
    if (hasNamedWorkflowMarkers(current.state) && !isEnforceableNamedAutopilotState(current.state, directory, sessionId)) {
      return { autopilotCancellation: false, nonAutopilotCancellation: false };
    }
    return {
      autopilotCancellation: validateSignal(current),
      nonAutopilotCancellation: false,
      enforceableAutopilot: current,
    };
  }, true);
  if (locked.acquired && locked.value) return locked.value;
  if (namedWorkflowRuntimeSupported()) {
    return { autopilotCancellation: false, nonAutopilotCancellation: false };
  }

  const current = readAutopilotTarget(directory, sessionId);
  if (current && isCurrentAutopilotTarget(current.state, directory, sessionId)) {
    return { autopilotCancellation: false, nonAutopilotCancellation: false, enforceableAutopilot: current };
  }
  return { autopilotCancellation: false, nonAutopilotCancellation: validateSignal(null) };
}

/**
 * Treat mode state as stale if it has not been refreshed recently.
 * Stale files are ignored so they cannot falsely block new sessions.
 * Uses the freshest of last_checked_at, updated_at, or started_at.
 */
function isStaleState(state: unknown): boolean {
  if (!state || typeof state !== 'object') {
    return true;
  }

  const stateRecord = state as Record<string, unknown>;
  const timestamps = [stateRecord.last_checked_at, stateRecord.updated_at, stateRecord.started_at]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);

  const mostRecent = timestamps.reduce((max, value) => {
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) && parsed > max ? parsed : max;
  }, 0);

  if (mostRecent === 0) {
    return true;
  }

  return Date.now() - mostRecent > STALE_STATE_THRESHOLD_MS;
}

function readJsonRecord(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * True while an `omc team wait` run that this session leads is alive. The wait records its process in the wait-state.json of its
 * team and removes the record when it exits, so a live process there means the leader is still waiting on the team.
 */
function hasLiveTeamWaitOfSession(workingDir: string, sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  const teamRoot = join(getOmcRoot(workingDir), 'state', 'team');
  try {
    for (const name of readdirSync(teamRoot)) {
      const teamDir = join(teamRoot, name);
      const leader = readJsonRecord(join(teamDir, 'manifest.json'))?.leader as { session_id?: unknown } | undefined;
      if (leader?.session_id !== sessionId) continue;
      const waiter = readJsonRecord(join(teamDir, 'wait-state.json'))?.waiter as { pid?: unknown; process_started_at?: unknown } | undefined;
      if (
        waiter && typeof waiter.pid === 'number' && Number.isSafeInteger(waiter.pid)
        && isValidProcessStartIdentity(waiter.process_started_at)
        && !isProcessIdentityDead({ pid: waiter.pid, process_started_at: waiter.process_started_at })
      ) {
        return true;
      }
    }
  } catch {
    // No team root or an unreadable file: no wait is known to be alive.
  }
  return false;
}

/** isStaleState, except that a state is not dead while an `omc team wait` of its session is still running. */
function isStaleModeState(state: unknown, workingDir: string, sessionId: string | undefined): boolean {
  return isStaleState(state) && !hasLiveTeamWaitOfSession(workingDir, sessionId);
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) {
    return null;
  }
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function isFreshTimestamp(value: unknown, ttlMs = PENDING_ASYNC_STATE_STALE_MS): boolean {
  const parsed = parseTimestamp(value);
  return parsed !== null && Date.now() - parsed <= ttlMs;
}

function hasPendingBackgroundTask(directory: string, sessionId?: string): boolean {
  try {
    const hudState = readModeState<{
      sessionId?: unknown;
      backgroundTasks?: Array<{
        status?: string;
        startedAt?: string;
        startTime?: string;
      }>;
    }>('hud', directory, sessionId);
    if (sessionId && typeof hudState?.sessionId === 'string' && hudState.sessionId !== sessionId) {
      return false;
    }
    return Boolean(hudState?.backgroundTasks?.some((task) => {
      if (task.status !== 'running') return false;
      return isFreshTimestamp(task.startedAt ?? task.startTime);
    }));
  } catch {
    return false;
  }
}

function readPendingWakeupState(directory: string, sessionId?: string): Array<Record<string, unknown>> {
  const modes = ['scheduled-wakeup', 'schedule-wakeup', 'wakeup'];
  const states: Array<Record<string, unknown>> = [];

  for (const mode of modes) {
    const sessionState = readModeStateWithMeta<Record<string, unknown>>(mode, directory, sessionId);
    if (sessionState && typeof sessionState === 'object') {
      states.push(sessionState);
    }

    if (sessionId) {
      const legacyState = readModeStateWithMeta<Record<string, unknown>>(mode, directory);
      if (legacyState && typeof legacyState === 'object' && canClearStateForSession(legacyState, sessionId)) {
        states.push(legacyState);
      }
    }
  }

  return states;
}

function hasPendingScheduledWakeup(directory: string, sessionId?: string): boolean {
  const now = Date.now();
  return readPendingWakeupState(directory, sessionId).some((state) => {
    // A deactivated or non-pending wakeup is not owned async work, whatever its due time says.
    if (state.active === false || state.pending === false) {
      return false;
    }

    const status = typeof state.status === 'string' ? state.status.toLowerCase() : '';
    if (['completed', 'complete', 'cancelled', 'canceled', 'failed', 'expired'].includes(status)) {
      return false;
    }

    const dueAt = parseTimestamp(
      state.due_at ?? state.wakeup_at ?? state.scheduled_for ?? state.deadline_at ?? state.expires_at,
    );
    if (dueAt !== null) {
      return dueAt > now;
    }

    if (state.active === true || state.pending === true) {
      return isFreshTimestamp(state.created_at ?? state.updated_at ?? state.started_at);
    }

    return false;
  });
}

function normalizeWorkflowTerminalPhase(state: Record<string, unknown>): string | null {
  const raw = state.current_phase ?? state.phase ?? state.status;
  return typeof raw === 'string' && raw.trim().length > 0
    ? raw.trim().toLowerCase()
    : null;
}

function isTerminalWorkflowModeState(state: Record<string, unknown> | null): boolean {
  if (!state) return false;
  if (state.active === false) return true;
  if (typeof state.completed_at === 'string' && state.completed_at.length > 0) return true;
  const phase = normalizeWorkflowTerminalPhase(state);
  return Boolean(phase && TERMINAL_WORKFLOW_PHASES.has(phase));
}

async function reconcileTerminalWorkflowSlots(
  workingDir: string,
  sessionId?: string,
): Promise<void> {
  try {
    const {
      readSkillActiveStateNormalized,
      pruneExpiredWorkflowSkillTombstones,
      markWorkflowSkillCompleted,
      writeSkillActiveStateCopies,
    } = await import('../skill-state/index.js');

    const original = readSkillActiveStateNormalized(workingDir, sessionId);
    let current = pruneExpiredWorkflowSkillTombstones(original);
    let changed = current !== original;

    for (const [slotName, slot] of Object.entries(current.active_skills)) {
      if (slot.completed_at || !TERMINAL_WORKFLOW_SLOT_MODES.has(slotName)) {
        continue;
      }

      const modeState = readModeState<Record<string, unknown>>(slotName, workingDir, sessionId);
      if (!isTerminalWorkflowModeState(modeState)) {
        continue;
      }

      current = markWorkflowSkillCompleted(current, slotName);
      changed = true;
    }

    if (changed) {
      writeSkillActiveStateCopies(workingDir, current, sessionId);
    }
  } catch {
    // Best-effort reconciliation only. Stop enforcement falls back to the
    // direct mode-state checks below if the ledger cannot be updated.
  }
}

/**
 * Pending owned async work (background Bash/Task or an armed wakeup) means the
 * agent is legitimately waiting for an external notification/resume. In that
 * window persistent modes should not inject a "stalled" reinforcement.
 */
export function hasPendingOwnedAsyncWork(directory: string, sessionId?: string): boolean {
  return hasPendingBackgroundTask(directory, sessionId)
    || hasPendingScheduledWakeup(directory, sessionId);
}

/**
 * Path the post-tool-use-failure hook writes for this session (#5148):
 * session-scoped last-tool-error-state.json when a session id is known,
 * otherwise the legacy root last-tool-error.json.
 */
function resolveToolErrorStatePath(directory: string, sessionId?: string): string {
  return sessionId
    ? resolveSessionStatePaths('last-tool-error', sessionId, directory).sessionScoped
    : resolveSessionStatePaths('last-tool-error', undefined, directory, { fileName: 'last-tool-error.json' }).legacy;
}

// Failure-series window and nudge threshold: the same rule as scripts/lib/jev-failure-signature.mjs (SERIES_WINDOW_MS,
// nudgeThreshold). Keep the two in step.
const SERIES_WINDOW_MS = 30 * 60 * 1000;
const DEFAULT_SERIES_NUDGE_THRESHOLD = 3;

function seriesNudgeThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(String(env.OMC_JEV_FAILURE_SERIES_NUDGE ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SERIES_NUDGE_THRESHOLD;
}

/**
 * Read the last tool error recorded for this session.
 * Returns null if file doesn't exist or error is stale. A failure series (version 2) at the nudge
 * threshold stays readable for the series window; any other error for 60 seconds.
 */
export function readLastToolError(directory: string, sessionId?: string): ToolErrorState | null {
  try {
    const errorPath = resolveToolErrorStatePath(directory, sessionId);
    if (!existsSync(errorPath)) {
      return null;
    }

    const content = readFileSync(errorPath, 'utf-8');
    const toolError = JSON.parse(content) as ToolErrorState;

    if (!toolError || !toolError.timestamp) {
      return null;
    }

    // Check staleness - plain errors older than 60 seconds are ignored, series states older than the series window
    const parsedTime = new Date(toolError.timestamp).getTime();
    if (!Number.isFinite(parsedTime)) {
      return null;
    }
    const age = Date.now() - parsedTime;
    const seriesWindow = toolError.version === 2 && Number(toolError.retry_count) >= seriesNudgeThreshold();
    const maxAgeMs = seriesWindow ? SERIES_WINDOW_MS : 60000;
    if (age > maxAgeMs) {
      return null;
    }

    return toolError;
  } catch {
    return null;
  }
}


/**
 * Generate retry guidance message for tool errors.
 * After 5+ retries, suggests alternative approaches.
 */
export function getToolErrorRetryGuidance(toolError: ToolErrorState | null): string {
  if (!toolError) {
    return '';
  }

  const retryCount = toolError.retry_count || 1;
  const toolName = toolError.tool_name || 'unknown';
  const error = toolError.error || 'Unknown error';

  if (retryCount >= 5) {
    return `[TOOL ERROR - ALTERNATIVE APPROACH NEEDED]
The "${toolName}" operation has failed ${retryCount} times.

STOP RETRYING THE SAME APPROACH. Instead:
1. Try a completely different command or approach
2. Check if the environment/dependencies are correct
3. Consider breaking down the task differently
4. If stuck, ask the user for guidance

`;
  }

  return `[TOOL ERROR - RETRY REQUIRED]
The previous "${toolName}" operation failed.

Error: ${error}

REQUIRED ACTIONS:
1. Analyze why the command failed
2. Fix the issue (wrong path? permission? syntax? missing dependency?)
3. RETRY the operation with corrected parameters
4. Continue with your original task after success

Do NOT skip this step. Do NOT move on without fixing the error.

`;
}



/**
 * Read the session-idle notification cooldown in seconds from global OMC config.
 * Default: 60 seconds. 0 = disabled (no cooldown).
 */
export function getIdleNotificationCooldownSeconds(): number {
  for (const configPath of getGlobalOmcConfigCandidates('config.json')) {
    try {
      if (!existsSync(configPath)) continue;
      const config = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
      const cooldown = (config?.notificationCooldown as Record<string, unknown> | undefined);
      const val = cooldown?.sessionIdleSeconds;
      if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
      return 60;
    } catch {
      return 60;
    }
  }
  return 60;
}

interface IdleNotificationCooldownRecord {
  lastSentAt?: string;
  repoSignature?: string;
  backlogZero?: boolean;
}

function getGlobalIdleNotificationCooldownPath(stateDir: string): string {
  return join(stateDir, 'idle-notif-cooldown.json');
}

function getIdleNotificationCooldownPath(stateDir: string, sessionId?: string): string {
  // Keep session segments filesystem-safe; fall back to legacy global path otherwise.
  if (sessionId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId)) {
    return join(stateDir, 'sessions', sessionId, 'idle-notif-cooldown.json');
  }
  return getGlobalIdleNotificationCooldownPath(stateDir);
}

function readIdleNotificationCooldownRecord(cooldownPath: string): IdleNotificationCooldownRecord | null {
  try {
    if (!existsSync(cooldownPath)) return null;
    return JSON.parse(readFileSync(cooldownPath, 'utf-8')) as IdleNotificationCooldownRecord;
  } catch {
    return null;
  }
}

function isRepeatedZeroBacklogCooldown(
  record: IdleNotificationCooldownRecord | null,
  repoState?: IdleNotificationRepoState | null,
): boolean {
  return Boolean(
    repoState?.backlogZero &&
    record?.backlogZero === true &&
    typeof record.repoSignature === 'string' &&
    record.repoSignature === repoState.signature,
  );
}

function hasRepeatedZeroBacklogCooldown(
  stateDir: string,
  sessionId?: string,
  repoState?: IdleNotificationRepoState | null,
): boolean {
  const cooldownPath = getIdleNotificationCooldownPath(stateDir, sessionId);
  const cooldownRecord = readIdleNotificationCooldownRecord(cooldownPath);

  if (isRepeatedZeroBacklogCooldown(cooldownRecord, repoState)) {
    return true;
  }

  if (cooldownPath !== getGlobalIdleNotificationCooldownPath(stateDir)) {
    const globalRecord = readIdleNotificationCooldownRecord(getGlobalIdleNotificationCooldownPath(stateDir));
    if (isRepeatedZeroBacklogCooldown(globalRecord, repoState)) {
      return true;
    }
  }

  return false;
}

/**
 * OpenClaw stop wakes should usually bypass idle cooldowns, but unchanged
 * zero-backlog repo state should stay suppressed so stale repo-level CI replay
 * bursts do not re-arm after the actionable backlog is already zero.
 */
export function shouldWakeOpenClawOnStop(
  stateDir: string,
  sessionId?: string,
  repoState?: IdleNotificationRepoState | null,
): boolean {
  return !hasRepeatedZeroBacklogCooldown(stateDir, sessionId, repoState);
}

/**
 * Check whether the session-idle notification cooldown has elapsed.
 * Returns true if the notification should be sent.
 */
export function shouldSendIdleNotification(
  stateDir: string,
  sessionId?: string,
  repoState?: IdleNotificationRepoState | null,
): boolean {
  const cooldownSecs = getIdleNotificationCooldownSeconds();
  const cooldownPath = getIdleNotificationCooldownPath(stateDir, sessionId);
  const cooldownRecord = readIdleNotificationCooldownRecord(cooldownPath);

  if (hasRepeatedZeroBacklogCooldown(stateDir, sessionId, repoState)) {
    return false;
  }

  if (repoState && typeof cooldownRecord?.repoSignature === 'string') {
    if (cooldownRecord.repoSignature !== repoState.signature) {
      return true;
    }
  }

  if (cooldownSecs === 0) return true; // cooldown disabled

  if (typeof cooldownRecord?.lastSentAt === 'string') {
    const elapsed = (Date.now() - new Date(cooldownRecord.lastSentAt).getTime()) / 1000;
    if (Number.isFinite(elapsed) && elapsed < cooldownSecs) return false;
  }
  return true;
}

function repoStateCooldownFields(repoState?: IdleNotificationRepoState | null): IdleNotificationCooldownRecord {
  return repoState ? { repoSignature: repoState.signature, backlogZero: repoState.backlogZero } : {};
}

/**
 * Merge the given fields into the cooldown record of the session and, when the repo state has a zero backlog, into the
 * global record too. Stored fields the caller does not set are kept, so a write of one kind never drops the other.
 */
function writeIdleNotificationCooldownFields(
  stateDir: string,
  sessionId: string | undefined,
  fields: IdleNotificationCooldownRecord,
  repoState?: IdleNotificationRepoState | null,
): void {
  const cooldownPath = getIdleNotificationCooldownPath(stateDir, sessionId);
  const globalPath = getGlobalIdleNotificationCooldownPath(stateDir);
  try {
    atomicWriteJsonSync(cooldownPath, { ...readIdleNotificationCooldownRecord(cooldownPath), ...fields });
    if (repoState?.backlogZero && cooldownPath !== globalPath) {
      atomicWriteJsonSync(globalPath, { ...readIdleNotificationCooldownRecord(globalPath), ...fields });
    }
  } catch {
    // ignore write errors
  }
}

/**
 * Record that the session-idle notification was sent at the current timestamp.
 */
export function recordIdleNotificationSent(
  stateDir: string,
  sessionId?: string,
  repoState?: IdleNotificationRepoState | null,
): void {
  writeIdleNotificationCooldownFields(
    stateDir,
    sessionId,
    { lastSentAt: new Date().toISOString(), ...repoStateCooldownFields(repoState) },
    repoState,
  );
}

/**
 * Record the repo state of an OpenClaw stop wake, without lastSentAt: the session-idle notification keeps its own cooldown.
 */
export function recordRepoStateSent(
  stateDir: string,
  sessionId?: string,
  repoState?: IdleNotificationRepoState | null,
): void {
  if (!repoState) return;
  writeIdleNotificationCooldownFields(stateDir, sessionId, repoStateCooldownFields(repoState), repoState);
}

/** Max bytes to read from the tail of a transcript for architect approval detection. */
const TRANSCRIPT_TAIL_BYTES = 32 * 1024; // 32 KB
// The thinking-only classifier reads a wider tail, so a turn with a large tool_result or long
// thinking blocks still reaches its user record. Only a window that ends before that record counts as truncated.
const TURN_CLASSIFY_TAIL_BYTES = 1024 * 1024; // 1 MB
/**
 * Max bytes to scan when looking for a reviewer-authored approval marker.
 *
 * The 32 KB tail is enough for uncorrelated heuristics (rejection wording),
 * but not for approval: the reviewer's tool_result is followed by more turns
 * before the next Stop event, and a single large tool_result can exceed 32 KB
 * on its own. Approvals are correlated by a unique request id, so widening the
 * window cannot resurrect a stale approval from an earlier attempt.
 */
const TRANSCRIPT_APPROVAL_SCAN_BYTES = 32 * 1024 * 1024; // 32 MB
const CRITICAL_CONTEXT_STOP_PERCENT = 95;
const RALPLAN_TERMINAL_PHASES = new Set([
  'completed',
  'complete',
  'failed',
  'cancelled',
  'canceled',
  'aborted',
  'terminated',
  'done',
  'handoff',
  'pending approval',
  'pending-approval',
  'pending_approval',
  'awaiting approval',
  'awaiting-approval',
  'awaiting_approval',
  'approval-required',
  'approval_required',
]);

/**
 * Read the tail of a potentially large transcript file.
 * Architect approval/rejection markers appear near the end of the conversation,
 * so reading only the last N bytes avoids loading megabyte-sized transcripts.
 */
function readTranscriptTail(transcriptPath: string, maxBytes = TRANSCRIPT_TAIL_BYTES): string {
  const size = statSync(transcriptPath).size;
  if (size <= maxBytes) {
    return readFileSync(transcriptPath, 'utf-8');
  }
  const fd = openSync(transcriptPath, 'r');
  try {
    const offset = size - maxBytes;
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, offset);
    return buf.subarray(0, bytesRead).toString('utf-8');
  } finally {
    closeSync(fd);
  }
}

function splitTranscriptLines(transcriptPath: string, content: string, maxBytes: number): string[] {
  const lines = content.split('\n');

  try {
    // Drop the leading partial line when the window starts mid-file.
    if (statSync(transcriptPath).size > maxBytes && lines.length > 0) {
      lines.shift();
    }
  } catch {
    return lines;
  }

  return lines;
}

function readTranscriptTailLines(transcriptPath: string, maxBytes = TRANSCRIPT_TAIL_BYTES): string[] {
  return splitTranscriptLines(transcriptPath, readTranscriptTail(transcriptPath, maxBytes), maxBytes);
}

type TranscriptContentBlock = {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
};

/** Who sent a message that arrived on its own, as Claude Code stamps it. */
type TranscriptMessageOrigin = {
  kind?: unknown;
  handback?: boolean;
  senderTaskId?: string;
  handbackReportText?: string;
  handbackNote?: string;
  flagged?: unknown;
};

type TranscriptApprovalEntry = {
  type?: string;
  uuid?: string;
  timestamp?: string;
  message?: {
    content?: TranscriptContentBlock[] | string;
  };
  toolUseResult?: {
    agentId?: string;
    handback?: string;
    backgroundTaskId?: unknown;
    backgroundOutputPath?: unknown;
  };
  origin?: TranscriptMessageOrigin;
  attachment?: {
    type?: unknown;
    prompt?: unknown;
    commandMode?: unknown;
    origin?: TranscriptMessageOrigin;
  };
};

type ReviewerApprovalPath = 'architect' | 'critic' | 'codex';

/** One reviewer-authored tool result or hand-back, with when its reviewer was spawned. */
type ReviewerOutput = {
  text: string;
  spawnedAt: number | null;
  // Identity of the reviewer run or hand-back that wrote the output: a rejection is counted once per key.
  key: string;
  // Set on a Codex reply read from its artifact.
  codex?: boolean;
};

const REVIEWER_TASK_TOOL_NAMES = new Set(['Task', 'proxy_Task', 'Agent', 'proxy_Agent']);
const REVIEWER_COMMAND_TOOL_NAMES = new Set(['Bash', 'proxy_Bash']);
/**
 * Cheap line filter before JSON.parse. Reviewer attribution needs a Task
 * tool_use, a codex command, the tool_result that answers one, the message
 * that hands a subagent's report back, or the task notification that completes
 * a background run; everything else in a multi-megabyte
 * transcript is skipped without parsing.
 */
const REVIEWER_LINE_HINTS = ['"tool_result"', '"subagent_type"', '--agent-prompt', '"handbackReportText"', '<task-notification>'];
// The line a background Bash run returns at once names its task id and the output file it writes. The tool result carries both
// as fields as well, and the fields win. A run that hit its time limit is moved to the background under its own sentence, and a
// run the user moved there by hand under another. The output path ends before ". You will be notified", or at the line's end,
// and the period that ends a sentence is not part of it.
const BACKGROUND_BASH_TASK_ID = /(?:Command running in background with ID: |moved to the background \(ID: |manually backgrounded by user with ID: )([A-Za-z0-9_-]{1,128})/;
const BACKGROUND_BASH_OUTPUT_PATH = /Output is being written to: (.+?)(?:\. You will be notified|$)/m;
const TASK_NOTIFICATION_ID = /<task-id>([^<\n]+)<\/task-id>/;
const TASK_NOTIFICATION_STATUS = /<status>([^<\n]+)<\/status>/;

/**
 * The task id and the output file of a background Bash run; null when either is missing. The tool result's fields come first,
 * then the launch line.
 */
function backgroundLaunchOf(text: string, toolUseResult: TranscriptApprovalEntry['toolUseResult']): { taskId: string; outputPath: string } | null {
  const fieldTaskId = toolUseResult?.backgroundTaskId;
  const taskId = typeof fieldTaskId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(fieldTaskId.trim())
    ? fieldTaskId.trim()
    : BACKGROUND_BASH_TASK_ID.exec(text)?.[1];
  const fieldOutputPath = toolUseResult?.backgroundOutputPath;
  const sentencePath = BACKGROUND_BASH_OUTPUT_PATH.exec(text)?.[1]?.trim().replace(/\.$/, '');
  const outputPath = typeof fieldOutputPath === 'string' && fieldOutputPath.trim() !== '' ? fieldOutputPath.trim() : sentencePath;
  return taskId && outputPath ? { taskId, outputPath } : null;
}

/**
 * The text of a task notification in a transcript entry, or null. Claude Code queues it as a command in `task-notification`
 * mode, or stamps its origin on a message. A message the user typed, or the output of a tool, has neither mark, so text that
 * only looks like a notification does not count.
 */
function taskNoticeOf(entry: TranscriptApprovalEntry): string | null {
  const attachment = entry.attachment;
  if (entry.type === 'attachment' && attachment?.type === 'queued_command' && attachment.commandMode === 'task-notification') {
    return typeof attachment.prompt === 'string' ? attachment.prompt : null;
  }
  const content = entry.message?.content;
  return typeof content === 'string' && entry.origin?.kind === 'task-notification' ? content : null;
}

function normalizeReviewerPath(subagentType: unknown): ReviewerApprovalPath | null {
  if (typeof subagentType !== 'string') {
    return null;
  }

  const normalized = subagentType.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  const baseName = normalized.includes(':')
    ? normalized.slice(normalized.lastIndexOf(':') + 1)
    : normalized;

  if (baseName === 'architect' || baseName.startsWith('architect-')) {
    return 'architect';
  }

  if (baseName === 'critic' || baseName.startsWith('critic-')) {
    return 'critic';
  }

  return null;
}

/**
 * Codex critic run matcher. By default it matches as on dev: any `ask codex --agent-prompt critic`
 * text in the command counts, compound commands included. Setting
 * OMC_STOP_GATE_STRICT_CRITIC_MATCH=1 switches to the strict matcher below.
 */
function isCodexReviewerCommand(command: unknown): boolean {
  if (process.env.OMC_STOP_GATE_STRICT_CRITIC_MATCH === '1') {
    return isStrictCodexReviewerCommand(command);
  }

  return typeof command === 'string'
    && /\bask\s+codex\s+--agent-prompt\s+critic\b/i.test(command);
}

/**
 * True only for one simple `omc ask codex ... --agent-prompt critic` command (or the
 * bridge form `node .../cli.cjs ask codex ...`), optionally behind env assignments,
 * a `timeout` or `npx` wrapper, redirections and a trailing comment. Echoed text and
 * compound commands (`&&`, `;`, `|`, `&`, newline) do not count as a Codex critic run:
 * a compound would put whatever follows the critic run into the same tool result.
 */
function isStrictCodexReviewerCommand(command: unknown): boolean {
  if (typeof command !== 'string') {
    return false;
  }

  const parsed = tokenizeBash(command);
  if (parsed.errors.length > 0) {
    return false;
  }

  const words: string[] = [];
  let redirectTarget = false;
  for (const token of parsed.tokens) {
    if (token.type === 'comment') {
      continue;
    }
    if (token.type === 'redir') {
      // A here-document delimiter is part of the operator token; other redirections take the next word.
      redirectTarget = token.value !== '<<' && token.value !== '<<-';
      continue;
    }
    if (token.type !== 'word') {
      return false;
    }
    if (redirectTarget) {
      redirectTarget = false;
      continue;
    }
    words.push(wordValue(token, command));
  }

  let start = 0;
  while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start] ?? '')) {
    start++;
  }
  if (words[start] === 'timeout') {
    start++;
    while (words[start]?.startsWith('-')) {
      start++;
    }
    start++;
  } else if (words[start] === 'npx') {
    start++;
    while (words[start]?.startsWith('-')) {
      start++;
    }
  }

  const argv = words.slice(start);
  const executable = argv[0]?.split(/[\\/]/).pop()?.toLowerCase();
  let askIndex = -1;
  if (executable === 'omc' || executable === 'omc.cmd' || executable === 'omc.exe') {
    askIndex = 1;
  } else if (argv[0] === 'node' && argv[1]?.endsWith('cli.cjs')) {
    askIndex = 2;
  }
  if (askIndex < 0 || argv[askIndex] !== 'ask' || argv[askIndex + 1] !== 'codex') {
    return false;
  }

  const args = argv.slice(askIndex + 2);
  return args.some((word, index) => {
    if (word === '--agent-prompt') {
      return args[index + 1]?.toLowerCase() === 'critic';
    }
    return word.toLowerCase() === '--agent-prompt=critic';
  });
}

function extractTranscriptText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content.map((item) => extractTranscriptText(item)).filter(Boolean).join('\n');
  }

  if (!content || typeof content !== 'object') {
    return '';
  }

  const record = content as Record<string, unknown>;
  const directText = typeof record.text === 'string' ? record.text : '';
  const nestedContent = 'content' in record ? extractTranscriptText(record.content) : '';
  return [directText, nestedContent].filter(Boolean).join('\n');
}

function matchesVerificationReviewerPath(
  reviewerPath: ReviewerApprovalPath,
  verificationState?: Pick<VerificationState, 'critic_mode'>
): boolean {
  const expected = verificationState?.critic_mode ?? 'architect';
  return reviewerPath === expected;
}

// The largest reply sidecar read for a Codex run.
const ASK_ARTIFACT_MAX_BYTES = 4 * 1024 * 1024;
// File mtimes come from a coarser clock than the transcript timestamps (a kernel tick, and 2 s on FAT).
const ASK_ARTIFACT_CLOCK_SLACK_MS = 2000;

/**
 * Where the `omc ask` artifacts of one Stop hook call are looked up. The worktrees of the repository are listed at most once
 * per call, and the artifact directory of a worktree is resolved only when a Codex run prints a path inside that worktree.
 */
type AskArtifactLocator = {
  workingDir: string;
  worktreeRoots?: string[];
  artifactDirs: Map<string, string>;
};

function createAskArtifactLocator(workingDir: string): AskArtifactLocator {
  return { workingDir, artifactDirs: new Map() };
}

type PathApi = { normalize(path: string): string; sep: string };

/**
 * A path in the form worktree roots and paths are compared in: normalized, without a trailing separator, and with a lower-case
 * drive letter on Windows. `pathModule` is `path.win32` to compare Windows paths on any host.
 */
export function normalizeWorktreePath(p: string, pathModule: PathApi = { normalize, sep }): string {
  const normalized = pathModule.normalize(p);
  const trimmed = normalized.replace(/[\\/]+$/, '');
  const withoutSeparator = trimmed !== '' && !/^[A-Za-z]:$/.test(trimmed) ? trimmed : normalized;
  return pathModule.sep === '\\'
    ? withoutSeparator.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase())
    : withoutSeparator;
}

/** Whether `p` lies under the worktree `root`. A sibling whose name starts with the root's name does not. */
export function isPathUnderWorktreeRoot(p: string, root: string, pathModule: PathApi = { normalize, sep }): boolean {
  const base = normalizeWorktreePath(root, pathModule);
  const prefix = base.endsWith(pathModule.sep) ? base : base + pathModule.sep;
  return normalizeWorktreePath(p, pathModule).startsWith(prefix);
}

/** The worktrees of the repository the working tree belongs to, this one included. Empty roots when git cannot list them. */
function listWorktreeRoots(workingDir: string): string[] {
  const roots = [normalizeWorktreePath(workingDir)];
  try {
    const listing = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: workingDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
    for (const line of listing.split('\n')) {
      if (line.startsWith('worktree ')) {
        roots.push(normalizeWorktreePath(line.slice('worktree '.length).replace(/\r$/, '')));
      }
    }
  } catch {
    // Not a git worktree: only this working tree's directory counts.
  }
  return roots;
}

/**
 * The `omc ask` artifact directory that holds `path`: the one of the worktree the path lies in, which a Codex run in a sibling
 * worktree writes to. A path in no worktree (a state directory kept outside the tree) is looked up under this working tree.
 */
function askArtifactDirOf(locator: AskArtifactLocator, path: string): string {
  locator.worktreeRoots ??= listWorktreeRoots(locator.workingDir);
  const containing = locator.worktreeRoots
    .filter((root) => isPathUnderWorktreeRoot(path, root))
    .sort((a, b) => b.length - a.length);
  const root = containing[0] ?? locator.workingDir;
  let dir = locator.artifactDirs.get(root);
  if (dir === undefined) {
    dir = resolve(root, getOmcRoot(root), 'artifacts', 'ask');
    locator.artifactDirs.set(root, dir);
  }
  return dir;
}

/**
 * Reads a regular file of at most `maxBytes`. O_NOFOLLOW refuses a symbolic link, and O_NONBLOCK keeps a FIFO from stalling
 * the hook. Returns null when the file cannot be read under those rules.
 */
function readBoundedRegularFile(path: string, maxBytes: number): { text: string; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      return null;
    }
    return { text: readFileSync(fd, 'utf8'), mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads one reply sidecar that a Codex critic run produced. It must be no larger than ASK_ARTIFACT_MAX_BYTES and written at
 * or after the run was spawned (within ASK_ARTIFACT_CLOCK_SLACK_MS), so a file left by an earlier run does not count.
 */
function readCodexReplyFile(path: string, spawnedAt: number): string | null {
  const file = readBoundedRegularFile(path, ASK_ARTIFACT_MAX_BYTES);
  return file !== null && file.mtimeMs + ASK_ARTIFACT_CLOCK_SLACK_MS >= spawnedAt ? file.text : null;
}

/** The output file of a background Bash run. It holds the path `omc ask` printed, read under the same size limit. */
function readBackgroundOutput(path: string): string | null {
  if (!isAbsolute(path)) {
    return null;
  }
  return readBoundedRegularFile(path, ASK_ARTIFACT_MAX_BYTES)?.text ?? null;
}

/**
 * The answer of one codex artifact: the stdout in `<artifact>.reply.json`, which `omc ask` writes beside the `.md` file.
 * Only an exit code of 0 counts. The sidecar holds no prompt, so nothing the question quoted can approve.
 */
function readCodexReply(artifactPath: string, spawnedAt: number): string | null {
  const text = readCodexReplyFile(artifactPath.replace(/\.md$/, '.reply.json'), spawnedAt);
  if (text === null) {
    return null;
  }
  let sidecar: unknown;
  try {
    sidecar = JSON.parse(text);
  } catch {
    return null;
  }
  if (!sidecar || typeof sidecar !== 'object') {
    return null;
  }
  const { exitCode, stdout } = sidecar as { exitCode?: unknown; stdout?: unknown };
  return exitCode === 0 && typeof stdout === 'string' ? stdout : null;
}

/**
 * Codex replies of one Bash run. `omc ask` prints only the path of its artifact, so the path is read from the output:
 * it must be a `codex-*.md` directly inside the artifact directory of its worktree, and its reply comes from readCodexReply.
 * A relative path (when OMC_STATE_DIR is relative) is resolved against the root of this working tree.
 */
function readCodexRunReplies(toolResultText: string, artifacts: AskArtifactLocator, spawnedAt: number | null): string[] {
  if (spawnedAt === null) {
    return [];
  }

  const replies: string[] = [];
  for (const line of toolResultText.split('\n')) {
    const candidate = line.trim();
    if (!candidate.endsWith('.md')) {
      continue;
    }
    const path = resolve(artifacts.workingDir, candidate);
    if (!basename(path).startsWith('codex-') || normalizeWorktreePath(dirname(path)) !== normalizeWorktreePath(askArtifactDirOf(artifacts, path))) {
      continue;
    }
    const reply = readCodexReply(path, spawnedAt);
    if (reply !== null) {
      replies.push(reply);
    }
  }
  return replies;
}

// Rejection words. REJECT and ITERATE are the critic's template (agents/critic.md, "VERDICT: [REJECT / ITERATE / APPROVE]");
// REJECTED is the word the Ralph verification prompt asks for ("If APPROVED ... If REJECTED").
const CODEX_REJECTION_WORDS: ReadonlySet<string> = new Set(['REJECTED', 'REJECT', 'ITERATE']);
// Approval words. APPROVE is the critic template's word, APPROVED the word the Ralph verification prompt asks for.
const CODEX_APPROVAL_WORDS: ReadonlySet<string> = new Set(['APPROVE', 'APPROVED']);
// The words the stop gate reads on a VERDICT line, as the message for a reply with another word names them.
const CODEX_ACCEPTED_WORDS = 'APPROVE, APPROVED, REJECT, REJECTED, ITERATE';
const MAX_CODEX_REJECTION_FEEDBACK_CHARS = 2000;
const CODEX_VERDICT_LABEL = /^VERDICT:/i;
const CODEX_VERDICT_WORD = /^VERDICT:\s*\[?\s*([A-Za-z_]+)/i;
const CODEX_NEXT_LINE_WORD = /^\[?\s*([A-Za-z_]+)/;
const CODEX_REJECTION_START_LINE = /^(?:REJECTED|REJECT|ITERATE)(?:$|[:.,;]| - )/i;

type CodexVerdict = {
  rejected: boolean;
  approves: boolean;
  feedback: string;
  // The word of a VERDICT line the stop gate does not read ("" when the line is empty); null otherwise.
  unrecognized: string | null;
};

/** The word a bare `VERDICT:` line gives: the first word of the next non-empty line. */
function nextNonEmptyLine(lines: string[], index: number): string {
  return lines.slice(index + 1).find((line) => line !== '') ?? '';
}

function nextLineWord(lines: string[], index: number): string {
  return CODEX_NEXT_LINE_WORD.exec(nextNonEmptyLine(lines, index))?.[1] ?? '';
}

/**
 * Whether a line lists a rejecting and an approving word with `/` or `|`, as the critic template does (`REJECT / ITERATE / APPROVE`).
 * Such a line is quoted from the prompt and gives no verdict. A list of rejecting words alone (`REJECT / ITERATE`) is a verdict. A
 * leading `VERDICT:` label is not part of the list.
 */
function isVerdictTemplate(text: string): boolean {
  const options = text.replace(/^\s*VERDICT:/i, '').replace(/[[\]]/g, '').split(/\s*[/|]\s*/).map((option) => option.trim().toUpperCase());
  return options.some((option) => CODEX_REJECTION_WORDS.has(option)) && options.some((option) => CODEX_APPROVAL_WORDS.has(option));
}

/**
 * The verdict of a Codex reply. Every `*` and backtick is dropped, and `#`, `>`, `-` and spaces are trimmed from the ends of
 * each line. Each `VERDICT:` line gives a word: the word after the label, with or without brackets (`VERDICT: [APPROVE]`), or
 * for a bare label the first word of the next non-empty line. A line that lists a rejecting and an approving word with `/` or `|`,
 * as the critic template does, gives none. A reply with both a rejecting and an approving word does not
 * approve, and counts as rejected. Otherwise the last word decides: a rejecting word rejects, an approving word approves, and
 * any other word (or an empty line) does neither. Then the reply is still open, and `unrecognized` carries that word, so the
 * stop gate can say so. A reply without a VERDICT line keeps the rule for prose: a line that starts with a rejecting word and
 * ends it, or continues with `:`, `.`, `,`, `;` or ` - `, rejects, and otherwise the reply approves. Prose such as "No critical
 * issues found." or "Rejected inputs are handled correctly." does not reject. A rejection carries the reply's text with its
 * findings, cut to MAX_CODEX_REJECTION_FEEDBACK_CHARS so that a long reply cannot bloat the state or the continuation message.
 */
function codexReplyVerdict(text: string): CodexVerdict {
  const lines = text.split('\n').map((raw) => raw.replace(/[*`]/g, '').replace(/^[\s#>-]+|[\s#>-]+$/g, ''));
  const words: string[] = [];
  lines.forEach((line, index) => {
    if (!CODEX_VERDICT_LABEL.test(line)) {
      return;
    }
    const bare = line.slice('VERDICT:'.length).replace(/[\s[\]]/g, '') === '';
    if (isVerdictTemplate(bare ? nextNonEmptyLine(lines, index) : line)) {
      return;
    }
    words.push((bare ? nextLineWord(lines, index) : (CODEX_VERDICT_WORD.exec(line)?.[1] ?? '')).toUpperCase());
  });

  if (words.length > 0) {
    const last = words[words.length - 1] ?? '';
    const rejected = (): CodexVerdict => ({ rejected: true, approves: false, feedback: truncatePromptForEcho(text, MAX_CODEX_REJECTION_FEEDBACK_CHARS - 1), unrecognized: null });
    if (words.some((word) => CODEX_REJECTION_WORDS.has(word)) && words.some((word) => CODEX_APPROVAL_WORDS.has(word))) {
      return rejected();
    }
    if (CODEX_REJECTION_WORDS.has(last)) {
      return rejected();
    }
    if (CODEX_APPROVAL_WORDS.has(last)) {
      return { rejected: false, approves: true, feedback: '', unrecognized: null };
    }
    return { rejected: false, approves: false, feedback: '', unrecognized: last };
  }

  if (lines.some((line) => CODEX_REJECTION_START_LINE.test(line))) {
    return { rejected: true, approves: false, feedback: truncatePromptForEcho(text, MAX_CODEX_REJECTION_FEEDBACK_CHARS - 1), unrecognized: null };
  }
  return { rejected: false, approves: true, feedback: '', unrecognized: null };
}

/** The line the stop gate gives when the newest Codex reply has a VERDICT word it does not read. */
function unrecognizedVerdictNotice(word: string): string {
  const shown = word === '' ? '(empty)' : `"${word}"`;
  return `[CODEX VERDICT NOT RECOGNIZED] The newest Codex reply has the verdict ${shown}, which the stop gate does not read. Put one of these words on the VERDICT line: ${CODEX_ACCEPTED_WORDS}. Until then the verification keeps waiting.`;
}

/**
 * Index of the Codex reply that decides, or -1: the one whose run was spawned last. The spawn time counts, not the time the
 * run finished, so a background run that completes first does not overtake a later run. Only Codex replies are considered.
 */
function latestCodexIndex(outputs: ReviewerOutput[]): number {
  let latest = -1;
  let latestAt = -Infinity;
  outputs.forEach((output, index) => {
    const at = output.spawnedAt ?? -Infinity;
    if (output.codex === true && at >= latestAt) {
      latest = index;
      latestAt = at;
    }
  });
  return latest;
}

/**
 * Reviewer-authored tool results and hand-backs in the scanned window, in
 * transcript order. Each output carries the time its reviewer was spawned, so a
 * caller can tell which request the reviewer answers. A stale verdict left
 * anywhere else in the transcript must not decide the current story. Attribution
 * lives here so the two callers cannot drift apart.
 */
function collectReviewerOutputs(
  transcriptPath: string,
  verificationState: Pick<VerificationState, 'request_id' | 'story_id' | 'critic_mode'> | undefined,
  maxBytes: number,
  artifacts: AskArtifactLocator,
  prefilter?: (content: string) => boolean
): ReviewerOutput[] {
  let content: string;
  try {
    content = readTranscriptTail(transcriptPath, maxBytes);
  } catch {
    return [];
  }
  // Only a Codex critic has signals outside the prefilter: its run's command line, and the task notification that completes a
  // background run, since its reply is not in the transcript.
  const codexMode = matchesVerificationReviewerPath('codex', verificationState);
  if (prefilter && !prefilter(content) && !(codexMode && (content.includes('--agent-prompt') || content.includes('<task-notification>')))) {
    return [];
  }

  // tool_use id -> spawn time of the reviewer it started (null when untimed).
  const reviewerToolUses = new Map<string, number | null>();
  // tool_use ids of the Codex critic runs among them: their output names the artifact, and the reply is in its sidecar.
  const codexRunToolUses = new Set<string>();
  // reviewer agent id -> spawn time of that reviewer.
  const reviewerAgentIds = new Map<string, number | null>();
  // Background Codex runs not yet ended: task id -> spawn time, and the output file that names the artifact.
  const backgroundCodexRuns = new Map<string, { spawnedAt: number | null; outputPath: string }>();
  const outputs: ReviewerOutput[] = [];

  for (const line of splitTranscriptLines(transcriptPath, content, maxBytes)) {
    if (!line.trim() || !REVIEWER_LINE_HINTS.some((hint) => line.includes(hint))) {
      continue;
    }

    let entry: TranscriptApprovalEntry;
    try {
      entry = JSON.parse(line) as TranscriptApprovalEntry;
    } catch {
      continue;
    }

    const parsedAt = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    const at = Number.isFinite(parsedAt) ? parsedAt : null;

    // A hand-back arrives as its own message, whose origin Claude Code stamps.
    // A flag or a note there means its safety review did not pass the report.
    // It only counts when a reviewer this transcript spawned sent it. Approval
    // is then bound by the request-id tag; rejection by the caller's spawn time.
    const origin = entry.attachment?.origin ?? entry.origin;
    if (origin?.handback === true) {
      const text = origin.handbackReportText;
      const spawnedAt = origin.senderTaskId ? reviewerAgentIds.get(origin.senderTaskId) : undefined;
      if (
        !('flagged' in origin) &&
        !origin.handbackNote &&
        spawnedAt !== undefined &&
        verificationState?.request_id &&
        typeof text === 'string'
      ) {
        // The key names the report: the same report read on several stops is one attempt, and a second report of the same reviewer is another.
        outputs.push({ text, spawnedAt, key: `handback:${origin.senderTaskId ?? ''}:${entry.uuid ?? entry.timestamp ?? ''}` });
      }
      continue;
    }

    // A background run completes with a task notification of its own. Its reply is read from the artifact that the output
    // file names, and only once the run has completed. The command line that started it is never read.
    const notice = taskNoticeOf(entry);
    if (notice !== null) {
      const taskId = TASK_NOTIFICATION_ID.exec(notice)?.[1]?.trim();
      const status = TASK_NOTIFICATION_STATUS.exec(notice)?.[1]?.trim();
      const run = codexMode && taskId ? backgroundCodexRuns.get(taskId) : undefined;
      // Only a completed run has a reply to read. Other statuses leave nothing to read.
      if (taskId && run && status === 'completed') {
        backgroundCodexRuns.delete(taskId);
        const output = readBackgroundOutput(run.outputPath);
        const replies = output === null ? [] : readCodexRunReplies(output, artifacts, run.spawnedAt);
        for (const reply of replies) {
          outputs.push({ text: reply, spawnedAt: run.spawnedAt, key: taskId, codex: true });
        }
      }
      continue;
    }

    const blocks = entry.message?.content;
    if (!Array.isArray(blocks)) {
      continue;
    }

    for (const block of blocks) {
      if (block?.type === 'tool_use' && block.id && block.name) {
        if (REVIEWER_TASK_TOOL_NAMES.has(block.name)) {
          const reviewerPath = normalizeReviewerPath((block.input as Record<string, unknown> | undefined)?.subagent_type);
          if (reviewerPath && matchesVerificationReviewerPath(reviewerPath, verificationState)) {
            reviewerToolUses.set(block.id, at);
          }
          continue;
        }

        if (REVIEWER_COMMAND_TOOL_NAMES.has(block.name)) {
          const command = (block.input as Record<string, unknown> | undefined)?.command;
          if (isCodexReviewerCommand(command) && matchesVerificationReviewerPath('codex', verificationState)) {
            reviewerToolUses.set(block.id, at);
            codexRunToolUses.add(block.id);
          }
        }

        continue;
      }

      if (block?.type !== 'tool_result' || !block.tool_use_id) {
        continue;
      }

      const spawnedAt = reviewerToolUses.get(block.tool_use_id);
      if (spawnedAt === undefined) {
        continue;
      }

      if (codexRunToolUses.has(block.tool_use_id)) {
        const text = extractTranscriptText(block.content);
        const launch = backgroundLaunchOf(text, entry.toolUseResult);
        if (launch) {
          backgroundCodexRuns.set(launch.taskId, { spawnedAt, outputPath: launch.outputPath });
          continue;
        }
        for (const reply of readCodexRunReplies(text, artifacts, spawnedAt)) {
          outputs.push({ text: reply, spawnedAt, key: block.tool_use_id, codex: true });
        }
        continue;
      }

      if (entry.toolUseResult?.agentId) {
        reviewerAgentIds.set(entry.toolUseResult.agentId, spawnedAt);
      }
      // Handed back: read from its own message above, never from this result.
      if (entry.toolUseResult?.handback) {
        continue;
      }

      const text = extractTranscriptText(block.content);
      if (text) {
        outputs.push({ text, spawnedAt, key: block.tool_use_id });
      }
    }
  }

  return outputs;
}

/** Whether reviewer output approves, and the word of the newest Codex reply that the stop gate does not read (null when none). */
type ApprovalScan = { approved: boolean; unrecognizedVerdict: string | null };

function checkReviewerAuthoredApprovalInMessages(
  transcriptPath: string,
  verificationState: Pick<VerificationState, 'request_id' | 'story_id' | 'critic_mode' | 'requested_at'> | undefined,
  artifacts: AskArtifactLocator,
  maxBytes = TRANSCRIPT_TAIL_BYTES
): ApprovalScan {
  // Cheap prefilter: the approval tag has to appear in the scanned window.
  // Skips JSON-parsing megabytes of transcript when no reviewer approved.
  // detectArchitectApproval() matches the marker case-insensitively, so this
  // filter has to as well or valid reviewer output would stay pending.
  const outputs = collectReviewerOutputs(
    transcriptPath,
    verificationState,
    maxBytes,
    artifacts,
    (content) => /verified_complete/i.test(content),
  );
  // Of several Codex replies in the window only the latest one decides: an earlier approval does not outlive a later reply
  // that does not approve. That reply must approve by its verdict, which the rejection check reads from the same verdict.
  const latestCodex = latestCodexIndex(outputs);
  const approved = outputs.some((output, index) => {
    if (output.codex === true) {
      return index === latestCodex
        && detectArchitectApproval(output.text, verificationState)
        && codexReplyVerdict(output.text).approves;
    }
    return detectArchitectApproval(output.text, verificationState);
  });
  // The word is named only for a reply spawned for the current request; an older run's reply says nothing about it.
  const latest = latestCodex >= 0 ? outputs[latestCodex] : undefined;
  const requestedAt = verificationState?.requested_at ? Date.parse(verificationState.requested_at) : NaN;
  const unrecognizedVerdict = latest !== undefined && (!Number.isFinite(requestedAt) || (latest.spawnedAt ?? -Infinity) >= requestedAt)
    ? codexReplyVerdict(latest.text).unrecognized
    : null;
  return { approved, unrecognizedVerdict };
}

type TranscriptUsage = {
  context_window?: unknown;
  input_tokens?: unknown;
};

type TranscriptUsageEntry = {
  context_window?: unknown;
  usage?: TranscriptUsage;
  message?: { context_window?: unknown; usage?: TranscriptUsage };
} | null;

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function estimateTranscriptContextPercent(transcriptPath?: string): number {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return 0;
  }

  try {
    // Newest value wins for each field, taken separately: the window and the input count may
    // sit on different records. Only JSON fields of a record count, so keys inside tool
    // arguments cannot decide the stop.
    const lines = readTranscriptTailLines(transcriptPath);
    let contextWindow: number | undefined;
    let inputTokens: number | undefined;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line) continue;

      let entry: TranscriptUsageEntry;
      try {
        entry = JSON.parse(line) as TranscriptUsageEntry;
      } catch {
        continue;
      }

      const usage = entry?.message?.usage ?? entry?.usage;
      contextWindow ??= finiteNumber(usage?.context_window)
        ?? finiteNumber(entry?.message?.context_window)
        ?? finiteNumber(entry?.context_window);
      inputTokens ??= finiteNumber(usage?.input_tokens);
      if (contextWindow !== undefined && inputTokens !== undefined) break;
    }

    if (contextWindow === undefined || contextWindow <= 0 || inputTokens === undefined) {
      return 0;
    }
    return Math.round((inputTokens / contextWindow) * 100);
  } catch {
    return 0;
  }
}

function isCriticalContextStop(stopContext?: StopContext): boolean {
  if (isContextLimitStop(stopContext)) {
    return true;
  }

  const transcriptPath = stopContext?.transcript_path ?? stopContext?.transcriptPath;
  return estimateTranscriptContextPercent(transcriptPath) >= CRITICAL_CONTEXT_STOP_PERCENT;
}

const AWAITING_CONFIRMATION_TTL_MS = 2 * 60 * 1000;

function isAwaitingConfirmation(state: unknown): boolean {
  if (!state || typeof state !== 'object') {
    return false;
  }

  const stateRecord = state as Record<string, unknown>;
  if (stateRecord.awaiting_confirmation !== true) {
    return false;
  }

  const setAt =
    (typeof stateRecord.awaiting_confirmation_set_at === 'string' && stateRecord.awaiting_confirmation_set_at) ||
    (typeof stateRecord.started_at === 'string' && stateRecord.started_at) ||
    null;

  if (!setAt) {
    return false;
  }

  const setAtMs = new Date(setAt).getTime();
  if (!Number.isFinite(setAtMs)) {
    return false;
  }

  return Date.now() - setAtMs < AWAITING_CONFIRMATION_TTL_MS;
}

/**
 * Check for architect approval in session transcript.
 *
 * `transcriptPath` comes from the Stop payload ([CC] writes
 * `<CLAUDE_CONFIG_DIR>/projects/<slug>/<sessionId>.jsonl`). The legacy
 * `sessions/<id>/messages.json` locations are kept as a fallback for hosts
 * that still write them; nothing in OMC writes that file.
 */
function checkArchitectApprovalInTranscript(
  sessionId: string,
  verificationState: Pick<VerificationState, 'request_id' | 'story_id' | 'critic_mode' | 'requested_at'> | undefined,
  artifacts: AskArtifactLocator,
  transcriptPath?: string
): ApprovalScan {
  const claudeDir = getClaudeConfigDir();
  const candidates = [
    transcriptPath,
    join(claudeDir, 'sessions', sessionId, 'messages.json'),
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0);

  const seen = new Set<string>();
  let unrecognizedVerdict: string | null = null;
  for (const candidate of candidates) {
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (!existsSync(candidate)) {
      continue;
    }

    try {
      const scan = checkReviewerAuthoredApprovalInMessages(candidate, verificationState, artifacts, TRANSCRIPT_APPROVAL_SCAN_BYTES);
      if (scan.approved) {
        return { approved: true, unrecognizedVerdict: null };
      }
      unrecognizedVerdict ??= scan.unrecognizedVerdict;
    } catch {
      continue;
    }
  }

  return { approved: false, unrecognizedVerdict };
}

/** The rejection the stop gate can apply: `key` names the reviewer run that gave it (empty when not rejected). */
type RejectionScan = { rejected: boolean; feedback: string; key: string };

/**
 * Check for architect rejection in session transcript.
 *
 * A rejection is only accepted from a reviewer that the active verification
 * request spawned, meaning one spawned at or after that request was created.
 * Hand-backs are matched the same way; their wording never names the request.
 * `detectArchitectRejection()` matches loose wording without any correlation,
 * so reading raw transcript text would let a previous story's rejection mark
 * the story now under review as incomplete.
 */
function checkArchitectRejectionInTranscript(
  sessionId: string,
  verificationState: Pick<VerificationState, 'story_id' | 'critic_mode' | 'requested_at' | 'counted_rejections'> | undefined,
  artifacts: AskArtifactLocator,
  transcriptPath?: string
): RejectionScan {
  const claudeDir = getClaudeConfigDir();
  const possiblePaths = [
    transcriptPath,
    join(claudeDir, 'sessions', sessionId, 'transcript.md'),
    join(claudeDir, 'sessions', sessionId, 'messages.json'),
    join(claudeDir, 'transcripts', `${sessionId}.md`)
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0);

  const requestedAt = verificationState?.requested_at
    ? Date.parse(verificationState.requested_at)
    : NaN;
  const sinceMs = Number.isFinite(requestedAt) ? requestedAt : null;

  for (const candidate of possiblePaths) {
    if (!existsSync(candidate)) {
      continue;
    }

    try {
      if (candidate.endsWith('.md')) {
        // Plain-text transcripts carry no reviewer attribution. They are a
        // legacy non-[CC] shape, so keep the original tail heuristic there
        // rather than silently dropping rejection support for those hosts.
        const result = detectArchitectRejection(readTranscriptTail(candidate));
        if (result.rejected) {
          return { rejected: true, feedback: result.feedback, key: `plain:${result.feedback}` };
        }
        continue;
      }

      const outputs = collectReviewerOutputs(
        candidate,
        verificationState,
        TRANSCRIPT_APPROVAL_SCAN_BYTES,
        artifacts,
        // Same pattern set the detector uses, so the prefilter cannot reject
        // wording that detectArchitectRejection() would have accepted.
        (content) => hasRejectionSignal(content),
      );
      const latestCodex = latestCodexIndex(outputs);
      for (const [index, output] of outputs.entries()) {
        // Of the Codex replies in the window only the latest one decides, as it does for approval.
        if (output.codex === true && index !== latestCodex) {
          continue;
        }
        // Only a reviewer spawned at or after this request was created can answer
        // it. A reviewer spawned earlier answered an older request, and a spawn
        // without a timestamp cannot be placed, so neither decides this one.
        if (sinceMs !== null && (output.spawnedAt === null || output.spawnedAt < sinceMs)) {
          continue;
        }
        // A rejection costs one attempt: one already counted for this request is not applied again.
        if (verificationState?.counted_rejections?.includes(output.key)) {
          continue;
        }
        const result = output.codex === true ? codexReplyVerdict(output.text) : detectArchitectRejection(output.text);
        if (result.rejected) {
          return { rejected: true, feedback: result.feedback, key: output.key };
        }
      }
    } catch {
      continue;
    }
  }
  return { rejected: false, feedback: '', key: '' };
}

/**
 * Ends a Ralph loop at its hard iteration limit: the mode is auto-disabled, and the stop is blocked once with the notice.
 */
function ralphHardLimitStop(
  workingDir: string,
  state: RalphLoopState,
  sessionId: string | undefined,
  ralphStatePath: string,
  hardMax: number,
): PersistentModeResult {
  state.active = false;
  if (!shouldWriteStateBack(ralphStatePath)) {
    return { shouldBlock: false, message: '', mode: 'none' };
  }
  writeRalphState(workingDir, state, sessionId);
  return {
    shouldBlock: true,
    message: `[RALPH - HARD LIMIT] Reached hard max iterations (${hardMax}). Mode auto-disabled. Restart with /oh-my-claudecode:ralph if needed.`,
    mode: 'ralph',
    metadata: { iteration: state.iteration, maxIterations: state.max_iterations }
  };
}

/**
 * Check Ralph Loop state and determine if it should continue
 * Now includes Architect verification for completion claims
 */
async function checkRalphLoop(
  sessionId?: string,
  directory?: string,
  cancelInProgress?: boolean,
  transcriptPath?: string
): Promise<PersistentModeResult | null> {
  const workingDir = resolveToWorktreeRoot(directory);
  const artifacts = createAskArtifactLocator(workingDir);
  const state = readRalphState(workingDir, sessionId);
  const ralphStatePath = sessionId
    ? resolveSessionStatePaths('ralph', sessionId, workingDir).sessionScoped
    : resolveSessionStatePaths('ralph', undefined, workingDir).legacy;

  if (!state || !state.active || isStaleModeState(state, workingDir, sessionId)) {
    return null;
  }

  // Session isolation. `readRalphState()` already enforces the lenient form
  // ("only reject when BOTH sides have defined session_ids that differ"),
  // so by the time we get here, the state file is either explicitly bound
  // to this session or has no session_id at all (legacy/unbound state).
  //
  // The previous strict check `state.session_id !== sessionId` rejected the
  // legitimate case where one side is undefined and the other is a UUID,
  // which broke iteration counting on every Ralph loop where the state file
  // lacked a session_id (or the Stop hook lost it). Symptom: ralph:1/100
  // stuck forever in the HUD even on multi-hour sessions where the Stop
  // hook fired many times.
  if (state.session_id && sessionId && state.session_id !== sessionId) {
    return null;
  }

  if (isAwaitingConfirmation(state)) {
    return null;
  }

  // Explicit cancellation window: never re-arm Ralph internals while cancel is in progress.
  // Uses cached cancel signal from checkPersistentModes to avoid TOCTOU re-reads.
  if (cancelInProgress) {
    return {
      shouldBlock: false,
      message: '',
      mode: 'none'
    };
  }

  // Check team pipeline state coordination
  // When team mode is active alongside ralph, respect team phase transitions
  const teamState = readTeamPipelineState(workingDir, sessionId);
  if (teamState && teamState.active !== undefined && !isStaleModeState(teamState, workingDir, sessionId)) {
    const teamPhase: TeamPipelinePhase = teamState.phase;

    // If team pipeline reached a terminal state, ralph should also complete
    if (teamPhase === 'complete') {
      clearRalphState(workingDir, sessionId);
      clearVerificationState(workingDir, sessionId);
      return {
        shouldBlock: false,
        message: `[RALPH LOOP COMPLETE - TEAM] Team pipeline completed successfully. Ralph loop ending after ${state.iteration} iteration(s).`,
        mode: 'none'
      };
    }
    if (teamPhase === 'failed') {
      clearRalphState(workingDir, sessionId);
      clearVerificationState(workingDir, sessionId);
      return {
        shouldBlock: false,
        message: `[RALPH LOOP STOPPED - TEAM FAILED] Team pipeline failed. Ralph loop ending after ${state.iteration} iteration(s).`,
        mode: 'none'
      };
    }
    if (teamPhase === 'cancelled') {
      clearRalphState(workingDir, sessionId);
      clearVerificationState(workingDir, sessionId);
      return {
        shouldBlock: false,
        message: `[RALPH LOOP CANCELLED - TEAM] Team pipeline was cancelled. Ralph loop ending after ${state.iteration} iteration(s).`,
        mode: 'none'
      };
    }
  }

  // Check for existing verification state (architect verification in progress)
  let verificationState = readVerificationState(workingDir, sessionId);
  // Set when the newest Codex reply has a VERDICT word the stop gate does not read; the reminder names it.
  let codexVerdictNotice: string | null = null;

  if (verificationState?.pending) {
    const prdStatus = getPrdCompletionStatus(workingDir, sessionId);
    const verifiedStory = verificationState.verification_scope === 'story' && verificationState.story_id
      ? getStory(workingDir, verificationState.story_id, sessionId)
      : undefined;
    const staleVerification = verificationState.verification_scope === 'story'
      ? !verifiedStory?.passes || verifiedStory.architectVerified === true
        || verifiedStory.governingCriteriaRevision !== verificationState.criteria_revision
      : prdStatus.hasPrd && (!prdStatus.allComplete
        || (() => {
          const prd = readPrd(workingDir, sessionId);
          return !prd || getPrdGoverningCriteriaRevision(prd) !== verificationState.criteria_revision;
        })());

    if (staleVerification) {
      if (consumeVerificationRequest(workingDir, verificationState.request_id, sessionId)) {
        const refreshedState = readRalphState(workingDir, sessionId);
        if (refreshedState) {
          refreshedState.current_story_id = prdStatus.nextStory?.id;
          writeRalphState(workingDir, refreshedState, sessionId);
        }
      }
      verificationState = null;
    }

    if (verificationState?.pending) {
    // Verification is in progress - check for architect's response
    if (sessionId) {
      // Check for architect approval
      const approvalScan = checkArchitectApprovalInTranscript(sessionId, verificationState, artifacts, transcriptPath);
      if (!approvalScan.approved && approvalScan.unrecognizedVerdict !== null) {
        codexVerdictNotice = unrecognizedVerdictNotice(approvalScan.unrecognizedVerdict);
      }
      if (approvalScan.approved) {
        if (verificationState.verification_scope === 'story' && verificationState.story_id) {
          const consumed = consumeStoryArchitectApproval(
            workingDir,
            verificationState.story_id,
            verificationState.criteria_revision ?? '',
            sessionId,
            undefined,
            undefined,
            () => consumeVerificationRequest(workingDir, verificationState!.request_id, sessionId),
          );
          if (!consumed) {
            verificationState = null;
          }

          if (consumed) {
            const refreshedState = readRalphState(workingDir, sessionId);
            if (refreshedState) {
              const refreshedPrd = getPrdCompletionStatus(workingDir, sessionId);
              refreshedState.current_story_id = refreshedPrd.nextStory?.id;
              writeRalphState(workingDir, refreshedState, sessionId);
            }
          }
          verificationState = readVerificationState(workingDir, sessionId);
        } else {
          // Architect approved - truly complete
          const criticMode = verificationState.critic_mode;
          // Capture every terminal cleanup target before consuming the request.
          // A same-session replacement may be published immediately after the
          // request disappears; cleanup must remain bound to these generations.
          const snapshot = { ...verificationState! };
          const verificationPath = resolveVerificationStatePath(workingDir, sessionId);
          const verificationCleanupSnapshot = captureStateFileGeneration(verificationPath);
          const ralphSnapshot = readRalphState(workingDir, sessionId);
          const ralphCleanupSnapshot: ModeStateCleanupSnapshot | undefined = ralphSnapshot
            ? captureModeStateCleanup('ralph', workingDir, sessionId)
            : undefined;
          const consume = () => {
            const consumed = verificationCleanupSnapshot
              ? clearStateFileLockedIf(
                verificationPath,
                current => current.request_id === verificationState!.request_id,
                undefined,
                verificationCleanupSnapshot.generation,
              ) === 'cleared'
              : false;
            if (consumed) forceTerminalCleanupReplacementForTest();
            return consumed;
          };
          const cleanup = () => {
            const locked = withStateFileMutationLock(verificationPath, () => {
              if (existsSync(verificationPath)) return false;
              const ralphCleared = !ralphSnapshot || !ralphCleanupSnapshot
                ? !ralphSnapshot
                : clearModeStateFile(
                  'ralph',
                  workingDir,
                  sessionId,
                  ralphSnapshot as unknown as Record<string, unknown>,
                  ralphCleanupSnapshot,
                );
              return ralphCleared;
            }, true);
            if (locked.acquired && locked.value === true) return true;
            if (ralphSnapshot) restoreRalphStateIfAbsent(workingDir, ralphSnapshot, sessionId);
            restoreVerificationRequestIfAbsent(workingDir, snapshot, sessionId);
            return false;
          };
          const consumed = !prdStatus.hasPrd
            ? consume() && cleanup()
            : consumeCompletionArchitectApproval(
              workingDir,
              verificationState.criteria_revision ?? '',
              sessionId,
              consume,
              undefined,
              cleanup,
            );
          if (!consumed) {
            verificationState = null;
          }
          if (!consumed) {
            return {
              shouldBlock: true,
              message: '[RALPH VERIFICATION INVALIDATED] The PRD changed while approval was being consumed. Re-run verification against the current criteria.',
              mode: 'ralph',
            };
          }
          const criticLabel = criticMode === 'codex'
            ? 'Codex critic'
            : criticMode === 'critic'
              ? 'Critic'
              : 'Architect';
          return {
            shouldBlock: false,
            message: `[RALPH LOOP VERIFIED COMPLETE] ${criticLabel} verified task completion after ${state.iteration} iteration(s). Excellent work!`,
            mode: 'none'
          };
        }
      }

      // Check for architect rejection. Without a pending request there is no
      // verdict to apply, so skip the scan entirely.
      const rejection = verificationState
        ? checkArchitectRejectionInTranscript(sessionId, verificationState, artifacts, transcriptPath)
        : { rejected: false, feedback: '', key: '' };
      if (verificationState && rejection.rejected) {
        if (verificationState.verification_scope === 'story' && verificationState.story_id) {
          markStoryIncomplete(workingDir, verificationState.story_id, rejection.feedback, sessionId);
        }
        // Architect rejected - continue with feedback
        recordArchitectFeedback(workingDir, false, rejection.feedback, sessionId, rejection.key);
        const updatedVerification = readVerificationState(workingDir, sessionId);
        verificationState = updatedVerification;

        if (updatedVerification) {
          const continuationPrompt = getArchitectRejectionContinuationPrompt(updatedVerification);
          return {
            shouldBlock: true,
            message: continuationPrompt,
            mode: 'ralph',
            metadata: {
              iteration: state.iteration,
              maxIterations: state.max_iterations
            }
          };
        }
      }
    }
    }

    if (verificationState?.pending) {
      const storyUnderReview = verificationState.story_id
        ? getStory(workingDir, verificationState.story_id, sessionId) ?? undefined
        : undefined;

      // Verification still pending - remind to run the selected reviewer
      const verificationPrompt = getArchitectVerificationPrompt(verificationState, storyUnderReview);
      const notices = codexVerdictNotice !== null ? [codexVerdictNotice] : [];
      return {
        shouldBlock: true,
        message: [...notices, verificationPrompt].join('\n\n'),
        mode: 'ralph',
        metadata: {
          iteration: state.iteration,
          maxIterations: state.max_iterations
        }
      };
    }
  }

  const prdStatus = getPrdCompletionStatus(workingDir, sessionId);
  const currentStory = state.current_story_id
    ? getStory(workingDir, state.current_story_id, sessionId)
    : prdStatus.nextStory;

  if (currentStory?.passes && currentStory.architectVerified !== true) {
    const startedVerification = startVerification(
      workingDir,
      `Story ${currentStory.id} is marked passes: true and requires architect approval before Ralph can progress.`,
      state.prompt,
      state.critic_mode,
      sessionId,
      currentStory
    );

    return {
      shouldBlock: true,
      message: getArchitectVerificationPrompt(startedVerification, currentStory),
      mode: 'ralph',
      metadata: {
        iteration: state.iteration,
        maxIterations: state.max_iterations
      }
    };
  }

  // Check for PRD-based completion (all stories have passes: true and are architect-verified).
  // Enter a verification phase instead of clearing Ralph immediately.
  if (prdStatus.hasPrd && prdStatus.allComplete) {
    const startedVerification = startVerification(
      workingDir,
      `All ${prdStatus.status?.total || 0} PRD stories are marked passes: true.`,
      state.prompt,
      state.critic_mode,
      sessionId
    );

    return {
      shouldBlock: true,
      message: getArchitectVerificationPrompt(startedVerification),
      mode: 'ralph',
      metadata: {
        iteration: state.iteration,
        maxIterations: state.max_iterations
      }
    };
  }

  // Hard max: check iteration count directly against the security limit,
  // independent of max_iterations, so it cannot be bypassed by a high
  // initial max_iterations value.
  const hardMax = getHardMaxIterations();
  if (hardMax > 0 && state.iteration >= hardMax) {
    return ralphHardLimitStop(workingDir, state, sessionId, ralphStatePath, hardMax);
  }

  // Check max iterations — extend limit so user-visible cancellation
  // remains the only explicit termination path.
  if (state.iteration >= state.max_iterations) {
    state.max_iterations += 10;
    if (!shouldWriteStateBack(ralphStatePath)) {
      return {
        shouldBlock: false,
        message: '',
        mode: 'none'
      };
    }
    writeRalphState(workingDir, state, sessionId);
  }

  // Read tool error before generating message
  const toolError = readLastToolError(workingDir, sessionId);
  const errorGuidance = getToolErrorRetryGuidance(toolError);

  // Increment and continue
  const newState = incrementRalphIteration(workingDir, sessionId);
  if (!newState) {
    return null;
  }

  // Get PRD context for injection
  const ralphContext = getRalphContext(workingDir, sessionId);
  const activePrdPath = prdStatus.hasPrd ? findPrdPath(workingDir, sessionId) : null;
  const prdInstruction = prdStatus.hasPrd
    ? `2. Check ${activePrdPath ?? 'prd.json'} - verify the current story's acceptance criteria are met, then create a revision-bound completion claim: set passes to true and set completionCriteriaRevision to the story's current governingCriteriaRevision. If implementation proves an acceptance criterion empirically false, record an evidence-backed amendment (replace or supersede it, retaining the original verbatim in the story's criterionAmendments ledger with reason, evidence, authority, and timestamp) instead of silently deleting the criterion or claiming it passes. Are ALL stories complete?`
    : `2. Check your todo list - are ALL items marked complete?`;

  const continuationPrompt = `<ralph-continuation>
${errorGuidance ? errorGuidance + '\n' : ''}
[RALPH - ITERATION ${newState.iteration}/${newState.max_iterations}]

The task is NOT complete yet. Continue working.
${ralphContext}
CRITICAL INSTRUCTIONS:
1. Review your progress and the original task
${prdInstruction}
3. Continue from where you left off
4. When FULLY complete (after ${state.critic_mode === 'codex' ? 'Codex critic' : state.critic_mode === 'critic' ? 'Critic' : 'Architect'} verification), run \`/oh-my-claudecode:cancel\` to cleanly exit and clean up state files. If cancel fails, report the failure and retry within the same session scope. Cancel all sessions only when the user explicitly requests \`--all\`.
5. Do NOT stop until the task is truly done

${newState.prompt ? `Original task: ${truncatePromptForEcho(newState.prompt)}` : ''}

</ralph-continuation>

---

`;

  return {
    shouldBlock: true,
    message: continuationPrompt,
    mode: 'ralph',
    metadata: {
      iteration: newState.iteration,
      maxIterations: newState.max_iterations,
      toolError: toolError || undefined
    }
  };
}

// ---------------------------------------------------------------------------
// Stop Breaker helpers (shared by team pipeline and ralplan)
// ---------------------------------------------------------------------------

interface StopBreakerState {
  count: number;
  updated_at: string;
}

function readStopBreaker(directory: string, name: string, sessionId?: string, ttlMs?: number): number {
  const stateDir = sessionId
    ? join(getOmcRoot(directory), 'state', 'sessions', sessionId)
    : join(getOmcRoot(directory), 'state');
  const breakerPath = join(stateDir, `${name}-stop-breaker.json`);

  try {
    if (!existsSync(breakerPath)) return 0;
    const raw = JSON.parse(readFileSync(breakerPath, 'utf-8')) as StopBreakerState;
    if (ttlMs && raw.updated_at) {
      const updatedAt = new Date(raw.updated_at).getTime();
      if (Number.isFinite(updatedAt) && Date.now() - updatedAt > ttlMs) {
        unlinkSync(breakerPath);
        return 0;
      }
    }
    return typeof raw.count === 'number' ? raw.count : 0;
  } catch {
    return 0;
  }
}

function writeStopBreaker(directory: string, name: string, count: number, sessionId?: string): void {
  const stateDir = sessionId
    ? join(getOmcRoot(directory), 'state', 'sessions', sessionId)
    : join(getOmcRoot(directory), 'state');

  try {
    mkdirSync(stateDir, { recursive: true });
    const breakerPath = join(stateDir, `${name}-stop-breaker.json`);
    const data: StopBreakerState = { count, updated_at: new Date().toISOString() };
    atomicWriteJsonSync(breakerPath, data);
  } catch {
    // Ignore write errors — fail-open
  }
}

// ---------------------------------------------------------------------------
// Thinking-only streak guard (issue #3280)
//
// A persistent mode (ralph/autopilot/team/ralplan/…) re-injects a
// continuation prompt on every Stop while the mode is active. If the agent
// answers each continuation with only thinking blocks and never a tool_use,
// no work happens but tokens keep burning. Bound that failure: count
// consecutive thinking-only assistant turns and release the stop once the
// streak hits a conservative threshold. Any tool_use turn resets the streak,
// and every read/parse path fails open (keep enforcing) so a flaky transcript
// never short-circuits a healthy persistent mode.
// ---------------------------------------------------------------------------

const THINKING_ONLY_STREAK_BREAKER = 'thinking-only-streak';
const THINKING_ONLY_STREAK_MAX = 3;
const THINKING_ONLY_STREAK_TTL_MS = 5 * 60 * 1000; // 5 min
const THINKING_ONLY_STREAK_BAILOUT_MESSAGE =
  `[PERSISTENT MODE PAUSED - NO TOOL PROGRESS] The last ${THINKING_ONLY_STREAK_MAX} assistant turns ` +
  'produced only thinking with no tool calls, so the persistent-mode stop guard is releasing this ' +
  'stop to avoid an infinite loop. Resume manually with a concrete next action (run a tool/command) ' +
  'or /cancel the active mode.';

type ThinkingOnlyClassification = 'tool_use' | 'thinking_only' | 'indeterminate';

/**
 * Does a user-role transcript record carry a tool_result block? A tool_result
 * only exists because the assistant invoked a tool earlier in the same turn, so
 * its presence proves the most recent assistant turn made tool progress.
 */
function userRecordHasToolResult(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) => (block as { type?: unknown } | null)?.type === 'tool_result',
  );
}

/**
 * Classify the most recent assistant *turn* in a transcript as making tool
 * progress, being thinking-only, or indeterminate. A turn spans every assistant
 * record (and interleaved tool_result records) back to the preceding real user
 * message, so a productive turn whose final record is plain text — tool_use
 * earlier, trailing text before stop — still classifies as tool_use rather than
 * leaking through as indeterminate.
 *
 * Reads only the bounded transcript tail (never the whole file) and treats any
 * unreadable/ambiguous shape as indeterminate so callers fail open.
 */
function classifyLastAssistantTurn(transcriptPath: string): ThinkingOnlyClassification {
  let lines: string[];
  let truncated: boolean;
  try {
    lines = readTranscriptTailLines(transcriptPath, TURN_CLASSIFY_TAIL_BYTES);
    truncated = statSync(transcriptPath).size > TURN_CLASSIFY_TAIL_BYTES;
  } catch {
    return 'indeterminate';
  }

  let sawAssistant = false;
  let hasThinking = false;
  let sawUserBoundary = false;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;

    let parsed: { type?: string; message?: { role?: string; content?: unknown } };
    try {
      parsed = JSON.parse(line);
    } catch {
      // Skip non-JSON/truncated lines and keep scanning backward.
      continue;
    }

    const role = parsed?.message?.role;
    const isAssistant = parsed?.type === 'assistant' || role === 'assistant';
    if (isAssistant) {
      sawAssistant = true;
      const content = parsed.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          const blockType = (block as { type?: unknown } | null)?.type;
          if (blockType === 'tool_use') {
            // Any tool_use anywhere in the most recent turn is real progress.
            return 'tool_use';
          }
          if (blockType === 'thinking' || blockType === 'redacted_thinking') {
            hasThinking = true;
          }
        }
      }
      // Non-array (string/missing) content carries no structured block; keep
      // scanning the rest of the turn rather than bailing out early.
      continue;
    }

    const isUser = parsed?.type === 'user' || role === 'user';
    if (isUser) {
      // A tool_result confirms the turn invoked a tool, so it made progress.
      if (userRecordHasToolResult(parsed.message?.content)) {
        return 'tool_use';
      }
      // A real user message marks the start of the most recent assistant turn.
      sawUserBoundary = true;
      break;
    }

    // Other record types (system/summary/…) are turn-neutral; keep scanning.
  }

  if (!sawAssistant) return 'indeterminate';
  // A truncated window that never reached a user record may have cut off the rest of
  // this turn (for example a large tool_result), so it cannot be confirmed thinking-only.
  if (truncated && !sawUserBoundary) return 'indeterminate';
  return hasThinking ? 'thinking_only' : 'indeterminate';
}

/**
 * Bound persistent-mode continuation loops that make no tool progress.
 *
 * Only acts when a mode would otherwise block the stop. A tool_use turn resets
 * the streak; a thinking-only turn increments it and, once it reaches
 * THINKING_ONLY_STREAK_MAX, releases the stop (and clears the counter) instead
 * of re-injecting another continuation prompt. Indeterminate/unreadable
 * transcripts leave the streak untouched and keep the original blocking result.
 */
function applyThinkingOnlyStreakGuard(
  result: PersistentModeResult,
  workingDir: string,
  sessionId?: string,
  stopContext?: StopContext,
): PersistentModeResult {
  // Non-blocking results already let the session stop — no loop to bound.
  if (!result.shouldBlock) return result;

  const transcriptPath = stopContext?.transcript_path ?? stopContext?.transcriptPath;
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return result; // fail open: cannot classify without a transcript
  }

  let classification: ThinkingOnlyClassification;
  try {
    classification = classifyLastAssistantTurn(transcriptPath);
  } catch {
    return result; // fail open on any unexpected read/parse error
  }

  if (classification === 'tool_use') {
    // Real progress — reset the streak and keep enforcing.
    writeStopBreaker(workingDir, THINKING_ONLY_STREAK_BREAKER, 0, sessionId);
    return result;
  }

  if (classification === 'indeterminate') {
    // Cannot confirm a thinking-only stall — keep enforcing, leave streak as is.
    return result;
  }

  const streak = readStopBreaker(
    workingDir,
    THINKING_ONLY_STREAK_BREAKER,
    sessionId,
    THINKING_ONLY_STREAK_TTL_MS,
  ) + 1;

  if (streak >= THINKING_ONLY_STREAK_MAX) {
    // Bail out: release the stop and clear the counter for a clean restart.
    writeStopBreaker(workingDir, THINKING_ONLY_STREAK_BREAKER, 0, sessionId);
    return {
      shouldBlock: false,
      message: THINKING_ONLY_STREAK_BAILOUT_MESSAGE,
      mode: 'none',
    };
  }

  writeStopBreaker(workingDir, THINKING_ONLY_STREAK_BREAKER, streak, sessionId);
  return result;
}

// ---------------------------------------------------------------------------
// Team Pipeline enforcement (standalone team mode)
// ---------------------------------------------------------------------------

const TEAM_PIPELINE_STOP_BLOCKER_MAX = 20;
const TEAM_PIPELINE_STOP_BLOCKER_TTL_MS = 5 * 60 * 1000; // 5 min

/**
 * Check Team Pipeline state for standalone team mode enforcement.
 * When team runs WITHOUT ralph, this provides the stop-hook blocking.
 * When team runs WITH ralph, checkRalphLoop() handles it (higher priority).
 */
async function checkTeamPipeline(
  sessionId?: string,
  directory?: string,
  cancelInProgress?: boolean
): Promise<PersistentModeResult | null> {
  const workingDir = resolveToWorktreeRoot(directory);
  const teamState = readTeamPipelineState(workingDir, sessionId);

  if (!teamState) {
    return null;
  }

  if (!teamState.active) {
    writeStopBreaker(workingDir, 'team-pipeline', 0, sessionId);
    const inactive: PersistentModeResult = {
      shouldBlock: false,
      message: '',
      mode: 'team'
    };
    inactiveModeResults.add(inactive);
    return inactive;
  }


  // Session isolation: readTeamPipelineState already checks session_id match
  // and returns null on mismatch (team-pipeline/state.ts:81)

  // Cancel-in-progress bypass
  if (cancelInProgress) {
    return markInactive({
      shouldBlock: false,
      message: '',
      mode: 'team'
    });
  }

  // Read phase from canonical team-pipeline/current_phase shape first,
  // then fall back to bridge.ts / legacy stage fields for compatibility.
  const rawPhase = teamState.phase
    ?? (teamState as unknown as Record<string, unknown>).current_phase
    ?? (teamState as unknown as Record<string, unknown>).currentStage
    ?? (teamState as unknown as Record<string, unknown>).current_stage
    ?? (teamState as unknown as Record<string, unknown>).stage;

  if (typeof rawPhase !== 'string') {
    // Fail-open but still claim mode='team' so bridge.ts defers to this result
    // instead of running its own team enforcement (which could falsely block).
    return markInactive({ shouldBlock: false, message: '', mode: 'team' });
  }
  const phase = rawPhase.trim().toLowerCase();

  // Terminal phases — allow stop
  if (phase === 'complete' || phase === 'completed' || phase === 'failed' || phase === 'cancelled' || phase === 'canceled' || phase === 'cancel') {
    writeStopBreaker(workingDir, 'team-pipeline', 0, sessionId);
    return markInactive({
      shouldBlock: false,
      message: '',
      mode: 'team'
    });
  }

  // Fail-open: only known active phases should block.
  // Missing, malformed, or unknown phases do not block (safety principle).
  const KNOWN_ACTIVE_PHASES = new Set(['team-plan', 'team-prd', 'team-exec', 'team-verify', 'team-fix']);
  if (!KNOWN_ACTIVE_PHASES.has(phase)) {
    // Still claim mode='team' so bridge.ts defers
    return markInactive({ shouldBlock: false, message: '', mode: 'team' });
  }

  // Status-level terminal check (bridge.ts format uses `status` field)
  const rawStatus = (teamState as unknown as Record<string, unknown>).status;
  const status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : null;
  if (status === 'cancelled' || status === 'canceled' || status === 'cancel' || status === 'failed' || status === 'complete' || status === 'completed') {
    writeStopBreaker(workingDir, 'team-pipeline', 0, sessionId);
    return markInactive({
      shouldBlock: false,
      message: '',
      mode: 'team'
    });
  }

  // Cancel requested on team state — allow stop
  if (teamState.cancel?.requested) {
    writeStopBreaker(workingDir, 'team-pipeline', 0, sessionId);
    return markInactive({
      shouldBlock: false,
      message: '',
      mode: 'team'
    });
  }

  // Circuit breaker
  const breakerCount = readStopBreaker(workingDir, 'team-pipeline', sessionId, TEAM_PIPELINE_STOP_BLOCKER_TTL_MS) + 1;
  if (breakerCount > TEAM_PIPELINE_STOP_BLOCKER_MAX) {
    writeStopBreaker(workingDir, 'team-pipeline', 0, sessionId);
    return {
      shouldBlock: false,
      message: `[TEAM PIPELINE CIRCUIT BREAKER] Stop enforcement exceeded ${TEAM_PIPELINE_STOP_BLOCKER_MAX} reinforcements. Allowing stop to prevent infinite blocking.`,
      mode: 'team'
    };
  }
  writeStopBreaker(workingDir, 'team-pipeline', breakerCount, sessionId);

  return {
    shouldBlock: true,
    message: `<team-pipeline-continuation>

[TEAM PIPELINE - PHASE: ${phase.toUpperCase()} | REINFORCEMENT ${breakerCount}/${TEAM_PIPELINE_STOP_BLOCKER_MAX}]

The team pipeline is active in phase "${phase}". Continue working on the team workflow.
Do not stop until the pipeline reaches a terminal state (complete/failed/cancelled).
When done, run \`/oh-my-claudecode:cancel\` to cleanly exit.

</team-pipeline-continuation>

---

`,
    mode: 'team',
    metadata: {
      phase,
      tasksCompleted: teamState.execution?.tasks_completed,
      tasksTotal: teamState.execution?.tasks_total,
    }
  };
}

// ---------------------------------------------------------------------------
// Ralplan enforcement (standalone consensus planning)
// ---------------------------------------------------------------------------

const RALPLAN_STOP_BLOCKER_MAX = 30;
const RALPLAN_STOP_BLOCKER_TTL_MS = 45 * 60 * 1000; // 45 min
const RALPLAN_ACTIVE_AGENT_RECENCY_WINDOW_MS = 5_000;

interface RalplanState {
  active: boolean;
  session_id?: string;
  current_phase?: string;
  phase?: string;
  status?: string;
}

interface AutoresearchStopState {
  active: boolean;
  session_id?: string;
  current_phase?: string;
  updated_at?: string;
  last_checked_at?: string;
  started_at?: string;
  completed_at?: string;
  max_runtime_ms?: number;
  deadline_at?: string;
  mission_slug?: string;
  iteration?: number;
}

function getAutoresearchDeadlineMs(state: AutoresearchStopState): number | null {
  if (typeof state.deadline_at === 'string' && state.deadline_at.trim().length > 0) {
    const parsed = new Date(state.deadline_at).getTime();
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  if (typeof state.max_runtime_ms === 'number' && Number.isFinite(state.max_runtime_ms)
    && typeof state.started_at === 'string' && state.started_at.trim().length > 0) {
    const startedAt = new Date(state.started_at).getTime();
    if (Number.isFinite(startedAt)) {
      return startedAt + state.max_runtime_ms;
    }
  }

  return null;
}

// The autoresearch state a Stop acts on. Autoresearch predates session-scoped state files: strict sessioned reads come
// first, then a narrow legacy bridge for matching or unbound state. sourceSessionId is unset when the legacy file was read.
function readAutoresearchStopState(
  workingDir: string,
  sessionId?: string,
): { state: AutoresearchStopState | null; sourceSessionId?: string } {
  const state = readModeState<AutoresearchStopState>('autoresearch', workingDir, sessionId);
  if (state || !sessionId) {
    return { state, sourceSessionId: sessionId };
  }

  const legacyEnvelope = readModeStateWithMeta<Record<string, unknown>>('autoresearch', workingDir);
  const legacyState = legacyEnvelope && canClearStateForSession(legacyEnvelope, sessionId)
    ? (() => {
      const { _meta: _, ...payload } = legacyEnvelope;
      return payload as unknown as AutoresearchStopState;
    })()
    : null;
  if (legacyState && (!legacyState.session_id || legacyState.session_id === sessionId)) {
    return { state: legacyState };
  }
  return { state: null, sourceSessionId: sessionId };
}

// The file the state was loaded from: the session file for a session's own state, else the legacy file.
function autoresearchStatePath(workingDir: string, sourceSessionId?: string): string {
  const paths = resolveSessionStatePaths('autoresearch', sourceSessionId, workingDir);
  return sourceSessionId ? paths.sessionScoped : paths.legacy;
}

// A mission is stale only when it carries timestamps and they are old.
function isStaleAutoresearch(state: AutoresearchStopState): boolean {
  const record = state as unknown as Record<string, unknown>;
  const hasTimestampFields = ['updated_at', 'started_at'].some((key) =>
    typeof record[key] === 'string' && String(record[key]).length > 0,
  );
  return hasTimestampFields && isStaleState(state);
}

// complete and canceled are terminal only with OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1. Unset, they keep
// blocking the stop as on dev, where only completed, cancelled, failed and stopped are terminal.
function isTerminalAutoresearchPhase(currentPhase: unknown): boolean {
  const phase = typeof currentPhase === 'string' ? currentPhase.trim().toLowerCase() : '';
  const inactiveFallthrough = process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH === '1';
  return phase === 'completed'
    || phase === 'cancelled'
    || phase === 'failed'
    || phase === 'stopped'
    || (inactiveFallthrough && (phase === 'complete' || phase === 'canceled'));
}

// Stamps last_checked_at on the file a live mission was loaded from, so isStaleState() keeps it while the loop runs.
// The predicate re-reads the file under its lock. Best-effort: a failed or skipped write never changes the Stop answer.
function touchAutoresearchHeartbeat(path: string, loaded: AutoresearchStopState): void {
  try {
    const owner = getStateSessionOwner(loaded as unknown as Record<string, unknown>);
    writeStateFileLockedIf(
      path,
      (current) => current.active === true
        && current.mission_slug === loaded.mission_slug
        && getStateSessionOwner(current) === owner
        && !isTerminalAutoresearchPhase(current.current_phase),
      (current) => ({ ...current, last_checked_at: new Date().toISOString() }),
    );
  } catch {
    // Best-effort: the Stop answer does not depend on the heartbeat.
  }
}

// Keeps a live mission's heartbeat fresh while a Stop releases for pending owned async work. Another session's state, a
// stale, expired, terminal or cancelled mission is left alone.
function refreshAutoresearchHeartbeat(workingDir: string, sessionId: string | undefined, cancelInProgress: boolean): void {
  try {
    const { state, sourceSessionId } = readAutoresearchStopState(workingDir, sessionId);
    if (!state || !state.active || cancelInProgress) return;
    if (sessionId && state.session_id && state.session_id !== sessionId) return;
    if (isStaleAutoresearch(state) || isTerminalAutoresearchPhase(state.current_phase)) return;
    const deadlineMs = getAutoresearchDeadlineMs(state);
    if (deadlineMs != null && Date.now() >= deadlineMs) return;
    touchAutoresearchHeartbeat(autoresearchStatePath(workingDir, sourceSessionId), state);
  } catch {
    // Best-effort: the release does not depend on the heartbeat.
  }
}

async function checkAutoresearch(
  sessionId?: string,
  directory?: string,
  cancelInProgress?: boolean
): Promise<PersistentModeResult | null> {
  const workingDir = resolveToWorktreeRoot(directory);
  const { state, sourceSessionId: stateSourceSessionId } = readAutoresearchStopState(workingDir, sessionId);

  if (!state || !state.active || isStaleAutoresearch(state)) {
    return null;
  }

  if (sessionId && state.session_id && state.session_id !== sessionId) {
    return null;
  }

  if (cancelInProgress) {
    return markInactive({
      shouldBlock: false,
      message: '',
      mode: 'autoresearch',
    });
  }

  if (isTerminalAutoresearchPhase(state.current_phase)) {
    const terminal: PersistentModeResult = {
      shouldBlock: false,
      message: '',
      mode: 'autoresearch',
    };
    inactiveModeResults.add(terminal);
    return terminal;
  }

  const deadlineMs = getAutoresearchDeadlineMs(state);
  if (deadlineMs != null && Date.now() >= deadlineMs) {
    writeModeState('autoresearch', {
      ...(state as unknown as Record<string, unknown>),
      active: false,
      current_phase: 'stopped',
      completed_at: new Date().toISOString(),
      stop_reason: 'max-runtime ceiling reached',
    }, workingDir, stateSourceSessionId);

    return markInactive({
      shouldBlock: false,
      message: '[AUTORESEARCH COMPLETE] Max-runtime ceiling reached. Stop hook released the stateful autoresearch run.',
      mode: 'autoresearch',
      metadata: {
        iteration: typeof state.iteration === 'number' ? state.iteration : undefined,
      },
    });
  }

  const remaining = deadlineMs == null
    ? 'unknown'
    : `${Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000))}s`;
  const missionSlug = typeof state.mission_slug === 'string' && state.mission_slug
    ? state.mission_slug
    : 'unknown-mission';

  touchAutoresearchHeartbeat(autoresearchStatePath(workingDir, stateSourceSessionId), state);
  return {
    shouldBlock: true,
    message: `<autoresearch-continuation>

[AUTORESEARCH - STATEFUL MISSION ACTIVE]
Mission: ${missionSlug}
The autoresearch loop is still active and should continue iterating.
Do not stop just because the latest evaluation did not pass.
Strict stop boundary: explicit max-runtime ceiling.
Remaining runtime: ${remaining}

</autoresearch-continuation>

---
`,
    mode: 'autoresearch',
    metadata: {
      iteration: typeof state.iteration === 'number' ? state.iteration : undefined,
      phase: state.current_phase,
    },
  };
}

function getNormalizedRalplanPhase(state: Record<string, unknown> | null | undefined): string | null {
  if (!state || typeof state !== 'object') {
    return null;
  }

  const rawPhase = state.current_phase ?? state.phase ?? state.status;
  if (typeof rawPhase !== 'string') {
    return null;
  }

  const phase = rawPhase.trim().toLowerCase();
  if (!phase) {
    return null;
  }

  if (phase === 'handoff' || phase.startsWith('handoff:') || phase.startsWith('handoff-')) {
    return 'handoff';
  }

  return phase;
}

/**
 * Check Ralplan state for standalone ralplan mode enforcement.
 * Ralplan state is written by the MCP state_write tool.
 * `active`, `session_id`, and the normalized phase/status fields are used for blocking decisions.
 */
async function checkRalplan(
  sessionId?: string,
  directory?: string,
  cancelInProgress?: boolean
): Promise<PersistentModeResult | null> {
  const workingDir = resolveToWorktreeRoot(directory);
  const state = readModeState<RalplanState>('ralplan', workingDir, sessionId);
  const stateRecord = state as any;
  const hasTimestampFields = Boolean(
    stateRecord &&
    ['last_checked_at', 'updated_at', 'started_at'].some((key) =>
      typeof stateRecord[key] === 'string' && String(stateRecord[key]).length > 0,
    ),
  );

  // Session-scoped ralplan state can legitimately omit timestamps in CI.
  // Only apply stale-state suppression when a freshness timestamp exists.
  if (!state || !state.active || (hasTimestampFields && isStaleState(state))) {
    return null;
  }

  // Session isolation
  if (sessionId && state.session_id && state.session_id !== sessionId) {
    return null;
  }

  if (isAwaitingConfirmation(state)) {
    return null;
  }

  // Terminal phase detection — allow stop when ralplan has completed
  const currentPhase = getNormalizedRalplanPhase(state as unknown as Record<string, unknown>);
  if (currentPhase && RALPLAN_TERMINAL_PHASES.has(currentPhase)) {
    writeStopBreaker(workingDir, 'ralplan', 0, sessionId);
    const terminal: PersistentModeResult = { shouldBlock: false, message: '', mode: 'ralplan' };
    inactiveModeResults.add(terminal);
    return terminal;
  }


  // Cancel-in-progress bypass
  if (cancelInProgress) {
    return {
      shouldBlock: false,
      message: '',
      mode: 'ralplan'
    };
  }

  // Orchestrators are allowed to go idle while delegated work is still active,
  // but the raw running-agent count can lag behind the real lifecycle because
  // SubagentStop/post-tool-use bookkeeping lands after the stop event. Only
  // trust the bypass when the tracker itself was updated recently enough to
  // look live; otherwise fail closed and keep consensus enforcement active.
  const activeAgents = getActiveAgentSnapshot(workingDir);
  const activeAgentStateUpdatedAt = activeAgents.lastUpdatedAt ? new Date(activeAgents.lastUpdatedAt).getTime() : NaN;
  const hasFreshActiveAgentState =
    Number.isFinite(activeAgentStateUpdatedAt)
    && Date.now() - activeAgentStateUpdatedAt <= RALPLAN_ACTIVE_AGENT_RECENCY_WINDOW_MS;

  if (activeAgents.count > 0 && hasFreshActiveAgentState) {
    writeStopBreaker(workingDir, 'ralplan', 0, sessionId);
    return {
      shouldBlock: false,
      message: '',
      mode: 'ralplan',
    };
  }

  // Circuit breaker
  const breakerCount = readStopBreaker(workingDir, 'ralplan', sessionId, RALPLAN_STOP_BLOCKER_TTL_MS) + 1;
  if (breakerCount > RALPLAN_STOP_BLOCKER_MAX) {
    writeStopBreaker(workingDir, 'ralplan', 0, sessionId);

    // Deactivate the stale ralplan state so a later Stop event cannot start a
    // brand-new reinforcement cycle (30/30 -> 1/30) after the workflow has
    // already exhausted its breaker budget.
    (state as unknown as Record<string, unknown>).active = false;
    (state as unknown as Record<string, unknown>).deactivated_reason = 'stop_breaker_exhausted';
    (state as unknown as Record<string, unknown>).completed_at = new Date().toISOString();
    writeModeState('ralplan', state as unknown as Record<string, unknown>, workingDir, sessionId);

    return {
      shouldBlock: false,
      message: `[RALPLAN CIRCUIT BREAKER] Stop enforcement exceeded ${RALPLAN_STOP_BLOCKER_MAX} reinforcements. Allowing stop and deactivating stale ralplan state to prevent infinite restart loops.`,
      mode: 'ralplan'
    };
  }
  writeStopBreaker(workingDir, 'ralplan', breakerCount, sessionId);

  return {
    shouldBlock: true,
    message: `<ralplan-continuation>

[RALPLAN - CONSENSUS PLANNING | REINFORCEMENT ${breakerCount}/${RALPLAN_STOP_BLOCKER_MAX}]

The ralplan consensus workflow is active. Continue the Planner/Architect/Critic planning loop only.
Ralplan is read-only/planning mode: do not implement, invoke execution skills, edit source, commit, push, or open PRs from this continuation.
When consensus is reached, stop at a pending-approval handoff and require explicit user approval before execution.
When done, run \`/oh-my-claudecode:cancel\` to cleanly exit.

</ralplan-continuation>

---

`,
    mode: 'ralplan',
  };
}



/**
 * Main persistent mode checker.
 * Resolves which mode (if any) should block, then applies the thinking-only
 * streak guard so an active mode cannot loop forever re-injecting continuation
 * prompts while the agent only emits thinking blocks and never tool_use (#3280).
 */
export async function checkPersistentModes(
  sessionId?: string,
  directory?: string,
  stopContext?: StopContext  // NEW: from todo-continuation types
): Promise<PersistentModeResult> {
  const result = await resolvePersistentModeBlock(sessionId, directory, stopContext);
  const guarded = applyThinkingOnlyStreakGuard(
    result,
    resolveToWorktreeRoot(directory),
    sessionId,
    stopContext,
  );
  // Jev loop-continuation shadow point: the guarded decision is the twin;
  // the returned decision is byte-identical with and without a Jev key.
  return applyLoopContinuationShadow({ result: guarded, sessionId });
}

/**
 * Resolve which persistent mode (if any) should block this stop event.
 * Checks all persistent modes in priority order and returns appropriate action.
 */
async function resolvePersistentModeBlock(
  sessionId?: string,
  directory?: string,
  stopContext?: StopContext  // NEW: from todo-continuation types
): Promise<PersistentModeResult> {
  const workingDir = resolveToWorktreeRoot(directory);

  // Hard bypass invariants: never enforce stop continuation under any of these
  // environment-level kill switches. bridge.ts also guards DISABLE_OMC and
  // OMC_SKIP_HOOKS at hook-entry, but we re-check here so direct callers and
  // nested helpers (team workers, tests) observe the same contract.
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    process.env.OMC_TEAM_WORKER
  ) {
    return { shouldBlock: false, message: '', mode: 'none' };
  }
  const skipHooks = (process.env.OMC_SKIP_HOOKS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (skipHooks.includes('persistent-mode') || skipHooks.includes('stop-continuation')) {
    return { shouldBlock: false, message: '', mode: 'none' };
  }

  // Best-effort: keep the workflow-slot ledger aligned with terminal mode
  // state before using it for stop-gating authority. This both prunes old
  // tombstones and tombstones live slots whose autopilot/Ralph/ralplan mode
  // state already reached a terminal/inactive state through a path other than
  // the Skill PostToolUse completion hook.
  await reconcileTerminalWorkflowSlots(workingDir, sessionId);

  // CRITICAL: Never block context-limit/critical-context stops.
  // Blocking these causes a deadlock where Claude Code cannot compact or exit.
  // See: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/213
  if (isCriticalContextStop(stopContext)) {
    return {
      shouldBlock: false,
      message: '',
      mode: 'none'
    };
  }

  // Explicit /cancel paths must always bypass continuation re-enforcement.
  // This prevents cancel races where stop-hook persistence can re-arm Ralph
  // (max-iteration extension or reinforcement) during shutdown.
  if (isExplicitCancelCommand(stopContext)) {
    return {
      shouldBlock: false,
      message: '',
      mode: 'none'
    };
  }

  // Session-scoped cancel signals are authenticated against the current
  // autopilot generation while its mutation lock is held.
  const cancelCheck = isSessionCancelInProgress(workingDir, sessionId);
  const cancelInProgress = cancelCheck.nonAutopilotCancellation;
  if (cancelCheck.autopilotCancellation) {
    return {
      shouldBlock: false,
      message: '',
      mode: 'none'
    };
  }

  // Check for user abort - skip all continuation enforcement
  if (isUserAbort(stopContext)) {
    return {
      shouldBlock: false,
      message: '',
      mode: 'none'
    };
  }

  // CRITICAL: Never block rate-limit stops.
  // When the API returns 429 / quota-exhausted, Claude Code stops the session.
  // Blocking these stops creates an infinite retry loop: the hook injects a
  // continuation prompt → Claude hits the rate limit again → stops again → loops.
  // Fix for: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/777
  if (isRateLimitStop(stopContext)) {
    return {
      shouldBlock: false,
      message: '[RALPH PAUSED - RATE LIMITED] API rate limit detected. Ralph loop paused until the rate limit resets. Resume manually once the limit clears.',
      mode: 'none'
    };
  }

  // CRITICAL: Never block authentication/authorization failures.
  // Expired OAuth/unauthorized responses can otherwise trigger an infinite
  // continuation loop (especially with staged Team mode prompts).
  // Fix for: issue #1308
  if (isAuthenticationError(stopContext)) {
    return {
      shouldBlock: false,
      message: '[PERSISTENT MODE PAUSED - AUTHENTICATION ERROR] Authentication failure detected (for example 401/403 or expired OAuth token). Re-authenticate, then resume manually.',
      mode: 'none'
    };
  }

  // CRITICAL: Never block scheduled wake-up resumptions.
  // Native ScheduleWakeup-triggered `/loop` turns are resumptions, not signals
  // to continue or clean up a prior persistent mode. Re-enforcing here can
  // inject `/cancel` guidance from stale state and cause the scheduled turn to
  // cancel itself before the real work runs.
  if (isScheduledWakeupStop(stopContext)) {
    return {
      shouldBlock: false,
      message: '',
      mode: 'none'
    };
  }

  // Oversized tool outputs can cause Claude Code to end the current turn after
  // redirecting the payload to a `tool-results/*.txt` file pointer. That stop is
  // not a real idle/stall signal: injecting a visible Ralph/todo
  // continuation banner immediately after the redirect spams the transcript
  // while the agent is still mid-task. Suppress only a small consecutive window
  // of such redirects; if redirects keep repeating, fall through to the normal
  // persistence checks so genuine stalls still get re-enforced.
  if (isOversizeToolResultRedirectStop(stopContext)) {
    const redirectStopCount = readStopBreaker(
      workingDir,
      'oversize-tool-result-redirect',
      sessionId,
      OVERSIZE_TOOL_RESULT_REDIRECT_STOP_TTL_MS,
    ) + 1;
    writeStopBreaker(workingDir, 'oversize-tool-result-redirect', redirectStopCount, sessionId);

    if (redirectStopCount <= OVERSIZE_TOOL_RESULT_REDIRECT_STOP_MAX) {
      return {
        shouldBlock: false,
        message: '',
        mode: 'none'
      };
    }
  } else {
    writeStopBreaker(workingDir, 'oversize-tool-result-redirect', 0, sessionId);
  }

  // If this session owns pending async work, quiescence is intentional: Claude
  // Code will notify on background completion or resume via ScheduleWakeup.
  // Do not convert that waiting window into a Ralph/persistent-mode stall loop.
  if (hasPendingOwnedAsyncWork(workingDir, sessionId)) {
    refreshAutoresearchHeartbeat(workingDir, sessionId, cancelInProgress);
    return {
      shouldBlock: false,
      message: '',
      mode: 'none'
    };
  }


  // Consult the workflow ledger ONCE before direct mode-priority shortcuts.
  // `resolveAuthoritativeWorkflowSkill()` returns the root of the live chain
  // (autopilot in `autopilot → ralph`), so stop enforcement bubbles up to the
  // live parent rather than the child currently executing beneath it.
  // Tombstoned slots are tracked separately so stale mode files from crashed
  // sessions don't re-arm priority checks until TTL prune or fresh activation.
  const tombstonedWorkflowModes = new Set<string>();
  let workflowAuthority: string | null = null;
  // A live Ralph slot is a child of the autopilot unless the ledger names another parent (see runRalphPriority).
  let ralphUnderAutopilot = false;
  let ralphSlotStartedAt: unknown = undefined;
  try {
    const { readSkillActiveStateNormalized, resolveAuthoritativeWorkflowSkill } =
      await import('../skill-state/index.js');
    const ledger = readSkillActiveStateNormalized(workingDir, sessionId);
    const authority = resolveAuthoritativeWorkflowSkill(ledger);
    workflowAuthority = authority?.skill_name ?? null;
    for (const [name, slot] of Object.entries(ledger.active_skills)) {
      if (slot.completed_at) tombstonedWorkflowModes.add(name);
      if (name === 'ralph' && !slot.completed_at) {
        // No recorded parent (null or absent) means the autopilot: it is the workflow that leads a session's Ralph loop.
        const parent = typeof slot.parent_skill === 'string'
          ? slot.parent_skill.toLowerCase().replace(/^oh-my-claudecode:/, '')
          : 'autopilot';
        ralphUnderAutopilot = parent === 'autopilot';
        ralphSlotStartedAt = slot.started_at;
      }
    }
  } catch {
    // Ledger unavailable — fall back to legacy mode-file detection.
  }

  // Authority-first ordering for nested workflow runs.
  //
  // `resolveAuthoritativeWorkflowSkill()` returns the root of the live chain.
  // In `autopilot → ralph`, autopilot is the authoritative parent while ralph
  // runs beneath it — stop enforcement must resolve to the live parent so its
  // iteration accounting keeps advancing. The legacy ordering (ralph > autopilot)
  // still applies whenever the ledger is silent or authority already is ralph.
  const autopilotPriorityFirst = workflowAuthority === 'autopilot';

  const runAutopilotPriority = async (): Promise<PersistentModeResult | null> => {
    if (
      tombstonedWorkflowModes.has('autopilot') ||
      !(cancelCheck.enforceableAutopilot || isAutopilotActive(workingDir, sessionId))
    ) {
      return null;
    }
    const autopilotResult = await checkAutopilot(sessionId, workingDir);
    if (!autopilotResult) return null;
    const isNamedDiagnostic =
      autopilotResult.message === 'workflow_descriptor_integrity_failed' ||
      autopilotResult.message.startsWith('[AUTOPILOT NAMED WORKFLOW UNSUPPORTED]');
    if (!autopilotResult.shouldBlock && !isNamedDiagnostic) return null;
    return {
      shouldBlock: autopilotResult.shouldBlock,
      message: autopilotResult.message,
      mode: 'autopilot',
      metadata: {
        iteration: autopilotResult.metadata?.iteration,
        maxIterations: autopilotResult.metadata?.maxIterations,
        phase: autopilotResult.phase,
        tasksCompleted: autopilotResult.metadata?.tasksCompleted,
        tasksTotal: autopilotResult.metadata?.tasksTotal,
        toolError: autopilotResult.metadata?.toolError,
      },
    };
  };

  const runRalphPriority = async (): Promise<PersistentModeResult | null> => {
    // Skip when the authoritative registry says Ralph is inactive. This keeps
    // Stop enforcement aligned with state_list_active and ignores stale
    // restored/cache artifacts (including tombstoned workflow slots) after
    // cancel/state_clear has made the registry empty.
    if (tombstonedWorkflowModes.has('ralph') || !isModeActive('ralph', workingDir, sessionId)) return null;
    // A paused autopilot releases a Ralph loop under it that started before the pause, so the loop does not resume the paused run.
    if (ralphUnderAutopilot && isRalphReleasedWithPausedAutopilot(workingDir, sessionId, ralphSlotStartedAt)) return null;
    return checkRalphLoop(sessionId, workingDir, cancelInProgress, stopContext?.transcript_path ?? stopContext?.transcriptPath);
  };

  if (cancelInProgress) {
    // Requested-at-only signals may cancel Ralph, never autopilot.
    // Recheck autopilot after signal consumption so an active replacement wins.
    const autopilotResult = await runAutopilotPriority();
    // Terminal named diagnostics are not enforceable autopilot targets and
    // must not alter the established generic-cancellation result contract.
    if (autopilotResult?.shouldBlock) return autopilotResult;
    return {
      shouldBlock: false,
      message: '',
      mode: 'none',
    };
  }

  if (autopilotPriorityFirst) {
    const autopilotResult = await runAutopilotPriority();
    if (autopilotResult) return autopilotResult;
    const ralphResult = await runRalphPriority();
    if (ralphResult) return ralphResult;
  } else {
    const ralphResult = await runRalphPriority();
    if (ralphResult) return ralphResult;
    const autopilotResult = await runAutopilotPriority();
    if (autopilotResult) return autopilotResult;
  }

  // OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1: an inactive or terminal mode below is only a fallback,
  // and the lower-priority modes still get to block. Unset, such a result ends the check as on dev.
  const inactiveFallthrough = process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH === '1';
  let inactiveFallback: PersistentModeResult | null = null;

  // Priority 1.6: Autoresearch (stateful single-mission runtime)
  const autoresearchResult = await checkAutoresearch(sessionId, workingDir, cancelInProgress);
  if (autoresearchResult) {
    if (!inactiveFallthrough || !inactiveModeResults.has(autoresearchResult)) return autoresearchResult;
    inactiveFallback ??= autoresearchResult;
  }

  // Priority 1.7: Ralplan (standalone consensus planning)
  // Ralplan consensus loops (Planner/Architect/Critic) need hard-blocking.
  // When ralplan runs under ralph, checkRalphLoop() handles it (Priority 1).
  // Return ANY non-null result (including circuit breaker shouldBlock=false with message).
  // With OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1 an inactive or terminal one is kept as the fallback.
  // Suppressed when the ralplan slot is tombstoned so noisy re-handoff stops
  // on completion until the tombstone TTL expires or a fresh slot reopens.
  if (!tombstonedWorkflowModes.has('ralplan')) {
    const ralplanResult = await checkRalplan(sessionId, workingDir, cancelInProgress);
    if (ralplanResult) {
      if (!inactiveFallthrough || !inactiveModeResults.has(ralplanResult)) return ralplanResult;
      inactiveFallback ??= ralplanResult;
    }
  }

  // Priority 1.8: Team Pipeline (standalone team mode)
  // When team runs without ralph, this provides stop-hook blocking.
  // When team runs with ralph, checkRalphLoop() handles it (Priority 1).
  // Return ANY non-null result (including circuit breaker shouldBlock=false with message).
  // With OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1 an inactive or terminal one is kept as the fallback.
  if (!tombstonedWorkflowModes.has('team')) {
    const teamResult = await checkTeamPipeline(sessionId, workingDir, cancelInProgress);
    if (teamResult) {
      if (!inactiveFallthrough || !inactiveModeResults.has(teamResult)) return teamResult;
      inactiveFallback ??= teamResult;
    }
  }

  // Priority 2: Skill Active State (issue #1033)
  // Skills like code-review, plan, tdd, etc. write skill-active-state.json
  // when invoked via the Skill tool. This prevents premature stops mid-skill.
  try {
    const { checkSkillActiveState } = await import('../skill-state/index.js');
    const skillResult = checkSkillActiveState(workingDir, sessionId);
    if (skillResult.shouldBlock) {
      return {
        shouldBlock: true,
        message: skillResult.message,
        mode: 'skill-active',
        metadata: {
          phase: `skill:${skillResult.skillName || 'unknown'}`,
        }
      };
    }
  } catch {
    // If skill-state module is unavailable, skip gracefully
  }

  // Priority 3: Research gate (OMC_RESEARCH_GATE=1), last after every mode. Mirrors the research gate block of
  // scripts/persistent-mode.mjs; a re-entry of a continuation (stop_hook_active) is not blocked again.
  if (process.env.OMC_RESEARCH_GATE === '1' && stopContext?.stop_hook_active !== true) {
    const gate = await checkResearchGate(workingDir, sessionId, process.env);
    if (gate?.decision === 'block') {
      return { shouldBlock: true, message: gate.reason, mode: 'research-gate' };
    }
  }

  // No blocking needed. An inactive or terminal mode result is reported here when nothing else blocked.
  return inactiveFallback ?? {
    shouldBlock: false,
    message: '',
    mode: 'none'
  };
}

/**
 * Create hook output for Claude Code.
 * Returns `continue: false` when `shouldBlock` is true to hard-block the stop event.
 * Returns `continue: true` for terminal states, escape hatches, and errors.
 */
export function createHookOutput(result: PersistentModeResult): {
  continue: boolean;
  message?: string;
} {
  return {
    continue: !result.shouldBlock,
    message: result.message || undefined
  };
}

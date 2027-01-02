/**
 * Subagent Tracker Hook Module
 *
 * Tracks SubagentStart and SubagentStop events for comprehensive agent monitoring.
 * Features:
 * - Track all spawned agents with parent mode context
 * - Detect stuck/stale agents (>5 min without progress)
 * - HUD integration for agent status display
 * - Automatic cleanup of orphaned agent state
 *
 * Storage: session-scoped under .omc/state/sessions/{sessionId}/subagent-tracking-state.json
 * Locking:  withFileLockSync from file-lock.ts (O_CREAT|O_EXCL advisory lock)
 */

import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
  mkdirSync,
  unlinkSync,
  readdirSync,
} from "fs";
import { dirname, join } from "path";
import { getOmcRoot, resolveSessionStateAnchor, resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import { resolveSessionId } from '../../lib/session-id.js';
import { withFileLockSync, lockPathFor } from '../../lib/file-lock.js';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { releaseOwnerClaims } from '../../../scripts/lib/file-edit-claims.mjs';
import { recordAgentStart, recordAgentStop, recordIntervention, type AgentStopReplayMetadata } from './session-replay.js';
import { recordMissionAgentStart, recordMissionAgentStop } from '../../hud/mission-board.js';
import { isModelOverlayEnabled, subagentOverlay } from '../../../scripts/lib/model-overlay.mjs';
import {
  collectWorktreeDirtyEvidence,
  EVIDENCE_DEADLINE_MS,
  isAbnormalTermination,
  type WorktreeDirtyEvidence,
} from './worktree-evidence.js';
import { subagentListBlock } from './task-list-stop.js';
import { resolveSubagentReport } from './report-source.js';
import { evaluateStopGate, reviewVerdictOf, verdictRoleOf } from './stop-gate.js';
import { confirmedOwnedJobs, type HostBackgroundTask, type OwnedTask } from './owned-jobs.js';
import { currentTreeBinding, TREE_BINDING_BUDGET_MS, type TreeBinding } from '../../lib/tree-binding.js';
import { appendReviewRecord } from '../../ultragoal/review-records.js';
import { NEED_START_HINT, parseNeed, recordSubagentNeed } from '../../../scripts/lib/subagent-need.mjs';
import { loadSecretLiterals } from '../../../scripts/lib/secret-literals.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { parseDisabledGroups } from '../../../scripts/lib/tool-groups.mjs';
import { TOOL_CATEGORIES } from '../../constants/index.js';

// scripts/subagent-tracker.mjs loads the report source through this module: the inventory graph reads only the tracked dist files,
// and dist/hooks/subagent-tracker/index.js is one of them, while report-source.js is not.
export { resolveSubagentReport };

// ============================================================================
// Types
// ============================================================================

export interface SubagentInfo {
  agent_id: string;
  agent_type: string;
  started_at: string;
  parent_mode: string; // 'autopilot' | 'ultrawork' | 'team' | 'ralph' | 'none'
  task_description?: string;
  /** Explicit user-chosen name (Agent tool `name`) — authoritative address. */
  name?: string;
  /** User-supplied description (Agent tool `description`) — display/address fallback (#3665). */
  description?: string;
  file_ownership?: string[];
  status: "running" | "completed" | "failed";
  completed_at?: string;
  duration_ms?: number;
  output_summary?: string;
  tool_usage?: ToolUsageEntry[];
  token_usage?: TokenUsage;
  /** Set on stop when the transcript total is above OMC_SUBAGENT_TOKEN_LIMIT. */
  token_limit_exceeded?: boolean;
  model?: string;
  synthetic?: boolean;
  telemetry_status?: "unmatched_stop";
  telemetry_note?: string;
  /** Bounded dirty-worktree evidence recorded on abnormal termination (#3663). */
  worktree_evidence?: WorktreeDirtyEvidence;
  /** Completion-gate reminders already sent for this agent (OMC_SUBAGENT_STOP_GATE=1). */
  stop_gate_attempts?: number;
  /** Tree binding at the start of a reviewer agent (code-reviewer, architect, critic); the stop compares it. */
  startBinding?: TreeBinding;
}

export interface ToolUsageEntry {
  tool_name: string;
  timestamp: string;
  duration_ms?: number;
  success?: boolean;
}

export interface ToolTimingStats {
  count: number;
  avg_ms: number;
  max_ms: number;
  total_ms: number;
  failures: number;
}

export interface AgentPerformance {
  agent_id: string;
  tool_timings: Record<string, ToolTimingStats>;
  token_usage: TokenUsage;
  bottleneck?: string;
  parallel_efficiency?: number;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  /** Written by the transcript total; absent on records from older state. */
  cache_creation_tokens?: number;
  cost_usd: number;
  /** The total is a lower bound: a budget, size cap or missing usage cut the transcript read short. */
  partial?: boolean;
  partial_reason?: "deadline" | "size-cap" | "no-usage-records";
}

export interface SubagentTrackingState {
  agents: SubagentInfo[];
  total_spawned: number;
  total_completed: number;
  total_failed: number;
  last_updated: string;
}

export interface SubagentStartInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode: string;
  hook_event_name: "SubagentStart";
  agent_id: string;
  agent_type: string;
  /** Explicit user-chosen name (Agent tool `name`) — authoritative address. */
  name?: string;
  /** User-supplied description (Agent tool `description`) — display/address fallback (#3665). */
  description?: string;
  prompt?: string;
  model?: string;
}

export interface SubagentStopInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode: string;
  hook_event_name: "SubagentStop";
  agent_id?: string;
  agent_type?: string;
  output?: string;
  /** @deprecated The SDK does not provide a success field. Use inferred status instead. */
  success?: boolean;
  /** True when this Stop follows a block of a Stop hook of the same agent. */
  stop_hook_active?: boolean;
  last_assistant_message?: string;
  /** Transcript of the stopped subagent; its assistant rows carry the token usage. */
  agent_transcript_path?: string;
  /** Background jobs the host lists as running (OMC_BG_JOBS_GATE=1 reads them). */
  background_tasks?: HostBackgroundTask[];
}

export interface SubagentStopOptions {
  /** Clock in ms (test seam). Defaults to Date.now. */
  now?: () => number;
  /** Jobs the stopping agent started, as the PreToolUse hook recorded them (OMC_BG_JOBS_GATE=1); the host confirms them. */
  ownedTasks?: readonly OwnedTask[];
  /** The agent declared a structured result (OMC_AGENT_YIELD=1) that agent_yield has not submitted; read by the completion gate. */
  yieldPending?: boolean;
}

export interface HookOutput {
  continue: boolean;
  /** 'block' sends `reason` back to the agent, which then keeps working (SubagentStop). */
  decision?: "block";
  reason?: string;
  hookSpecificOutput?: {
    hookEventName: string;
    additionalContext?: string;
    agent_count?: number;
    stale_agents?: string[];
  };
  suppressOutput?: boolean;
  systemMessage?: string;
}

export interface AgentIntervention {
  type: "timeout" | "deadlock" | "excessive_cost" | "file_conflict";
  agent_id: string;
  agent_type: string;
  reason: string;
  suggested_action: "kill" | "restart" | "warn" | "skip";
  auto_execute: boolean;
}

export const COST_LIMIT_USD = 1.0;
export const DEADLOCK_CHECK_THRESHOLD = 3;

// ============================================================================
// Constants
// ============================================================================

const STATE_NAME = "subagent-tracking";
const STALE_THRESHOLD_MS = 5 * 60 * 1000;
// The same limit as RUNNING_SUBAGENT_STALE_MS in scripts/persistent-mode.mjs: the Stop hook waits for a running agent this long.
const UNMATCHED_STOP_REAP_MS = 30 * 60 * 1000;
const MAX_COMPLETED_AGENTS = 100;
const WRITE_DEBOUNCE_MS = 100;
const MAX_FLUSH_RETRIES = 3;
const FLUSH_RETRY_BASE_MS = 50;
const UNTRACKED_NATIVE_FORK_AGENT_TYPE = "untracked-native-fork";
const UNMATCHED_STOP_TELEMETRY_NOTE =
  "SubagentStop arrived without a matching SubagentStart; native Agent/Task start telemetry was not observed.";

// Budget of the stages that run before the state lock (dirty-worktree evidence, transcript usage),
// counted from the start of processSubagentStop. The hook is declared at 5 s in hooks/hooks.json;
// run.cjs stops it 500 ms early on POSIX and 1500 ms early on Windows, and the lock (LOCK_OPTS) and the
// durable write come after this budget.
const SUBAGENT_STOP_PRE_LOCK_BUDGET_MS = process.platform === "win32" ? 2500 : 3500;
const TRANSCRIPT_USAGE_BUDGET_MS = 800;
const TRANSCRIPT_USAGE_MAX_BYTES = 20 * 1024 * 1024;
const TRANSCRIPT_READ_CHUNK_BYTES = 64 * 1024;

// Lock options — short timeout for hot-path writes; stale detection generous
// so healthy writers aren't mistakenly treated as abandoned.
const LOCK_OPTS = {
  timeoutMs: 500,
  retryDelayMs: 50,
  staleLockMs: 30_000,
};

// Per write-path debounce state for batching writes (avoids race conditions).
// Key: resolved write path (session-scoped when sessionId present, legacy otherwise).
// Each session gets its own slot so concurrent sessions don't overwrite each other.
const pendingWrites = new Map<
  string,
  { state: SubagentTrackingState; sessionId: string | undefined; directory: string; timeout: ReturnType<typeof setTimeout> }
>();

// Guard against duplicate concurrent flushes per write path
const flushInProgress = new Set<string>();

/**
 * Synchronous sleep using Atomics.wait
 * Avoids CPU-spinning busy-wait loops
 */
function syncSleep(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  try {
    Atomics.wait(view, 0, 0, ms);
  } catch {
    // Main thread: Atomics.wait throws on Node <22
    const waitUntil = Date.now() + ms;
    while (Date.now() < waitUntil) { /* spin */ }
  }
}

// ============================================================================
// Path helpers
// ============================================================================

/**
 * Resolve the effective write path for subagent-tracking given a cwd and
 * optional session ID. This is the canonical path used for all I/O.
 */
function resolveWritePath(directory: string, sessionId?: string): string {
  const paths = resolveSessionStatePaths(STATE_NAME, sessionId, directory);
  return paths.effectiveWrite as string;
}

/**
 * Resolve the effective read path for subagent-tracking given a cwd and
 * optional session ID (probes session-scoped first, then legacy fallback).
 */
function resolveReadPath(directory: string, sessionId?: string): string {
  const paths = resolveSessionStatePaths(STATE_NAME, sessionId, directory);
  return paths.effectiveRead as string;
}

/**
 * Ensure the directory for a file path exists.
 */
function ensureParentDir(filePath: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

// ============================================================================
// Merge Logic
// ============================================================================

/**
 * Merge two tracker states with deterministic semantics.
 * Used by debounced flush to combine disk state with in-memory pending state.
 *
 * Merge rules:
 * - Counters (total_spawned, total_completed, total_failed): Math.max
 * - Agents: union by agent_id; if same ID exists in both, newer timestamp wins
 * - last_updated: Math.max of both timestamps
 */
export function mergeTrackerStates(
  diskState: SubagentTrackingState,
  pendingState: SubagentTrackingState,
): SubagentTrackingState {
  // Build agent map: start with disk agents, overlay with pending
  const agentMap = new Map<string, SubagentInfo>();

  for (const agent of diskState.agents) {
    agentMap.set(agent.agent_id, agent);
  }

  for (const agent of pendingState.agents) {
    const existing = agentMap.get(agent.agent_id);
    if (!existing) {
      // New agent from pending state
      agentMap.set(agent.agent_id, agent);
    } else {
      // Same agent_id in both - pick the one with the newer relevant timestamp
      const existingTime = existing.completed_at
        ? new Date(existing.completed_at).getTime()
        : new Date(existing.started_at).getTime();
      const pendingTime = agent.completed_at
        ? new Date(agent.completed_at).getTime()
        : new Date(agent.started_at).getTime();

      // On an equal timestamp a finished entry is kept over a running one, so a stale running write cannot undo a stop.
      const runningOverFinished = existing.status !== "running" && agent.status === "running";
      if (pendingTime > existingTime || (pendingTime === existingTime && !runningOverFinished)) {
        agentMap.set(agent.agent_id, agent);
      }
    }
  }

  // Counters: take max to avoid double-counting
  const total_spawned = Math.max(diskState.total_spawned, pendingState.total_spawned);
  const total_completed = Math.max(diskState.total_completed, pendingState.total_completed);
  const total_failed = Math.max(diskState.total_failed, pendingState.total_failed);

  // Timestamp: take the latest
  const diskTime = new Date(diskState.last_updated).getTime();
  const pendingTime = new Date(pendingState.last_updated).getTime();
  const last_updated = diskTime > pendingTime ? diskState.last_updated : pendingState.last_updated;

  return {
    agents: Array.from(agentMap.values()),
    total_spawned,
    total_completed,
    total_failed,
    last_updated,
  };
}

// ============================================================================
// State Management
// ============================================================================

/**
 * Get the state file path for a given directory and optional session ID.
 * Creates the parent directory if it does not exist.
 *
 * @deprecated Use resolveWritePath / resolveReadPath for new code.
 */
export function getStateFilePath(directory: string, sessionId?: string): string {
  const p = resolveWritePath(directory, sessionId);
  ensureParentDir(p);
  return p;
}

/**
 * Read tracking state directly from disk, bypassing the pending writes cache.
 * Used during flush to get the latest on-disk state for merging.
 *
 * When sessionId is provided, reads the session-scoped file (or legacy fallback).
 * When sessionId is absent, reads the legacy file. If the legacy file doesn't exist
 * but session-scoped files do exist under this directory, merges them all — this
 * preserves backward-compat for callers that read without a session ID after state
 * was written exclusively to session-scoped paths.
 */
export function readDiskState(directory: string, sessionId?: string): SubagentTrackingState {
  const empty = (): SubagentTrackingState => ({
    agents: [],
    total_spawned: 0,
    total_completed: 0,
    total_failed: 0,
    last_updated: new Date().toISOString(),
  });

  const readFile = (p: string): SubagentTrackingState | null => {
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, "utf-8")) as SubagentTrackingState;
    } catch (error) {
      console.error("[SubagentTracker] Error reading disk state:", error);
      return null;
    }
  };

  if (sessionId) {
    // Session-scoped read: read sessionScoped path EXCLUSIVELY (no legacy fallback).
    // Legacy fallback would leak agents/counters from the pre-session file into a
    // fresh session on its first read — see executeFlush which calls this before
    // merging a delta into disk state.
    const paths = resolveSessionStatePaths(STATE_NAME, sessionId, directory);
    return readFile(paths.sessionScoped) ?? empty();
  }

  // Legacy read: try the legacy path first
  const legacyState = readFile(resolveReadPath(directory, undefined));
  if (legacyState) return legacyState;

  // Legacy file absent — scan session-scoped files and merge them all.
  // This handles the backward-compat case where a hook wrote to session-scoped paths
  // but the caller reads without a session ID (e.g. after flushPendingWrites).
  const sessionsDir = join(getOmcRoot(resolveSessionStateAnchor(directory)), 'state', 'sessions');
  if (!existsSync(sessionsDir)) return empty();

  let merged = empty();
  try {
    const entries = readdirSync(sessionsDir, { withFileTypes: true });
    const normalizedName = `${STATE_NAME}-state.json`;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const sessionState = readFile(join(sessionsDir, entry.name, normalizedName));
      if (sessionState) {
        merged = mergeTrackerStates(merged, sessionState);
      }
    }
  } catch {
    // readdirSync failed — return empty
  }

  return merged;
}

/**
 * Read tracking state from file.
 * If there's a pending write for this directory/session, returns it instead of reading disk.
 *
 * When sessionId is provided, looks for a pending write keyed by the exact session-scoped
 * write path (precise, no cross-session contamination).
 *
 * When sessionId is absent, returns the pending write for the legacy path if present,
 * then falls back to checking if any pending write belongs to this directory (any session)
 * — this preserves backward-compat for callers that wrote with a session ID (e.g. via a
 * hook) and then read back without one immediately afterward.
 */
export function readTrackingState(directory: string, sessionId?: string): SubagentTrackingState {
  // Pending writes are keyed by write path (session-scoped when sid present)
  const writePath = resolveWritePath(directory, sessionId);
  const pending = pendingWrites.get(writePath);
  if (pending) {
    return pending.state;
  }

  // When no sessionId is given, check if there is a pending write associated with this
  // exact directory (any session). Each entry stores its origin directory so we can
  // match without string prefix heuristics.
  if (!sessionId) {
    const normalizedDir = join(directory); // normalize separators via path.join
    for (const entry of pendingWrites.values()) {
      if (entry.directory === normalizedDir) {
        return entry.state;
      }
    }
  }

  return readDiskState(directory, sessionId);
}

/**
 * Write tracking state to file immediately (bypasses debounce).
 */
function writeTrackingStateImmediate(
  directory: string,
  state: SubagentTrackingState,
  sessionId?: string,
): void {
  const statePath = resolveWritePath(directory, sessionId);
  ensureParentDir(statePath);
  state.last_updated = new Date().toISOString();

  try {
    writeFileSync(statePath, JSON.stringify(state, null, 2), "utf-8");
  } catch (error) {
    console.error("[SubagentTracker] Error writing state:", error);
  }
}

/**
 * Execute the flush: lock -> re-read disk -> merge -> write -> unlock.
 * Uses withFileLockSync from file-lock.ts for proper O_CREAT|O_EXCL locking.
 * Returns true on success, false if lock could not be acquired.
 */
export function executeFlush(
  directory: string,
  pendingState: SubagentTrackingState,
  sessionId?: string,
): boolean {
  const writePath = resolveWritePath(directory, sessionId);
  ensureParentDir(writePath);
  const lockPath = lockPathFor(writePath);

  try {
    withFileLockSync(lockPath, () => {
      // Re-read latest disk state to avoid overwriting concurrent changes
      const diskState = readDiskState(directory, sessionId);
      const merged = mergeTrackerStates(diskState, pendingState);
      writeTrackingStateImmediate(directory, merged, sessionId);
    }, LOCK_OPTS);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep only the newest MAX_COMPLETED_AGENTS finished agents. Running agents are never evicted.
 */
function evictCompletedAgents(state: SubagentTrackingState): void {
  const completedAgents = state.agents.filter(
    (a) => a.status === "completed" || a.status === "failed",
  );
  if (completedAgents.length > MAX_COMPLETED_AGENTS) {
    // Sort by completed_at and keep only the most recent
    completedAgents.sort((a, b) => {
      const timeA = a.completed_at ? new Date(a.completed_at).getTime() : 0;
      const timeB = b.completed_at ? new Date(b.completed_at).getTime() : 0;
      return timeB - timeA; // Newest first
    });

    const toRemove = new Set(
      completedAgents.slice(MAX_COMPLETED_AGENTS).map((a) => a.agent_id),
    );
    state.agents = state.agents.filter((a) => !toRemove.has(a.agent_id));
  }
}

/**
 * Durable merge-and-write for a caller that ALREADY holds the state lock.
 *
 * R1 (#3663): the state lock is a non-reentrant O_CREAT|O_EXCL advisory lock
 * (src/lib/file-lock.ts) and isLockStale() sees the CURRENT process as alive, so
 * a nested acquisition can never succeed. Routing through writeTrackingState +
 * flushPendingWrites from inside a lock scope therefore busy-spins for the whole
 * LOCK_OPTS.timeoutMs (500ms of wasted hook budget, and Atomics.wait throws on
 * the main thread so the wait is a spin) and then degrades to an UNLOCKED,
 * NON-MERGE-AWARE writeTrackingStateImmediate fallback that overwrites whatever
 * a concurrent writer landed on disk.
 *
 * This helper does the same disk re-read + merge + atomic write as executeFlush
 * without re-entering the lock, so an in-lock caller gets a durable, merged
 * write at zero lock-contention cost.
 *
 * Any debounced pending write for the same path is consumed: `state` is derived
 * from readTrackingState(), which already serves the pending snapshot, so
 * dropping it cannot lose data and stops a later debounce from resurrecting a
 * pre-mutation snapshot.
 */
function writeTrackingStateLocked(
  directory: string,
  state: SubagentTrackingState,
  sessionId?: string,
): void {
  const writePath = resolveWritePath(directory, sessionId);
  const pending = pendingWrites.get(writePath);
  if (pending) {
    clearTimeout(pending.timeout);
    pendingWrites.delete(writePath);
  }
  const merged = mergeTrackerStates(readDiskState(directory, sessionId), state);
  // The disk entries are merged back in, so the cap has to be applied after the merge.
  evictCompletedAgents(merged);
  writeTrackingStateImmediate(directory, merged, sessionId);
}

/**
 * Write tracking state with debouncing to reduce I/O.
 * The flush callback acquires the lock, re-reads disk state, merges with
 * the pending in-memory delta, and writes atomically.
 * If the lock cannot be acquired, retries with exponential backoff (max 3 retries).
 *
 * Keyed by write path (session-scoped when sessionId is present) so different
 * sessions never share a debounce slot.
 */
export function writeTrackingState(
  directory: string,
  state: SubagentTrackingState,
  sessionId?: string,
): void {
  const writePath = resolveWritePath(directory, sessionId);
  const normalizedDir = join(directory); // normalize separators
  const existing = pendingWrites.get(writePath);
  if (existing) {
    clearTimeout(existing.timeout);
  }

  const timeout = setTimeout(() => {
    const pending = pendingWrites.get(writePath);
    if (!pending) return;

    pendingWrites.delete(writePath);

    // Guard against duplicate concurrent flushes for the same path
    if (flushInProgress.has(writePath)) {
      // Re-queue: put it back and let the next debounce cycle handle it
      pendingWrites.set(writePath, {
        state: pending.state,
        sessionId,
        directory: normalizedDir,
        timeout: setTimeout(() => {
          writeTrackingState(directory, pending.state, sessionId);
        }, WRITE_DEBOUNCE_MS),
      });
      return;
    }

    flushInProgress.add(writePath);

    try {
      // Try flush with bounded retries on lock failure
      let success = false;
      for (let attempt = 0; attempt < MAX_FLUSH_RETRIES; attempt++) {
        success = executeFlush(directory, pending.state, sessionId);
        if (success) break;
        // Exponential backoff before retry
        syncSleep(FLUSH_RETRY_BASE_MS * Math.pow(2, attempt));
      }

      if (!success) {
        console.error(
          `[SubagentTracker] Failed to flush after ${MAX_FLUSH_RETRIES} retries for ${directory}. Data retained in memory for next attempt.`,
        );
        // Put data back in pending so the next writeTrackingState call will retry
        pendingWrites.set(writePath, {
          state: pending.state,
          sessionId,
          directory: normalizedDir,
          timeout: setTimeout(() => {
            // No-op: data is just stored, will be picked up by next write or flushPendingWrites
          }, 0),
        });
      }
    } finally {
      flushInProgress.delete(writePath);
    }
  }, WRITE_DEBOUNCE_MS);

  pendingWrites.set(writePath, { state, sessionId, directory: normalizedDir, timeout });
}

/**
 * Flush any pending debounced writes immediately using the merge-aware path.
 * Call this in tests before cleanup to ensure state is persisted.
 */
export function flushPendingWrites(): void {
  for (const pending of pendingWrites.values()) {
    clearTimeout(pending.timeout);
    try {
      // Use the same merge-aware locked flush as the debounced path.
      // On lock failure, fall back to a direct write so tests with no
      // contention still persist state.
      if (!executeFlush(pending.directory, pending.state, pending.sessionId)) {
        writeTrackingStateImmediate(pending.directory, pending.state, pending.sessionId);
      }
    } catch (error) {
      console.error("[SubagentTracker] Error during flushPendingWrites:", error);
    }
  }
  pendingWrites.clear();
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Detect the current parent mode from state files
 */
function detectParentMode(directory: string, sessionId?: string): string {
  const stateDir = join(getOmcRoot(resolveSessionStateAnchor(directory)), "state");

  if (!existsSync(stateDir)) {
    return "none";
  }

  // Check in order of specificity
  const modeFiles = [
    { file: "autopilot-state.json", mode: "autopilot" },
    { file: "ultrawork-state.json", mode: "ultrawork" },
    { file: "ralph-state.json", mode: "ralph" },
    { file: "team-state.json", mode: "team" },
  ];

  // The session's own mode state is read first; the legacy root file is read only when it does not name another session.
  const candidates: Array<{ filePath: string; legacy: boolean; mode: string }> = [];
  if (sessionId) {
    for (const { mode } of modeFiles) {
      const sessionScoped = resolveSessionStatePaths(mode, sessionId, directory).sessionScoped;
      candidates.push({ filePath: sessionScoped, legacy: false, mode });
    }
  }
  for (const { file, mode } of modeFiles) {
    candidates.push({ filePath: join(stateDir, file), legacy: true, mode });
  }

  for (const { filePath, legacy, mode } of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const state = JSON.parse(readFileSync(filePath, "utf-8"));
      if (legacy && sessionId && state.session_id !== undefined && state.session_id !== sessionId) {
        continue;
      }
      if (
        state.active === true ||
        state.status === "running" ||
        state.status === "active"
      ) {
        return mode;
      }
    } catch {
      continue;
    }
  }

  return "none";
}

/**
 * Get list of stale agents (running for too long)
 */
export function getStaleAgents(state: SubagentTrackingState): SubagentInfo[] {
  const now = Date.now();

  return state.agents.filter((agent) => {
    if (agent.status !== "running") {
      return false;
    }

    const startTime = new Date(agent.started_at).getTime();
    const elapsed = now - startTime;

    return elapsed > STALE_THRESHOLD_MS;
  });
}

// ============================================================================
// Hook Processors
// ============================================================================

/**
 * Process SubagentStart event
 */
export function processSubagentStart(input: SubagentStartInput): HookOutput {
  const sessionId = resolveSessionId({ context: 'hook', hookPayload: input });
  const writePath = resolveWritePath(input.cwd, sessionId);
  ensureParentDir(writePath);
  const lockPath = lockPathFor(writePath);
  // The tree a reviewer starts on: the stop compares it with the tree it ends on. Read outside the lock.
  const startBinding = verdictRoleOf(input.agent_type) !== undefined
    ? currentTreeBinding(input.cwd, TREE_BINDING_BUDGET_MS)
    : undefined;

  try {
    return withFileLockSync(lockPath, () => {
      const state = readTrackingState(input.cwd, sessionId);
      const parentMode = detectParentMode(input.cwd, sessionId);
      const startedAt = new Date().toISOString();
      const taskDescription = input.prompt?.substring(0, 200); // Truncate for storage
      // Agent-tool name/description (may be absent for legacy hook payloads).
      const agentName = input.name?.trim() || undefined;
      const agentDescription = input.description?.trim() || undefined;
      const existingAgent = state.agents.find((agent) => agent.agent_id === input.agent_id);
      const isDuplicateRunningStart = existingAgent?.status === "running";
      let trackedAgent: SubagentInfo;

      if (existingAgent) {
        existingAgent.agent_type = input.agent_type;
        existingAgent.parent_mode = parentMode;
        existingAgent.task_description = taskDescription;
        existingAgent.model = input.model;
        // Only overwrite identity fields when the payload carries them, so a
        // legacy/partial payload cannot wipe previously recorded name/description.
        if (agentName) existingAgent.name = agentName;
        if (agentDescription) existingAgent.description = agentDescription;

        if (existingAgent.status !== "running") {
          existingAgent.status = "running";
          existingAgent.started_at = startedAt;
          existingAgent.completed_at = undefined;
          existingAgent.duration_ms = undefined;
          existingAgent.output_summary = undefined;
          // B4 (#3663): a reused agent ID must not carry stale dirty-worktree
          // evidence from a previous abnormal termination into the new run.
          // Clearing on the transition to running guarantees a later NORMAL
          // stop cannot surface stale dirty state/counts that belong to an
          // older lifecycle.
          existingAgent.worktree_evidence = undefined;
          existingAgent.token_limit_exceeded = undefined;
          existingAgent.startBinding = startBinding;
          state.total_spawned++;
        }
        trackedAgent = existingAgent;
      } else {
        // Create new agent entry
        const agentInfo: SubagentInfo = {
          agent_id: input.agent_id,
          agent_type: input.agent_type,
          started_at: startedAt,
          parent_mode: parentMode,
          task_description: taskDescription,
          status: "running",
          model: input.model,
          name: agentName,
          description: agentDescription,
          startBinding,
        };

        // Add to state
        state.agents.push(agentInfo);
        state.total_spawned++;
        trackedAgent = agentInfo;
      }

      // Write updated state (debounced; outside lock scope intentionally — flush is fine)
      writeTrackingState(input.cwd, state, sessionId);

      if (!isDuplicateRunningStart) {
        // Record to session replay JSONL for /trace
        try {
          recordAgentStart(input.cwd, input.session_id, input.agent_id, input.agent_type, input.prompt, parentMode, input.model, input.description, input.name);
        } catch { /* best-effort */ }

        try {
          recordMissionAgentStart(input.cwd, {
            sessionId: input.session_id,
            agentId: input.agent_id,
            agentType: input.agent_type,
            parentMode,
            taskDescription: input.prompt,
            at: trackedAgent.started_at,
          }, sessionId);
        } catch { /* best-effort */ }
      }

      // Check for stale agents
      const staleAgents = getStaleAgents(state);

      // model-overlay (opt-in OMC_MODEL_OVERLAY=1): the overlay of the agent's model, appended to the start context.
      let overlayContext = "";
      if (isModelOverlayEnabled() && sessionId) {
        try {
          const sessionDir = dirname(resolveSessionStatePaths(STATE_NAME, sessionId, input.cwd).sessionScoped);
          const overlay = subagentOverlay({ sessionDir, agentType: input.agent_type, now: Date.now() });
          if (overlay) overlayContext = `\n\n${overlay.full}`;
        } catch { /* advisory: the start context stays as it is */ }
      }

      // With OMC_SUBAGENT_QUESTIONS=1 the agent learns that it cannot ask the user and how to send a question to the parent.
      const questionHint = process.env.OMC_SUBAGENT_QUESTIONS === "1" ? `\n\n${NEED_START_HINT}` : "";

      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "SubagentStart",
          additionalContext: `Agent ${input.agent_type} started (${input.agent_id})${overlayContext}${questionHint}`,
          agent_count: state.agents.filter((a) => a.status === "running").length,
          stale_agents: staleAgents.map((a) => a.agent_id),
        },
      };
    }, LOCK_OPTS);
  } catch {
    return { continue: true }; // Fail gracefully if lock cannot be acquired
  }
}

/**
 * Mark running agents older than UNMATCHED_STOP_REAP_MS as failed. A younger
 * one may still be working and will report its own stop (#6339). Used on an unmatched Stop so native fork stop events carrying an unknown
 * agent_id cannot leave running entries lingering forever. Returns the number
 * of agents reaped.
 */
function reapStaleRunningAgents(
  state: SubagentTrackingState,
  nowIso: string,
): number {
  const now = new Date(nowIso).getTime();
  let reaped = 0;
  for (const agent of state.agents) {
    if (agent.status !== "running") continue;
    const startTime = new Date(agent.started_at).getTime();
    if (now - startTime > UNMATCHED_STOP_REAP_MS) {
      agent.status = "failed";
      agent.completed_at = nowIso;
      agent.duration_ms = now - startTime;
      agent.output_summary =
        "Marked as stale during unmatched stop reconciliation - exceeded timeout";
      state.total_failed++;
      reaped++;
    }
  }
  return reaped;
}

function usageCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Sum the token usage of a subagent transcript (JSONL). Synchronous and bounded:
 * the file is read in chunks until it ends, TRANSCRIPT_USAGE_MAX_BYTES is reached,
 * or budgetMs is spent. An assistant row carries `message.usage`; rows that repeat
 * a `message.id` (streamed chunks of one response) count once, with the last row.
 * Rows without a `message.id` count individually. The transcript is written
 * asynchronously, so the last response may be missing and the sum can be low.
 * Returns undefined when the file cannot be read.
 */
function sumTranscriptUsage(
  path: string,
  budgetMs: number,
  now: () => number,
): TokenUsage | undefined {
  const deadline = now() + budgetMs;
  const byMessage = new Map<string, number[]>();
  const unkeyed: number[][] = [];
  let partialReason: TokenUsage["partial_reason"];

  const takeRow = (line: Buffer): void => {
    let row: { message?: { id?: unknown; usage?: Record<string, unknown> } } | null;
    try {
      row = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    const usage = row?.message?.usage;
    if (!usage || typeof usage !== "object") return;
    const bucket = [
      usageCount(usage.input_tokens),
      usageCount(usage.output_tokens),
      usageCount(usage.cache_read_input_tokens),
      usageCount(usage.cache_creation_input_tokens),
    ];
    const id = row?.message?.id;
    if (typeof id === "string" && id !== "") byMessage.set(id, bucket);
    else unkeyed.push(bucket);
  };

  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const chunk = Buffer.alloc(TRANSCRIPT_READ_CHUNK_BYTES);
    let pending: Buffer[] = [];
    let bytesRead = 0;
    for (;;) {
      if (now() >= deadline) {
        partialReason = "deadline";
        break;
      }
      const want = Math.min(chunk.length, TRANSCRIPT_USAGE_MAX_BYTES - bytesRead);
      if (want <= 0) {
        // Only a transcript with bytes left beyond the cap is partial.
        partialReason = readSync(fd, chunk, 0, 1, null) > 0 ? "size-cap" : undefined;
        break;
      }
      const count = readSync(fd, chunk, 0, want, null);
      if (count === 0) break;
      bytesRead += count;
      const data = chunk.subarray(0, count);
      let start = 0;
      for (let nl = data.indexOf(0x0a); nl !== -1; nl = data.indexOf(0x0a, start)) {
        pending.push(Buffer.from(data.subarray(start, nl)));
        takeRow(Buffer.concat(pending));
        pending = [];
        start = nl + 1;
      }
      if (start < count) pending.push(Buffer.from(data.subarray(start, count)));
    }
    // A line cut off by the deadline or the cap is not a complete row.
    if (partialReason === undefined && pending.length > 0) takeRow(Buffer.concat(pending));
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }

  const totals: TokenUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    cost_usd: 0,
  };
  const buckets = [...byMessage.values(), ...unkeyed];
  for (const bucket of buckets) {
    totals.input_tokens += bucket[0];
    totals.output_tokens += bucket[1];
    totals.cache_read_tokens += bucket[2];
    totals.cache_creation_tokens = (totals.cache_creation_tokens ?? 0) + bucket[3];
  }
  const reason = partialReason ?? (buckets.length === 0 ? "no-usage-records" : undefined);
  if (reason) {
    totals.partial = true;
    totals.partial_reason = reason;
  }
  return totals;
}

/** Sum of the four token buckets: the figure OMC_SUBAGENT_TOKEN_LIMIT is compared with. */
function tokenTotal(usage: TokenUsage): number {
  return (
    usage.input_tokens +
    usage.output_tokens +
    usage.cache_read_tokens +
    (usage.cache_creation_tokens ?? 0)
  );
}

function replayTokens(usage: TokenUsage): NonNullable<AgentStopReplayMetadata["tokens"]> {
  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cache_read_tokens: usage.cache_read_tokens,
    cache_creation_tokens: usage.cache_creation_tokens ?? 0,
    total_tokens: tokenTotal(usage),
    ...(usage.partial ? { partial: true } : {}),
  };
}

/** Token limit per SubagentStop; 0 (the default) disables the check. */
function subagentTokenLimit(): number {
  const value = Number(process.env.OMC_SUBAGENT_TOKEN_LIMIT);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Process SubagentStop event
 */
export function processSubagentStop(
  input: SubagentStopInput,
  options: SubagentStopOptions = {},
): HookOutput {
  const now = options.now ?? Date.now;
  // Deadline of the stages before the state lock; every such stage gets the
  // smaller of its own limit and what is left of this budget.
  const preLockDeadline = now() + SUBAGENT_STOP_PRE_LOCK_BUDGET_MS;
  const sessionId = resolveSessionId({ context: 'hook', hookPayload: input });
  // The file edit claims of a stopped agent end with it (OMC_FILE_LOCKS=1). Best-effort: a claim left behind
  // is taken over by the next writer once its lease ends.
  if (input.agent_id) {
    try {
      // The state root of the hook (no fallback to the process directory, which may be another repository).
      const claimRoot = resolveSessionStateAnchor(input.cwd);
      releaseOwnerClaims({ stateDir: join(getOmcRoot(claimRoot), 'state'), agentId: input.agent_id, sessionId: sessionId ?? '' });
    } catch { /* the lease ends the claim */ }
  }
  const writePath = resolveWritePath(input.cwd, sessionId);
  ensureParentDir(writePath);
  const lockPath = lockPathFor(writePath);

  // One abnormal classification for the whole stop, read from the output or, without one, from the whole final message.
  // The failure envelopes match on any line, so a failure envelope after the first line is still seen.
  const abnormalStop = isAbnormalTermination({ success: input.success, output: input.output ?? input.last_assistant_message });
  // Issue #3663: collect dirty-worktree evidence OUTSIDE the session-state
  // lock. The collector is bounded by EVIDENCE_DEADLINE_MS (4s) — comfortably
  // below the 5s SubagentStop hook budget with the 500ms run.cjs cushion — so
  // the durable state write below can never be starved (B5). Holding the lock
  // that long would also drop concurrent stop hooks (LOCK_OPTS.timeoutMs is
  // 500ms). READ-ONLY, fail-closed, fail-open: a budget timeout degrades to a
  // non-dirty evidence kind, never a thrown hook, and never commits/resets/
  // removes anything.
  let abnormalEvidence: WorktreeDirtyEvidence | undefined;
  if (abnormalStop) {
    try {
      abnormalEvidence = collectWorktreeDirtyEvidence(input.cwd, {
        deadlineMs: Math.min(EVIDENCE_DEADLINE_MS, preLockDeadline - now()),
      });
    } catch { /* evidence is best-effort; never break the stop hook */ }
  }

  // Token total of the stopped subagent, read from its transcript before the lock.
  const tokenUsage = input.agent_transcript_path
    ? sumTranscriptUsage(
        input.agent_transcript_path,
        Math.min(TRANSCRIPT_USAGE_BUDGET_MS, preLockDeadline - now()),
        now,
      )
    : undefined;
  const tokenLimit = subagentTokenLimit();
  const tokenLimitExceeded =
    tokenUsage !== undefined && tokenLimit > 0 && tokenTotal(tokenUsage) > tokenLimit;

  // Tree at the stop, for the review record. Read for a reviewer stop, or for a stop that names no
  // agent type (the tracked entry supplies it), within what is left of the pre-lock budget.
  const stopBinding = input.agent_id && (verdictRoleOf(input.agent_type) !== undefined || !input.agent_type)
    ? currentTreeBinding(input.cwd, Math.max(0, Math.min(TREE_BINDING_BUDGET_MS, preLockDeadline - now())))
    : undefined;

  // Question of the agent (OMC_SUBAGENT_QUESTIONS=1), read and recorded before the state lock. A NEED report is a question
  // for the parent, so the completion gate does not send it back; and its record is a file write that must not hold the
  // lock, where a stop that misses the lock would drop the question with its tracking update.
  const need = sessionId && input.agent_id && process.env.OMC_SUBAGENT_QUESTIONS === "1"
    ? parseNeed(resolveSubagentReport(getOmcRoot(resolveSessionStateAnchor(input.cwd)), sessionId, input.agent_id, input).text, loadSecretLiterals().literals)
    : null;
  // A question that could not be recorded (an invalid session id, an unsafe agent id, a failed write) is not a question: the stop then goes through the gate.
  let needRecorded = false;
  if (need && sessionId && input.agent_id) {
    try {
      const { effectiveWrite } = resolveSessionStatePaths('subagent-need', sessionId, input.cwd);
      needRecorded = recordSubagentNeed(dirname(effectiveWrite), input.agent_id, need);
    } catch {
      needRecorded = false;
    }
  }

  try {
    return withFileLockSync(lockPath, () => {
      const state = readTrackingState(input.cwd, sessionId);

      // B2 (#3663): lifecycle success derives consistently from the abnormal
      // classification — never from the unreliable SDK `success` field (which
      // defaults to "completed" when undefined, even for API-error/stalled
      // terminations). The same classification already gates the dirty-evidence
      // collection above, so tracking status, counters, replay, and mission
      // surfaces can never disagree about whether a stop was abnormal.
      const abnormal = abnormalStop;
      const succeeded = !abnormal;
      const nowIso = new Date().toISOString();

      // Find the agent by exact agent_id first. An unmatched stop never closes
      // another running agent: its id may belong to a lost SubagentStart (#6339),
      // and the recorded state cannot tell that from a native fork (#3252).
      let agentIndex = input.agent_id
        ? state.agents.findIndex((a) => a.agent_id === input.agent_id)
        : -1;

      // Completion gate (OMC_SUBAGENT_STOP_GATE=1). The reminder count lives on the agent entry, so a
      // stop without a tracked entry is not gated: it could never reach the reminder limit.
      if (agentIndex !== -1 && process.env.OMC_SUBAGENT_STOP_GATE === "1" && !needRecorded) {
        const gated = state.agents[agentIndex];
        const report = resolveSubagentReport(getOmcRoot(resolveSessionStateAnchor(input.cwd)), sessionId, input.agent_id, input);
        const ownedJobs = process.env.OMC_BG_JOBS_GATE === "1" ? confirmedOwnedJobs(options.ownedTasks ?? [], input.background_tasks) : [];
        const attempts = gated.stop_gate_attempts ?? 0;
        const verdict = evaluateStopGate({
          report: report.text,
          agentType: gated.agent_type || input.agent_type,
          attempts,
          abnormal,
          openTasks: [],
          ownedJobs,
          yieldPending: options.yieldPending === true,
        });
        if (verdict.decision === "remind") {
          gated.stop_gate_attempts = attempts + 1;
          writeTrackingStateLocked(input.cwd, state, sessionId);
          return { continue: true, decision: "block", reason: verdict.reason };
        }
        // The stop completes with jobs still running (the reminder limit, or a role the gate does not hold):
        // the replay log keeps that as an intervention, so the outcome is visible after the session.
        if (ownedJobs.length > 0) {
          recordIntervention(
            input.cwd,
            input.session_id,
            input.agent_id ?? gated.agent_id,
            `stop completed with ${ownedJobs.length} background job(s) still running: ${ownedJobs.map((job) => job.id).join(", ")}`,
          );
        }
      }

      if (agentIndex !== -1) {
        const agent = state.agents[agentIndex];
        // An agent already closed (reaped as stale, or stopped before) keeps its first outcome and is counted once only.
        if (agent.status === "running") {
          agent.status = succeeded ? "completed" : "failed";
          agent.completed_at = nowIso;

          // Calculate duration
          const startTime = new Date(agent.started_at).getTime();
          agent.duration_ms = new Date(nowIso).getTime() - startTime;

          // Store output summary (truncated)
          if (input.output) {
            agent.output_summary = input.output.substring(0, 500);
          }

          // Update counters
          if (succeeded) {
            state.total_completed++;
          } else {
            state.total_failed++;
          }
        }
      } else if (input.agent_id) {
        // No exact match (e.g. a native fork or a lost SubagentStart). Reap any
        // stale running agents so unmatched stops cannot accumulate "running"
        // entries forever, then record this stop as an explicitly synthetic
        // closed entry. Avoid duration_ms: 0 and agent_type: "unknown" because
        // those look like real telemetry.
        reapStaleRunningAgents(state, nowIso);

        const synthetic: SubagentInfo = {
          agent_id: input.agent_id,
          agent_type: input.agent_type || UNTRACKED_NATIVE_FORK_AGENT_TYPE,
          started_at: nowIso,
          parent_mode: detectParentMode(input.cwd, sessionId),
          status: succeeded ? "completed" : "failed",
          completed_at: nowIso,
          output_summary: input.output ? input.output.substring(0, 500) : undefined,
          synthetic: true,
          telemetry_status: "unmatched_stop",
          telemetry_note: UNMATCHED_STOP_TELEMETRY_NOTE,
        };
        state.agents.push(synthetic);
        agentIndex = state.agents.length - 1;

        if (succeeded) {
          state.total_completed++;
        } else {
          state.total_failed++;
        }
      }

      // Capture the closed agent before eviction may reorder/remove entries.
      const stoppedAgent =
        agentIndex !== -1 ? state.agents[agentIndex] : undefined;

      // Issue #3663: attach the dirty-worktree evidence collected outside the
      // lock to the closed agent entry BEFORE the state write so the
      // coordinator can see uncommitted work in the agent's (isolated) worktree
      // before running destructive cleanup. READ-ONLY and fail-closed.
      if (stoppedAgent && abnormalEvidence) {
        stoppedAgent.worktree_evidence = abnormalEvidence;
      }

      // Token total read before the lock; the record is written with the state.
      if (stoppedAgent && tokenUsage) {
        stoppedAgent.token_usage = tokenUsage;
        stoppedAgent.token_limit_exceeded = tokenLimitExceeded || undefined;
      }
      const overLimitMessage =
        tokenLimitExceeded && tokenUsage && stoppedAgent
          ? `Subagent ${stoppedAgent.agent_type} used ${tokenUsage.partial ? "at least " : ""}${tokenTotal(tokenUsage)} tokens, over the OMC_SUBAGENT_TOKEN_LIMIT of ${tokenLimit}.`
          : undefined;

      // B3 (#3663): synthetic native-fork stops must increment the replay dirty
      // counter BEFORE the replay write (which is the last statement before the
      // hook returns). If the state write is durable and the replay write
      // happens to be slow, the hook's fail-open timeout could otherwise return
      // with the trace summary never having seen the dirty stop. recordAgentStop
      // is sync + append-only and is the replay surface's own counter; calling it
      // immediately after the state write (same lock scope) makes the ordering
      // deterministic.

      // Evict oldest completed agents if over limit
      evictCompletedAgents(state);

      // B8 + R1 (#3663): write the tracking state DURABLY before the hook
      // returns. writeTrackingState alone is debounced (100ms) and its flush can
      // be re-queued on lock contention, so the hook could otherwise return with
      // the evidence still only in memory.
      //
      // R1: the durable write must NOT route through writeTrackingState +
      // flushPendingWrites from here. This whole body runs inside
      // withFileLockSync on the state lock, the lock is non-reentrant
      // (O_CREAT|O_EXCL) and its staleness check sees this very process as alive,
      // so the nested acquisition burned the full LOCK_OPTS.timeoutMs (500ms) of
      // hook budget spinning and then degraded to an unlocked, non-merge-aware
      // overwrite that could clobber a concurrent writer's disk state.
      // writeTrackingStateLocked does the identical disk re-read + merge +
      // atomic write under the lock this frame already holds, so the state is
      // durable and merged with no reacquisition and no fallback path.
      writeTrackingStateLocked(input.cwd, state, sessionId);

      // Review record for the strict final gate, written after the durable state and only for a stop that
      // was not held back. A record without a tree binding is kept and marked invalid.
      const reviewType = stoppedAgent?.agent_type || input.agent_type;
      const reviewRole = verdictRoleOf(reviewType);
      if (input.agent_id && stopBinding !== undefined && reviewType && reviewRole !== undefined) {
        try {
          const report = resolveSubagentReport(getOmcRoot(resolveSessionStateAnchor(input.cwd)), sessionId, input.agent_id, input);
          const startDirtyHash = stoppedAgent?.startBinding?.dirtyHash ?? null;
          const dirtyHash = stopBinding.dirtyHash;
          const valid = startDirtyHash !== null && dirtyHash !== null && startDirtyHash === dirtyHash;
          appendReviewRecord(input.cwd, {
            ts: nowIso,
            session_id: input.session_id,
            agent_id: input.agent_id,
            agent_type: reviewType,
            head: stopBinding.head,
            dirtyHash,
            startDirtyHash,
            verdict: reviewVerdictOf(reviewRole, report.text),
            source: report.source,
            valid,
            invalidReason: valid ? null : startDirtyHash === null || dirtyHash === null ? 'no_binding' : 'tree_changed_during_review',
          });
        } catch { /* best-effort: the stop is answered already */ }
      }

      if (input.agent_id) {
        // Record to session replay JSONL for /trace
        // Fix: SDK doesn't populate agent_type in SubagentStop, so use tracked state
        try {
          const agentType = stoppedAgent?.agent_type || input.agent_type || UNTRACKED_NATIVE_FORK_AGENT_TYPE;
          const baseStopMetadata = stoppedAgent?.synthetic
            ? { synthetic: true, telemetry_status: stoppedAgent.telemetry_status, reason: stoppedAgent.telemetry_note }
            : undefined;
          const evidence = stoppedAgent?.worktree_evidence;
          const dirtyMetadata = evidence && evidence.kind === "dirty"
            ? {
                dirty_worktree: {
                  tracked: evidence.trackedCount,
                  untracked: evidence.untrackedCount,
                  ignored: evidence.ignoredCount,
                  worktree_root: evidence.worktreeRoot ?? "",
                  truncated: evidence.truncated,
                },
              }
            : undefined;
          const tokenMetadata = stoppedAgent?.token_usage
            ? {
                tokens: replayTokens(stoppedAgent.token_usage),
                ...(stoppedAgent.token_limit_exceeded ? { token_limit_exceeded: true } : {}),
              }
            : undefined;
          const stopMetadata = { ...(baseStopMetadata ?? {}), ...dirtyMetadata, ...tokenMetadata };
          recordAgentStop(input.cwd, input.session_id, input.agent_id, agentType, succeeded, stoppedAgent?.duration_ms, stopMetadata);
        } catch { /* best-effort */ }

        try {
          recordMissionAgentStop(input.cwd, {
            sessionId: input.session_id,
            agentId: input.agent_id,
            success: succeeded,
            outputSummary: stoppedAgent?.output_summary ?? input.output,
            at: stoppedAgent?.completed_at ?? nowIso,
          }, sessionId);
        } catch { /* best-effort */ }
      }

      // B3 (#3663): the replay surface must already have observed the stop
      // before the hook returns. recordAgentStop above (sync, append-only)
      // runs inside the lock scope immediately after the durable state write;
      // on a synthetic native-fork stop whose dirty worktree is recorded, the
      // replay's dirty counter is incremented BEFORE the hook's fail-open
      // return path, so a slow replay write can never swallow the evidence.
      if (overLimitMessage) {
        return { continue: true, systemMessage: overLimitMessage };
      }
      return {
        continue: true,
        suppressOutput: true,
      };
    }, LOCK_OPTS);
  } catch {
    return { continue: true }; // Fail gracefully if lock cannot be acquired
  }
}

// ============================================================================
// Cleanup Functions
// ============================================================================

/**
 * Cleanup stale agents (mark as failed)
 */
export function cleanupStaleAgents(directory: string, sessionId?: string): number {
  const writePath = resolveWritePath(directory, sessionId);
  ensureParentDir(writePath);
  const lockPath = lockPathFor(writePath);

  try {
    return withFileLockSync(lockPath, () => {
      const state = readTrackingState(directory, sessionId);
      const staleAgents = getStaleAgents(state);

      if (staleAgents.length === 0) {
        return 0;
      }

      for (const stale of staleAgents) {
        const agentIndex = state.agents.findIndex(
          (a) => a.agent_id === stale.agent_id,
        );
        if (agentIndex !== -1) {
          state.agents[agentIndex].status = "failed";
          state.agents[agentIndex].completed_at = new Date().toISOString();
          state.agents[agentIndex].output_summary =
            "Marked as stale - exceeded timeout";
          state.total_failed++;
        }
      }

      writeTrackingState(directory, state, sessionId);

      return staleAgents.length;
    }, LOCK_OPTS);
  } catch {
    return 0; // Could not acquire lock
  }
}

// ============================================================================
// Query Functions
// ============================================================================

/**
 * Get count of active (running) agents
 */
export interface ActiveAgentSnapshot {
  count: number;
  lastUpdatedAt?: string;
}

export function getActiveAgentSnapshot(directory: string, sessionId?: string): ActiveAgentSnapshot {
  const state = readTrackingState(directory, sessionId);
  return {
    count: state.agents.filter((a) => a.status === "running").length,
    lastUpdatedAt: state.last_updated,
  };
}

export function getActiveAgentCount(directory: string, sessionId?: string): number {
  return getActiveAgentSnapshot(directory, sessionId).count;
}

/**
 * Get agents by type
 */
export function getAgentsByType(
  directory: string,
  agentType: string,
  sessionId?: string,
): SubagentInfo[] {
  const state = readTrackingState(directory, sessionId);
  return state.agents.filter((a) => a.agent_type === agentType);
}

/**
 * Get all running agents
 */
export function getRunningAgents(directory: string, sessionId?: string): SubagentInfo[] {
  const state = readTrackingState(directory, sessionId);
  return state.agents.filter((a) => a.status === "running");
}

/**
 * Get tracking stats
 */
export function getTrackingStats(directory: string, sessionId?: string): {
  running: number;
  completed: number;
  failed: number;
  total: number;
} {
  const state = readTrackingState(directory, sessionId);
  return {
    running: state.agents.filter((a) => a.status === "running").length,
    completed: state.total_completed,
    failed: state.total_failed,
    total: state.total_spawned,
  };
}

/**
 * Record a tool usage event for a specific agent
 * Called from PreToolUse/PostToolUse hooks to track which agent uses which tool
 */
export function recordToolUsage(
  directory: string,
  agentId: string,
  toolName: string,
  success?: boolean,
  sessionId?: string,
): void {
  const writePath = resolveWritePath(directory, sessionId);
  ensureParentDir(writePath);
  const lockPath = lockPathFor(writePath);

  try {
    withFileLockSync(lockPath, () => {
      const state = readTrackingState(directory, sessionId);
      const agent = state.agents.find(
        (a) => a.agent_id === agentId && a.status === "running",
      );

      if (agent) {
        if (!agent.tool_usage) agent.tool_usage = [];
        // Keep last 50 tool usages per agent to prevent unbounded growth
        if (agent.tool_usage.length >= 50) {
          agent.tool_usage = agent.tool_usage.slice(-49);
        }
        agent.tool_usage.push({
          tool_name: toolName,
          timestamp: new Date().toISOString(),
          success,
        });
        writeTrackingState(directory, state, sessionId);
      }
    }, LOCK_OPTS);
  } catch { /* best-effort */ }
}

/**
 * Record tool usage with timing data
 * Called from PostToolUse hook with duration information
 */
export function recordToolUsageWithTiming(
  directory: string,
  agentId: string,
  toolName: string,
  durationMs: number,
  success: boolean,
  sessionId?: string,
): void {
  const writePath = resolveWritePath(directory, sessionId);
  ensureParentDir(writePath);
  const lockPath = lockPathFor(writePath);

  try {
    withFileLockSync(lockPath, () => {
      const state = readTrackingState(directory, sessionId);
      const agent = state.agents.find(
        (a) => a.agent_id === agentId && a.status === "running",
      );

      if (agent) {
        if (!agent.tool_usage) agent.tool_usage = [];
        if (agent.tool_usage.length >= 50) {
          agent.tool_usage = agent.tool_usage.slice(-49);
        }
        agent.tool_usage.push({
          tool_name: toolName,
          timestamp: new Date().toISOString(),
          duration_ms: durationMs,
          success,
        });
        writeTrackingState(directory, state, sessionId);
      }
    }, LOCK_OPTS);
  } catch { /* best-effort */ }
}

/**
 * Generate a formatted dashboard of all running agents
 * Used for debugging parallel agent execution in ultrawork mode
 */
export function getAgentDashboard(directory: string, sessionId?: string): string {
  const state = readTrackingState(directory, sessionId);
  const running = state.agents.filter((a) => a.status === "running");

  if (running.length === 0) return "";

  const now = Date.now();
  const lines: string[] = [`Agent Dashboard (${running.length} active):`];

  for (const agent of running) {
    const elapsed = Math.round(
      (now - new Date(agent.started_at).getTime()) / 1000,
    );
    const shortType = agent.agent_type.replace("oh-my-claudecode:", "");
    const toolCount = agent.tool_usage?.length || 0;
    const lastTool =
      agent.tool_usage?.[agent.tool_usage.length - 1]?.tool_name || "-";
    // Prefer the Agent-tool description (with short id for disambiguation,
    // #3665) over the prompt-derived task description when available.
    const desc = agent.description
      ? ` "${agent.description.substring(0, 60)} (${agent.agent_id.substring(0, 7)})"`
      : agent.task_description
        ? ` "${agent.task_description.substring(0, 60)}"`
        : "";

    lines.push(
      `  [${agent.agent_id.substring(0, 7)}] ${shortType} (${elapsed}s) tools:${toolCount} last:${lastTool}${desc}`,
    );
  }

  const stale = getStaleAgents(state);
  if (stale.length > 0) {
    lines.push(`  ⚠ ${stale.length} stale agent(s) detected`);
  }

  return lines.join("\n");
}

/**
 * Generate a rich observatory view of all running agents
 * Includes: performance metrics, token usage, file ownership, bottlenecks
 * For HUD integration and debugging parallel agent execution
 */
export function getAgentObservatory(directory: string, sessionId?: string): {
  header: string;
  lines: string[];
  summary: {
    total_agents: number;
    total_cost_usd: number;
    efficiency: number;
    interventions: number;
  };
} {
  const state = readTrackingState(directory, sessionId);
  const running = state.agents.filter((a) => a.status === "running");
  const efficiency = calculateParallelEfficiency(directory, sessionId);
  const interventions = suggestInterventions(directory, sessionId);

  const now = Date.now();
  const lines: string[] = [];
  let totalCost = 0;

  for (const agent of running) {
    const elapsed = Math.round(
      (now - new Date(agent.started_at).getTime()) / 1000,
    );
    const shortType = agent.agent_type.replace("oh-my-claudecode:", "");
    const toolCount = agent.tool_usage?.length || 0;

    // Token and cost info
    const cost = agent.token_usage?.cost_usd || 0;
    totalCost += cost;
    const tokens = agent.token_usage
      ? `${Math.round((agent.token_usage.input_tokens + agent.token_usage.output_tokens) / 1000)}k`
      : "-";

    // Status indicator
    const stale = getStaleAgents(state).some(
      (s) => s.agent_id === agent.agent_id,
    );
    const hasIntervention = interventions.some(
      (i) => i.agent_id === agent.agent_id,
    );
    const status = stale ? "🔴" : hasIntervention ? "🟡" : "🟢";

    // Bottleneck detection
    const perf = getAgentPerformance(directory, agent.agent_id, sessionId);
    const bottleneck = perf?.bottleneck || "";

    // File ownership
    const files = agent.file_ownership?.length || 0;

    // Build line
    let line = `${status} [${agent.agent_id.substring(0, 7)}] ${shortType} ${elapsed}s`;
    line += ` tools:${toolCount} tokens:${tokens}`;
    if (cost > 0) line += ` $${cost.toFixed(2)}`;
    if (files > 0) line += ` files:${files}`;
    if (bottleneck) line += `\n   └─ bottleneck: ${bottleneck}`;

    lines.push(line);
  }

  // Add intervention warnings at the end
  for (const intervention of interventions.slice(0, 3)) {
    const shortType = intervention.agent_type.replace("oh-my-claudecode:", "");
    lines.push(`⚠ ${shortType}: ${intervention.reason}`);
  }

  const header = `Agent Observatory (${running.length} active, ${efficiency.score}% efficiency)`;

  return {
    header,
    lines,
    summary: {
      total_agents: running.length,
      total_cost_usd: totalCost,
      efficiency: efficiency.score,
      interventions: interventions.length,
    },
  };
}

// ============================================================================
// Intervention Functions
// ============================================================================

/**
 * Suggest interventions for problematic agents
 * Checks for: stale agents, cost limit exceeded, file conflicts
 */
export function suggestInterventions(directory: string, sessionId?: string): AgentIntervention[] {
  const state = readTrackingState(directory, sessionId);
  const interventions: AgentIntervention[] = [];
  const running = state.agents.filter((a) => a.status === "running");

  // 1. Stale agent detection
  const stale = getStaleAgents(state);
  for (const agent of stale) {
    const elapsed = Math.round(
      (Date.now() - new Date(agent.started_at).getTime()) / 1000 / 60,
    );
    interventions.push({
      type: "timeout",
      agent_id: agent.agent_id,
      agent_type: agent.agent_type,
      reason: `Agent running for ${elapsed}m (threshold: 5m)`,
      suggested_action: "kill",
      auto_execute: elapsed > 10, // Auto-kill after 10 minutes
    });
  }

  // 2. Cost limit detection
  for (const agent of running) {
    if (agent.token_usage && agent.token_usage.cost_usd > COST_LIMIT_USD) {
      interventions.push({
        type: "excessive_cost",
        agent_id: agent.agent_id,
        agent_type: agent.agent_type,
        reason: `Cost $${agent.token_usage.cost_usd.toFixed(2)} exceeds limit $${COST_LIMIT_USD.toFixed(2)}`,
        suggested_action: "warn",
        auto_execute: false,
      });
    }
  }

  // 3. File conflict detection
  const fileToAgents = new Map<string, Array<{ id: string; type: string }>>();
  for (const agent of running) {
    for (const file of agent.file_ownership || []) {
      if (!fileToAgents.has(file)) {
        fileToAgents.set(file, []);
      }
      fileToAgents
        .get(file)!
        .push({ id: agent.agent_id, type: agent.agent_type });
    }
  }

  for (const [file, agents] of fileToAgents) {
    if (agents.length > 1) {
      // Warn all but first agent (first one "owns" the file)
      for (let i = 1; i < agents.length; i++) {
        interventions.push({
          type: "file_conflict",
          agent_id: agents[i].id,
          agent_type: agents[i].type,
          reason: `File conflict on ${file} with ${agents[0].type.replace("oh-my-claudecode:", "")}`,
          suggested_action: "warn",
          auto_execute: false,
        });
      }
    }
  }

  return interventions;
}

/**
 * Calculate parallel efficiency score (0-100)
 * 100 = all agents actively running, 0 = all stale/waiting
 */
export function calculateParallelEfficiency(directory: string, sessionId?: string): {
  score: number;
  active: number;
  stale: number;
  total: number;
} {
  const state = readTrackingState(directory, sessionId);
  const running = state.agents.filter((a) => a.status === "running");
  const stale = getStaleAgents(state);

  if (running.length === 0)
    return { score: 100, active: 0, stale: 0, total: 0 };

  const active = running.length - stale.length;
  const score = Math.round((active / running.length) * 100);

  return { score, active, stale: stale.length, total: running.length };
}

// ============================================================================
// File Ownership Functions
// ============================================================================

/**
 * Record file ownership when an agent modifies a file
 * Called from PreToolUse hook when Edit/Write tools are used
 */
export function recordFileOwnership(
  directory: string,
  agentId: string,
  filePath: string,
  sessionId?: string,
): void {
  const writePath = resolveWritePath(directory, sessionId);
  ensureParentDir(writePath);
  const lockPath = lockPathFor(writePath);

  try {
    withFileLockSync(lockPath, () => {
      const state = readTrackingState(directory, sessionId);
      const agent = state.agents.find(
        (a) => a.agent_id === agentId && a.status === "running",
      );

      if (agent) {
        if (!agent.file_ownership) agent.file_ownership = [];
        // Normalize and deduplicate
        const normalized = filePath.replace(directory, "").replace(/^\//, "").replace(/^\\/, "");
        if (!agent.file_ownership.includes(normalized)) {
          agent.file_ownership.push(normalized);
          // Cap at 100 files per agent
          if (agent.file_ownership.length > 100) {
            agent.file_ownership = agent.file_ownership.slice(-100);
          }
          writeTrackingState(directory, state, sessionId);
        }
      }
    }, LOCK_OPTS);
  } catch { /* best-effort */ }
}

/**
 * Check for file conflicts between running agents
 * Returns files being modified by more than one agent
 */
export function detectFileConflicts(directory: string, sessionId?: string): Array<{
  file: string;
  agents: string[];
}> {
  const state = readTrackingState(directory, sessionId);
  const running = state.agents.filter((a) => a.status === "running");

  const fileToAgents = new Map<string, string[]>();

  for (const agent of running) {
    for (const file of agent.file_ownership || []) {
      if (!fileToAgents.has(file)) {
        fileToAgents.set(file, []);
      }
      fileToAgents
        .get(file)!
        .push(agent.agent_type.replace("oh-my-claudecode:", ""));
    }
  }

  const conflicts: Array<{ file: string; agents: string[] }> = [];
  for (const [file, agents] of fileToAgents) {
    if (agents.length > 1) {
      conflicts.push({ file, agents });
    }
  }

  return conflicts;
}

/**
 * Get all file ownership for running agents
 */
export function getFileOwnershipMap(directory: string, sessionId?: string): Map<string, string> {
  const state = readTrackingState(directory, sessionId);
  const running = state.agents.filter((a) => a.status === "running");
  const map = new Map<string, string>();

  for (const agent of running) {
    const shortType = agent.agent_type.replace("oh-my-claudecode:", "");
    for (const file of agent.file_ownership || []) {
      map.set(file, shortType);
    }
  }

  return map;
}

// ============================================================================
// Performance Query Functions
// ============================================================================

/**
 * Get performance metrics for a specific agent
 */
export function getAgentPerformance(
  directory: string,
  agentId: string,
  sessionId?: string,
): AgentPerformance | null {
  const state = readTrackingState(directory, sessionId);
  const agent = state.agents.find((a) => a.agent_id === agentId);
  if (!agent) return null;

  // No prototype: a tool named "constructor" or "__proto__" must get its own entry.
  const toolTimings: Record<string, ToolTimingStats> = Object.create(null);
  const timedCounts: Record<string, number> = Object.create(null);

  for (const entry of agent.tool_usage || []) {
    if (!toolTimings[entry.tool_name]) {
      toolTimings[entry.tool_name] = {
        count: 0,
        avg_ms: 0,
        max_ms: 0,
        total_ms: 0,
        failures: 0,
      };
    }
    const stats = toolTimings[entry.tool_name];
    stats.count++;
    if (entry.duration_ms !== undefined) {
      // avg_ms divides by the timed entries only; untimed PreToolUse entries would dilute it.
      timedCounts[entry.tool_name] = (timedCounts[entry.tool_name] ?? 0) + 1;
      stats.total_ms += entry.duration_ms;
      stats.max_ms = Math.max(stats.max_ms, entry.duration_ms);
      stats.avg_ms = Math.round(stats.total_ms / timedCounts[entry.tool_name]);
    }
    if (entry.success === false) stats.failures++;
  }

  // Find bottleneck (tool with highest avg_ms that has 2+ timed calls)
  let bottleneck: string | undefined;
  let maxAvg = 0;
  for (const [tool, stats] of Object.entries(toolTimings)) {
    if ((timedCounts[tool] ?? 0) >= 2 && stats.avg_ms > maxAvg) {
      maxAvg = stats.avg_ms;
      bottleneck = `${tool} (${(stats.avg_ms / 1000).toFixed(1)}s avg)`;
    }
  }

  return {
    agent_id: agentId,
    tool_timings: toolTimings,
    token_usage: agent.token_usage || {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cost_usd: 0,
    },
    bottleneck,
  };
}

/**
 * Get performance for all running agents
 */
export function getAllAgentPerformance(directory: string, sessionId?: string): AgentPerformance[] {
  const state = readTrackingState(directory, sessionId);
  return state.agents
    .filter((a) => a.status === "running")
    .map((a) => getAgentPerformance(directory, a.agent_id, sessionId))
    .filter((p): p is AgentPerformance => p !== null);
}

/**
 * Update token usage for an agent (called from SubagentStop)
 */
export function updateTokenUsage(
  directory: string,
  agentId: string,
  tokens: Partial<TokenUsage>,
  sessionId?: string,
): void {
  const writePath = resolveWritePath(directory, sessionId);
  ensureParentDir(writePath);
  const lockPath = lockPathFor(writePath);

  try {
    withFileLockSync(lockPath, () => {
      const state = readTrackingState(directory, sessionId);
      const agent = state.agents.find((a) => a.agent_id === agentId);

      if (agent) {
        if (!agent.token_usage) {
          agent.token_usage = {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cost_usd: 0,
          };
        }
        if (tokens.input_tokens !== undefined)
          agent.token_usage.input_tokens += tokens.input_tokens;
        if (tokens.output_tokens !== undefined)
          agent.token_usage.output_tokens += tokens.output_tokens;
        if (tokens.cache_read_tokens !== undefined)
          agent.token_usage.cache_read_tokens += tokens.cache_read_tokens;
        if (tokens.cache_creation_tokens !== undefined)
          agent.token_usage.cache_creation_tokens =
            (agent.token_usage.cache_creation_tokens ?? 0) + tokens.cache_creation_tokens;
        if (tokens.cost_usd !== undefined) agent.token_usage.cost_usd += tokens.cost_usd;
        writeTrackingState(directory, state, sessionId);
      }
    }, LOCK_OPTS);
  } catch { /* best-effort */ }
}

// ============================================================================
// Main Entry Points
// ============================================================================

/** How long a subagent start waits for its memory, the load of the memory module included. A later answer is dropped. */
const SUBAGENT_MEMORY_LIMIT_MS = 1000;
/**
 * The line a subagent start ends with under OMC_MEMORY=1, when recall_search is registered. The start cannot tell whether its task got
 * decisions (in auto mode the PreToolUse hook adds none), so the line always names the search. It is plain text, outside the
 * untrusted-data envelope of the decisions.
 */
const SUBAGENT_DECISIONS_HINT = 'Approved decisions are not always in your task prompt; search them with recall_search.';

/**
 * Whether the recall_search tool is registered for this environment: its switch is on, and OMC_DISABLE_TOOLS does not name its group
 * (the same two checks the tool registry makes).
 */
function recallSearchRegistered(env: NodeJS.ProcessEnv): boolean {
  return memorySwitch('recallSearch', env) && !parseDisabledGroups(env.OMC_DISABLE_TOOLS ?? '').has(TOOL_CATEGORIES.RECALL);
}

/**
 * The memory a subagent starts with: the rules. The approved decisions that match its task go into the task prompt instead (the PreToolUse
 * hook), so the start does not repeat them. Null without OMC_MEMORY=1, in which case the memory module is not loaded at all, and when the
 * memory fails or runs past SUBAGENT_MEMORY_LIMIT_MS: the start then goes on without it (fail-open).
 */
export async function subagentMemoryText(input: SubagentStartInput): Promise<string | null> {
  if (!memorySwitch('memory', process.env)) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), SUBAGENT_MEMORY_LIMIT_MS);
  });
  try {
    const rules = import('../memory-context/index.js').then(({ subagentRulesText }) => subagentRulesText({ cwd: input.cwd }));
    return await Promise.race([rules, limit]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Handle SubagentStart hook: the tracker's start, with the subagent's memory and, while recall_search is registered, the decisions hint
 * added to its start context under OMC_MEMORY=1. Without OMC_MEMORY=1 the tracker's output is returned as it is.
 */
export async function handleSubagentStart(
  input: SubagentStartInput,
): Promise<HookOutput> {
  const output = processSubagentStart(input);
  const specific = output.hookSpecificOutput;
  if (specific === undefined || !memorySwitch('memory', process.env)) return output;
  const memory = await subagentMemoryText(input);
  const hint = recallSearchRegistered(process.env) ? SUBAGENT_DECISIONS_HINT : null;
  const added = [memory, hint].filter((part): part is string => !!part).join('\n\n');
  if (added === '') return output;
  return {
    ...output,
    hookSpecificOutput: { ...specific, additionalContext: `${specific.additionalContext ?? ''}\n\n${added}` },
  };
}

/**
 * Handle SubagentStop hook
 */
export async function handleSubagentStop(
  input: SubagentStopInput,
  options: SubagentStopOptions = {},
): Promise<HookOutput> {
  // The list decision comes before processSubagentStop, so a blocked agent is not recorded as completed.
  const blocked = await subagentListBlock(input);
  return blocked ?? processSubagentStop(input, options);
}

/**
 * Clear all tracking state (for testing or cleanup)
 */
export function clearTrackingState(directory: string, sessionId?: string): void {
  const statePath = resolveWritePath(directory, sessionId);
  // A debounced write still queued for this path would bring the cleared state back.
  const pending = pendingWrites.get(statePath);
  if (pending) {
    clearTimeout(pending.timeout);
    pendingWrites.delete(statePath);
  }
  if (existsSync(statePath)) {
    try {
      unlinkSync(statePath);
    } catch (error) {
      console.error("[SubagentTracker] Error clearing state:", error);
    }
  }
}

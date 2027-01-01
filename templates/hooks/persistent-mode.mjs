#!/usr/bin/env node

/**
 * OMC Persistent Mode Hook (Node.js)
 * Minimal continuation enforcer for all OMC modes.
 * Stripped down for reliability — no optional imports, no PRD, no notepad pruning.
 *
 * Supported modes: ralph, autopilot, autoresearch, team
 */

import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  mkdirSync,
  unlinkSync,
  openSync,
  closeSync,
  readSync,
  statSync,
} from "fs";
import { stripLeadingUtf8Bom } from './lib/utf8-bom.mjs';
import { nudgeThreshold, SERIES_WINDOW_MS } from './lib/jev-failure-signature.mjs';
import { endGateShown, evaluateEndGates, settleEndGate, settledBlockOutput } from './lib/end-gates.mjs';
import { createHash } from 'node:crypto';
import { spawnSync } from "child_process";
import { join, dirname, resolve, normalize, sep } from "path";
import { homedir } from "os";
import { fileURLToPath, pathToFileURL } from "url";

hardenWindowsExeSearch();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const SAFE_CONTINUE = { continue: true, suppressOutput: true };
// checkAutoresearch returns this for a terminal mission only under OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1: the lower-priority
// checks (team, OMC Teams) run first, and the release is the fallback. A distinct object, so it is never mistaken for SAFE_CONTINUE.
const AUTORESEARCH_INACTIVE = { continue: true, suppressOutput: true };
const DEFAULT_SAFETY_TIMEOUT_MS = 8500;
const SAFE_EXIT_FLUSH_TIMEOUT_MS = 100;
/** Keep bridge delegation inside the Stop hook's 10s budget. */
/** Shared budget for all bridge delegation attempts inside one Stop event. */
const BRIDGE_DELEGATION_TIMEOUT_MS = 6000;


function getSafetyTimeoutMs() {
  const raw = (process.env.OMC_PERSISTENT_MODE_TIMEOUT_MS || "").trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_SAFETY_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SAFETY_TIMEOUT_MS;
}

function writeSafeContinue(onFlushed) {
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    if (onFlushed) onFlushed();
  };

  try {
    const ok = process.stdout.write(JSON.stringify(SAFE_CONTINUE) + "\n", finish);
    if (!ok) {
      process.stdout.once("drain", finish);
    }
    const timeout = setTimeout(finish, SAFE_EXIT_FLUSH_TIMEOUT_MS);
    if (!onFlushed) timeout.unref?.();
  } catch {
    // If stdout is unavailable, exiting still prevents a wedged Stop hook.
    finish();
  }
}

function shouldSkipPersistentModeHook() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || "")
    .split(",")
    .map((hook) => hook.trim())
    .filter(Boolean);

  return (
    process.env.DISABLE_OMC === "1" ||
    process.env.DISABLE_OMC === "true" ||
    skipHooks.includes("persistent-mode") ||
    skipHooks.includes("stop-continuation")
  );
}

function forceSafeExit(message) {
  try {
    if (message) process.stderr.write(message + "\n");
  } catch {
    // Ignore stderr failures; the JSON decision is what matters.
  }
  writeSafeContinue(() => process.exit(0));
}

// Skip before the runtime imports and the Stop work (stdin wait) so DISABLE_OMC
// and OMC_SKIP_HOOKS exit on the hook's own clock.
if (shouldSkipPersistentModeHook()) {
  writeSafeContinue(() => process.exit(0));
  await new Promise(() => undefined);
}

const safetyTimeout = setTimeout(() => {
  forceSafeExit("[persistent-mode] Safety timeout reached, forcing exit");
}, getSafetyTimeoutMs());

process.on("uncaughtException", (error) => {
  forceSafeExit(`[persistent-mode] Uncaught exception: ${error?.message || error}`);
});

process.on("unhandledRejection", (error) => {
  forceSafeExit(`[persistent-mode] Unhandled rejection: ${error?.message || error}`);
});

const { getClaudeConfigDir } = await import(pathToFileURL(join(__dirname, "lib", "config-dir.mjs")).href);
const { readStdin } = await import(
  pathToFileURL(join(__dirname, "lib", "stdin.mjs")).href
);
const { projectRootOf, resolveOmcStateRoot, resolveSessionStatePathsForHook } = await import(pathToFileURL(join(__dirname, "lib", "state-root.mjs")).href);
const { advanceWorkflowOnStop, isValidWorkflowDescriptor, isValidWorkflowTrackingState, isWorkflowRuntimeSupported, refreshWorkflowBoundaryForCommit, resolveWorkflowStagePrompt, takeWorkflowTranscriptFailure } = await import(pathToFileURL(join(__dirname, "lib", "workflow-profile-runtime.mjs")).href);
const { acquireStateFileLockSync, atomicWriteFileSync, getStateFileLockFailureMessage, isExclusiveStateLockingAvailable, isStateFileLockingSupported, releaseStateFileLockSync, withStateFileLockSync } = await import(pathToFileURL(join(__dirname, "lib", "atomic-write.mjs")).href);

function readJsonFile(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function lockFailureReason(operation) {
  const message = getStateFileLockFailureMessage();
  return `[OMC] ${operation} failed: ${message} Retry the operation after the lock holder exits.`;
}

/**
 * A contended or unverifiable state lock is diagnostic, never a turn blocker.
 * The uncommitted transition is re-derived on the next invocation, so the
 * stage/phase prompt must still reach the agent; surfacing the shortfall on
 * stderr keeps #4016's actionable message without losing that contract.
 */
function reportLockFailure(operation) {
  try {
    console.error(lockFailureReason(operation));
  } catch {
    // Diagnostics never affect control flow.
  }
}

function writeJsonFile(path, data) {
  try {
    atomicWriteFileSync(path, JSON.stringify(data, null, 2));
    return true;
  } catch { return false; }
}

function workflowStopResponse(state) {
  const stage = state?.workflow?.stages?.[state?.pipelineTracking?.currentStageIndex];
  if (!stage) return { decision: "block", reason: "[AUTOPILOT WORKFLOW] All selected stages are complete." };
  const prompt = resolveWorkflowStagePrompt(state, stage);
  return { decision: "block", reason: prompt || "[AUTOPILOT WORKFLOW] workflow_stage_dispatch_failed. Run /cancel and re-invoke the workflow." };
}

function commitWorkflowAdvance(path, advance) {
  const lock = acquireStateFileLockSync(path);
  if (!lock) { reportLockFailure('Autopilot workflow state transition'); return { committed: false, state: readJsonFile(path) }; }
  let result;
  try {
    const current = readJsonFile(path);
    const currentStage = current?.pipelineTracking?.stages?.[advance.expectedStageIndex];
    if (!isValidWorkflowDescriptor(current?.workflow) || !isValidWorkflowTrackingState(current, advance.expectedSessionId) || current.workflowRunId !== advance.expectedWorkflowRunId || current?.pipelineTracking?.trackingRevision !== advance.expectedRevision || current.workflow.profileHash !== advance.expectedProfileHash || current?.session_id !== advance.expectedSessionId || current?.active !== true || current?.pipelineTracking?.currentStageIndex !== advance.expectedStageIndex || currentStage?.id !== advance.expectedStageId || currentStage?.status !== 'active') {
      result = { committed: false, state: current };
    } else if (!refreshWorkflowBoundaryForCommit(advance)) {
      result = { committed: false, state: current };
    } else if (!writeJsonFile(path, advance.updated)) {
      result = { committed: false, state: readJsonFile(path) };
    } else {
      result = { committed: true, state: advance.updated };
    }
  } finally {
    if (!releaseStateFileLockSync(lock)) { reportLockFailure('Autopilot workflow state transition release'); result = { committed: false, state: readJsonFile(path) }; }
  }
  return result;
}

function refreshNamedWorkflowDispatch(path, expected) {
  const lock = acquireStateFileLockSync(path);
  if (!lock) { reportLockFailure('Autopilot workflow state refresh'); return { committed: false, state: readJsonFile(path) }; }
  let result;
  try {
    const current = readJsonFile(path);
    const currentStage = current?.pipelineTracking?.stages?.[expected.stageIndex];
    if (!isValidWorkflowDescriptor(current?.workflow) || !isValidWorkflowTrackingState(current, expected.sessionId)) {
      result = { committed: false, state: current, integrityFailed: true };
    } else if (current?.workflowRunId !== expected.workflowRunId || current?.session_id !== expected.sessionId || current?.workflow?.profileHash !== expected.profileHash || current?.pipelineTracking?.trackingRevision !== expected.trackingRevision || current?.pipelineTracking?.currentStageIndex !== expected.stageIndex || currentStage?.id !== expected.stageId || currentStage?.status !== 'active' || current?.phase !== expected.phase || current?.active !== true) {
      result = { committed: false, state: current };
    } else {
      const now = new Date().toISOString();
      const refreshed = { ...current, last_checked_at: now, updated_at: now };
      result = writeJsonFile(path, refreshed)
        ? { committed: true, state: refreshed }
        : { committed: false, state: readJsonFile(path) };
    }
  } finally {
    if (!releaseStateFileLockSync(lock)) { reportLockFailure('Autopilot workflow state refresh release'); result = { committed: false, state: readJsonFile(path) }; }
  }
  return result;
}

function shouldWriteStateBack(path) {
  return Boolean(path && existsSync(path));
}

/**
 * Path the post-tool-use-failure hook writes for this session (#5148):
 * session-scoped last-tool-error-state.json when a session id is known,
 * otherwise the legacy root last-tool-error.json.
 */
async function resolveToolErrorStatePath(directory, sessionId) {
  const paths = sessionId
    ? await resolveSessionStatePathsForHook(directory, "last-tool-error", sessionId)
    : await resolveSessionStatePathsForHook(directory, "last-tool-error", undefined, { fileName: "last-tool-error.json" });
  return paths.sessionScopedPath ?? paths.legacyPath;
}

/**
 * Read last tool error from the given state file.
 * Returns null if file doesn't exist or error is stale. A failure series (version 2) at the nudge
 * threshold stays readable for the series window; any other error for 60 seconds.
 */
function readLastToolError(errorPath) {
  const toolError = readJsonFile(errorPath);

  if (!toolError || !toolError.timestamp) return null;

  // Check staleness - plain errors older than 60 seconds are ignored, series states older than the series window
  const parsedTime = new Date(toolError.timestamp).getTime();
  if (!Number.isFinite(parsedTime)) {
    return null; // Invalid timestamp = stale
  }
  const age = Date.now() - parsedTime;
  const seriesWindow = toolError.version === 2 && Number(toolError.retry_count) >= nudgeThreshold();
  const maxAgeMs = seriesWindow ? SERIES_WINDOW_MS : 60000;
  if (age > maxAgeMs) return null;

  return toolError;
}

/**
 * Generate retry guidance message for tool errors.
 * After 5+ retries, suggests alternative approaches.
 */
function getToolErrorRetryGuidance(toolError) {
  if (!toolError) return "";

  const retryCount = toolError.retry_count || 1;
  const toolName = toolError.tool_name || "unknown";
  const error = toolError.error || "Unknown error";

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
 * Staleness threshold for mode states (2 hours in milliseconds).
 * States older than this are treated as inactive to prevent stale state
 * from causing the stop hook to malfunction in new sessions.
 */
const STALE_STATE_THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2 hours
const PENDING_ASYNC_STATE_STALE_MS = 24 * 60 * 60 * 1000;
const TEAM_TERMINAL_PHASES = new Set([
  "completed",
  "complete",
  "failed",
  "cancelled",
  "canceled",
  "aborted",
  "terminated",
  "done",
]);
const TEAM_ACTIVE_PHASES = new Set([
  "team-plan",
  "team-prd",
  "team-exec",
  "team-verify",
  "team-fix",
  "planning",
  "executing",
  "verify",
  "verification",
  "fix",
  "fixing",
]);

/**
 * Get hard max iterations for persistent modes.
 * Mirrors src/lib/security-config.ts getSecurityConfig(): default 500;
 * OMC_SECURITY=strict caps at 200 and a config value may only tighten it.
 * Returns 0 for unlimited (only reachable outside strict mode).
 */
function getHardMaxIterations() {
  const raw = readSecurityConfigValue("hardMaxIterations");
  // Mirror sanitizeSecurityOverrides(): only non-negative integers are honored.
  const configValue = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  if (process.env.OMC_SECURITY === "strict") {
    return Math.min(200, typeof configValue === "number" && configValue > 0 ? configValue : 200);
  }
  return typeof configValue === "number" ? configValue : 500;
}

/**
 * Read a single value from the security section of omc config files.
 * Mirrors src/lib/security-config.ts loadSecurityFromConfigFiles(): the first
 * config file with a security section wins.
 */
function readSecurityConfigValue(key) {
  const paths = [
    join(process.cwd(), ".claude", "omc.jsonc"),
    join(getOmcUserConfigDir(), "claude-omc", "config.jsonc"),
  ];
  for (const p of paths) {
    try {
      if (!existsSync(p)) continue;
      const parsed = JSON.parse(stripJsoncComments(readFileSync(p, "utf-8")));
      if (parsed?.security && typeof parsed.security === "object" && !Array.isArray(parsed.security)) {
        return parsed.security[key];
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

// Inlined so the standalone hook stays build-independent
// (mirrors scripts/keyword-detector.mjs and src/utils/jsonc.ts).
function getOmcUserConfigDir() {
  if (process.platform === 'win32') {
    return process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  }
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
}

// autopilot.maxIterations from the config files, or null when no file sets a positive integer or the value is 20 or more (the
// built-in cap of 20 then applies unchanged). The project file (<project root>/.claude/omc.jsonc, the project root of <directory>) wins over the user file, and the
// first file holding a positive integer decides. A file that cannot be read or parsed sets nothing.
function autopilotIterationCap(directory) {
  const paths = [
    join(projectRootOf(directory) ?? directory, ".claude", "omc.jsonc"),
    join(getOmcUserConfigDir(), "claude-omc", "config.jsonc"),
  ];
  for (const p of paths) {
    try {
      if (!existsSync(p)) continue;
      const raw = JSON.parse(stripJsoncComments(readFileSync(p, "utf-8")))?.autopilot?.maxIterations;
      if (Number.isSafeInteger(raw) && raw >= 1) return raw < 20 ? raw : null;
    } catch {
      // unreadable or unparsable: this file sets nothing
    }
  }
  return null;
}

// Mirrors src/utils/jsonc.ts:stripJsoncComments (strips a leading BOM, comments AND trailing commas)
function stripJsoncComments(content) {
  return stripTrailingCommas(stripComments(stripLeadingUtf8Bom(content)));
}


function stripComments(content) {
  let result = '';
  let i = 0;
  while (i < content.length) {
    if (content[i] === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (content[i] === '/' && content[i + 1] === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) i++;
      if (i >= content.length) throw new SyntaxError('Unterminated JSONC block comment');
      i += 2;
      result += ' ';
      continue;
    }
    if (content[i] === '"') {
      result += content[i++];
      while (i < content.length && content[i] !== '"') {
        if (content[i] === '\\') {
          result += content[i++];
          if (i < content.length) result += content[i++];
          continue;
        }
        result += content[i++];
      }
      if (i < content.length) result += content[i++];
      continue;
    }
    result += content[i++];
  }
  return result;
}

// Mirrors src/utils/jsonc.ts:stripTrailingCommas (comma before a closing } or ]).
function stripTrailingCommas(content) {
  let result = '';
  let i = 0;
  while (i < content.length) {
    if (content[i] === '"') {
      result += content[i++];
      while (i < content.length && content[i] !== '"') {
        if (content[i] === '\\') {
          result += content[i++];
          if (i < content.length) result += content[i++];
          continue;
        }
        result += content[i++];
      }
      if (i < content.length) result += content[i++];
      continue;
    }
    if (content[i] === ',') {
      let j = i + 1;
      while (j < content.length && /\s/.test(content[j])) j++;
      if (content[j] === '}' || content[j] === ']') {
        i++;
        continue;
      }
    }
    result += content[i++];
  }
  return result;
}

/**
 * Check if a state is stale based on its timestamps.
 * A state is considered stale if it hasn't been updated recently.
 * We check `last_checked_at`, `updated_at`, and `started_at` - using whichever is more recent.
 */
function isStaleState(state) {
  if (!state) return true;

  const timestamps = [state.last_checked_at, state.updated_at, state.started_at].filter(
    (value) => typeof value === "string" && value.length > 0,
  );
  const mostRecent = timestamps.reduce((max, value) => {
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) && parsed > max ? parsed : max;
  }, 0);

  if (mostRecent === 0) return true; // No valid timestamps

  const age = Date.now() - mostRecent;
  return age > STALE_STATE_THRESHOLD_MS;
}


function parseTimestamp(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function isFreshTimestamp(value, ttlMs = PENDING_ASYNC_STATE_STALE_MS) {
  const parsed = parseTimestamp(value);
  return parsed !== null && Date.now() - parsed <= ttlMs;
}

function hasPendingBackgroundTask(stateDir, sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  const hudPath = safeSessionId
    ? join(stateDir, "sessions", safeSessionId, "hud-state.json")
    : join(stateDir, "hud-state.json");
  const hudState = readJsonFile(hudPath);
  return Boolean(hudState?.backgroundTasks?.some((task) => {
    if (task?.status !== "running") return false;
    return isFreshTimestamp(task.startedAt ?? task.startTime);
  }));
}

function readPendingWakeupStates(stateDir, sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  const dirs = safeSessionId ? [join(stateDir, "sessions", safeSessionId), stateDir] : [stateDir];
  const fileNames = ["scheduled-wakeup-state.json", "schedule-wakeup-state.json", "wakeup-state.json"];
  const states = [];
  for (const dir of dirs) {
    for (const fileName of fileNames) {
      const state = readJsonFile(join(dir, fileName));
      if (state && typeof state === "object") states.push(state);
    }
  }
  return states;
}

function hasPendingScheduledWakeup(stateDir, sessionId) {
  const now = Date.now();
  return readPendingWakeupStates(stateDir, sessionId).some((state) => {
    // A deactivated or non-pending wakeup is not owned async work, whatever its due time says.
    if (state.active === false || state.pending === false) return false;
    const status = typeof state.status === "string" ? state.status.toLowerCase() : "";
    if (["completed", "complete", "cancelled", "canceled", "failed", "expired"].includes(status)) {
      return false;
    }
    const dueAt = parseTimestamp(
      state.due_at ?? state.wakeup_at ?? state.scheduled_for ?? state.deadline_at ?? state.expires_at,
    );
    if (dueAt !== null) return dueAt > now;
    if (state.active === true || state.pending === true) {
      return isFreshTimestamp(state.created_at ?? state.updated_at ?? state.started_at);
    }
    return false;
  });
}

function hasPendingOwnedAsyncWork(stateDir, sessionId) {
  return hasPendingBackgroundTask(stateDir, sessionId) || hasPendingScheduledWakeup(stateDir, sessionId);
}

// `omc team wait` running in the background wakes the leader when the team needs it, so the turn may end.
function waitsOnTeam(data) {
  return Array.isArray(data.background_tasks) && data.background_tasks.some((task) =>
    task?.type === "shell" && task.status === "running" && /\bteam\s+wait\b/.test(String(task.command ?? "")));
}

function normalizeTeamPhase(state) {
  if (!state || typeof state !== "object") return null;

  const rawPhase = state.current_phase ?? state.phase ?? state.stage;
  if (typeof rawPhase !== "string") return null;

  const phase = rawPhase.trim().toLowerCase();
  if (!phase || TEAM_TERMINAL_PHASES.has(phase)) return null;
  return TEAM_ACTIVE_PHASES.has(phase) ? phase : null;
}

function getSafeReinforcementCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

const AWAITING_CONFIRMATION_TTL_MS = 2 * 60 * 1000;

function isAwaitingConfirmation(state) {
  if (!state || state.awaiting_confirmation !== true) {
    return false;
  }

  const setAt =
    state.awaiting_confirmation_set_at ||
    state.started_at ||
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
 * Check if a skill active state is stale based on its per-skill TTL.
 * Unlike mode states (which use the global 2-hour threshold), skill states
 * carry their own stale_ttl_ms value set when the skill was activated.
 */
function isStaleSkillState(state) {
  if (!state) return true;
  if (!state.active) return true;

  const lastChecked = state.last_checked_at
    ? new Date(state.last_checked_at).getTime()
    : 0;
  const startedAt = state.started_at ? new Date(state.started_at).getTime() : 0;
  const mostRecent = Math.max(lastChecked, startedAt);

  if (mostRecent === 0) return true;

  const ttl = state.stale_ttl_ms || 5 * 60 * 1000; // Default 5 min
  const age = Date.now() - mostRecent;
  return age > ttl;
}

/**
 * Check if a cancel signal is in progress for the session.
 * Cancel signals are written by state_clear and expire after 30 seconds.
 * @param {string} stateDir - The .omc/state directory path
 * @param {string} sessionId - Optional session ID
 * @returns {boolean} true if cancel is in progress
 */
function isSessionCancelInProgress(stateDir, sessionId, currentAutopilotPath, cancellationContext) {
  const CANCEL_SIGNAL_TTL_MS = 30000; // 30 seconds
  const CANCEL_SIGNAL_CLOCK_SKEW_MS = 5000;
  let authenticatedAutopilot = null;
  const validateSignal = (signalPath, currentAutopilot) => {
    let active = false;
    const locked = withStateFileLockSync(signalPath, () => {
      const signal = readJsonFile(signalPath);
      if (!signal || typeof signal !== "object" || Array.isArray(signal) || signal.active !== true) return;
      const now = Date.now();
      const requestedAt = typeof signal.requested_at === "string" ? new Date(signal.requested_at).getTime() : NaN;
      const expiresAt = typeof signal.expires_at === "string" ? new Date(signal.expires_at).getTime() : NaN;
      if (!Number.isFinite(requestedAt)) return;
      const isFreshRequest = requestedAt <= now + CANCEL_SIGNAL_CLOCK_SKEW_MS && now - requestedAt <= CANCEL_SIGNAL_TTL_MS;
      if (!currentAutopilot) {
        const effectiveExpiry = Number.isFinite(expiresAt) ? expiresAt : requestedAt + CANCEL_SIGNAL_TTL_MS;
        if (Number.isFinite(effectiveExpiry) && effectiveExpiry <= now && existsSync(signalPath)) unlinkSync(signalPath);
        if (signal.mode === "autopilot" || Object.prototype.hasOwnProperty.call(signal, "target_state_sha256") || Object.prototype.hasOwnProperty.call(signal, "target_workflow_run_id")) return;
        if (isFreshRequest && effectiveExpiry > requestedAt && effectiveExpiry - requestedAt <= CANCEL_SIGNAL_TTL_MS && effectiveExpiry > now) active = true;
        return;
      }
      if (!isFreshRequest) {
        if (Number.isFinite(expiresAt) && expiresAt <= now && existsSync(signalPath)) unlinkSync(signalPath);
        return;
      }
      if (signal.mode !== "autopilot" || typeof signal.source !== "string" || signal.source.length === 0) return;
      if (!Number.isFinite(expiresAt) || expiresAt <= requestedAt || expiresAt - requestedAt > CANCEL_SIGNAL_TTL_MS) return;
      if (expiresAt <= now) {
        if (existsSync(signalPath)) unlinkSync(signalPath);
        return;
      }
      const stateDigest = createHash("sha256").update(JSON.stringify(currentAutopilot)).digest("hex");
      if (typeof signal.target_state_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(signal.target_state_sha256) || signal.target_state_sha256 !== stateDigest) return;
      if (currentAutopilot.workflowRunId && signal.target_workflow_run_id !== currentAutopilot.workflowRunId) return;
      if (!currentAutopilot.workflowRunId && signal.target_workflow_run_id) return;
      active = true;
    }, currentAutopilot !== null);
    return locked.acquired && active;
  };
  const isActiveSignal = (signalPath) => {
    if (!existsSync(signalPath)) return false;
    if (!currentAutopilotPath || !cancellationContext) return validateSignal(signalPath, null);
    // The flock-absent contract lives here rather than inside the lock
    // primitive: with no exclusive backend to fail closed against, this path
    // must not authenticate state through the best-effort fallback lock, while
    // emergency recovery still gets its SQLite-backed exclusive claim.
    const stateLock = isExclusiveStateLockingAvailable()
      ? acquireStateFileLockSync(currentAutopilotPath, 50, true)
      : null;
    if (!stateLock) {
      // A real contender holds the lock only when exclusive acquisition is
      // actually available; without it, fall through to the enforceability check.
      if (isExclusiveStateLockingAvailable()) return false;
      const currentAutopilot = readJsonFile(currentAutopilotPath);
      if (isEnforceableAutopilotCancellationTarget(currentAutopilot, cancellationContext.directory, cancellationContext.isGlobal, cancellationContext.hasValidSessionId, sessionId)) return false;
      return validateSignal(signalPath, null);
    }
    try {
      const currentAutopilot = readJsonFile(currentAutopilotPath);
      if (!isEnforceableAutopilotCancellationTarget(currentAutopilot, cancellationContext.directory, cancellationContext.isGlobal, cancellationContext.hasValidSessionId, sessionId)) return validateSignal(signalPath, null);
      authenticatedAutopilot = currentAutopilot;
      return validateSignal(signalPath, currentAutopilot);
    } finally {
      releaseStateFileLockSync(stateLock);
    }
  };

  const localSignalPath = currentAutopilotPath && join(dirname(currentAutopilotPath), "cancel-signal-state.json");
  if (localSignalPath && isActiveSignal(localSignalPath)) return { active: true, currentAutopilot: authenticatedAutopilot };
  if (sessionId) {
    const sessionSignalPath = join(stateDir, "sessions", sessionId, "cancel-signal-state.json");
    if (sessionSignalPath !== localSignalPath && isActiveSignal(sessionSignalPath)) return { active: true, currentAutopilot: authenticatedAutopilot };
  }
  const legacySignalPath = join(stateDir, "cancel-signal-state.json");
  if (legacySignalPath !== localSignalPath && isActiveSignal(legacySignalPath)) return { active: true, currentAutopilot: authenticatedAutopilot };
  return { active: false, currentAutopilot: authenticatedAutopilot };
}

function hasNamedWorkflowMarkers(state) {
  return Boolean(
    state &&
    typeof state === "object" &&
    ['workflow', 'workflowRunId', 'pipelineTracking'].some((marker) => Object.prototype.hasOwnProperty.call(state, marker)),
  );
}

function hasExactWorkflowKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isWorkflowTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isWorkflowFileIdentity(value) {
  return hasExactWorkflowKeys(value, ["device", "inode", "size", "mtimeNs", "ctimeNs", "contentSha256"]) &&
    [value.device, value.inode, value.size].every((field) => Number.isSafeInteger(field) && field >= 0) &&
    /^\d+$/.test(value.mtimeNs) && /^\d+$/.test(value.ctimeNs) && /^[a-f0-9]{64}$/.test(value.contentSha256);
}


function hasWorkflowBoundaryTopology(value, sessionId) {
  let root;
  try { root = realpathSync(resolve(getClaudeConfigDir(), "projects")); } catch { root = resolve(getClaudeConfigDir(), "projects"); }
  if (!hasExactWorkflowKeys(value, ["transcriptPath", "transcriptRoot", "transcriptBasename", "sessionId", "byteOffset", "fileIdentity"]) ||
    typeof value.transcriptPath !== "string" || value.transcriptRoot !== root || value.transcriptBasename !== `${sessionId}.jsonl` || value.sessionId !== sessionId ||
    !Number.isSafeInteger(value.byteOffset) || value.byteOffset < 0 || !isWorkflowFileIdentity(value.fileIdentity) ||
    value.fileIdentity.size !== value.byteOffset) return false;
  if (resolve(value.transcriptPath) !== value.transcriptPath || !value.transcriptPath.startsWith(root + sep)) return false;
  const relativePath = value.transcriptPath.slice(root.length + sep.length);
  return relativePath.length > 0 && relativePath.split(sep).every((component) => component && component !== "." && component !== "..") &&
    value.transcriptPath.endsWith(`${sep}${sessionId}.jsonl`);
}

function workflowFileIdentityEquals(left, right) {
  return left.device === right.device && left.inode === right.inode && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs && left.contentSha256 === right.contentSha256;
}

function isStructurallyValidNamedWorkflowState(state, sessionId) {
  const workflow = state?.workflow;
  const tracking = state?.pipelineTracking;
  if (!isValidWorkflowDescriptor(workflow) || typeof state?.prompt !== "string" || state.prompt.trim().length === 0 ||
    typeof state?.workflowRunId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(state.workflowRunId) || state?.session_id !== sessionId) return false;
  const terminal = state.active === false && state.phase === "complete";
  const maxIndex = terminal ? workflow.stages.length : workflow.stages.length - 1;
  if (!hasExactWorkflowKeys(tracking, ["stages", "currentStageIndex", "trackingRevision", "activationBoundary", "completionObservations"]) ||
    !Array.isArray(tracking.stages) || !Array.isArray(tracking.completionObservations) || !Number.isSafeInteger(tracking.currentStageIndex) || tracking.currentStageIndex < 0 || tracking.currentStageIndex > maxIndex ||
    !Number.isSafeInteger(tracking.trackingRevision) || tracking.trackingRevision !== tracking.currentStageIndex ||
    (terminal && (tracking.currentStageIndex !== workflow.stages.length || tracking.completionObservations.length !== workflow.stages.length)) ||
    (!terminal && !((state.active === true || state.active === false) && state.phase === workflow.stages[tracking.currentStageIndex])) ||
    tracking.stages.length !== workflow.stages.length || tracking.completionObservations.length !== tracking.currentStageIndex || !hasWorkflowBoundaryTopology(tracking.activationBoundary, sessionId)) return false;
  for (let index = 0; index < tracking.stages.length; index += 1) {
    const stage = tracking.stages[index];
    const status = terminal || index < tracking.currentStageIndex ? "complete" : index === tracking.currentStageIndex ? "active" : "pending";
    const keys = status === "complete" ? ["id", "status", "iterations", "startedAt", "completedAt"] : status === "active" ? ["id", "status", "iterations", "startedAt"] : ["id", "status", "iterations"];
    if (!hasExactWorkflowKeys(stage, keys) || stage.id !== workflow.stages[index] || stage.status !== status || !Number.isSafeInteger(stage.iterations) || stage.iterations < 0 || (stage.startedAt !== undefined && !isWorkflowTimestamp(stage.startedAt)) || (stage.completedAt !== undefined && !isWorkflowTimestamp(stage.completedAt))) return false;
  }
  let previous;
  for (let index = 0; index < tracking.completionObservations.length; index += 1) {
    const observation = tracking.completionObservations[index];
    if (!hasExactWorkflowKeys(observation, ["stageId", "sessionId", "signalId", "lineNumber", "byteOffset", "recordContentSha256", "stableFile", "activationBoundary", "observedAt"]) || observation.stageId !== workflow.stages[index] || observation.sessionId !== sessionId || observation.signalId !== `PIPELINE_${observation.stageId.toUpperCase()}_COMPLETE` || !Number.isSafeInteger(observation.lineNumber) || observation.lineNumber < 0 || !Number.isSafeInteger(observation.byteOffset) || !/^[a-f0-9]{64}$/.test(observation.recordContentSha256) || !isWorkflowTimestamp(observation.observedAt) || !isWorkflowFileIdentity(observation.stableFile) || !hasWorkflowBoundaryTopology(observation.activationBoundary, sessionId) || observation.byteOffset < observation.activationBoundary.byteOffset || observation.byteOffset >= observation.stableFile.size || (previous && (observation.activationBoundary.transcriptPath !== previous.activationBoundary.transcriptPath || observation.activationBoundary.byteOffset !== previous.stableFile.size || !workflowFileIdentityEquals(observation.activationBoundary.fileIdentity, previous.stableFile)))) return false;
    previous = observation;
  }
  const latest = tracking.completionObservations.at(-1);
  return !latest || (tracking.activationBoundary.transcriptPath === latest.activationBoundary.transcriptPath && tracking.activationBoundary.byteOffset === latest.stableFile.size && workflowFileIdentityEquals(tracking.activationBoundary.fileIdentity, latest.stableFile));
}

function isValidNamedWorkflowState(state, sessionId) {
  return isWorkflowRuntimeSupported()
    ? isValidWorkflowDescriptor(state?.workflow) && isValidWorkflowTrackingState(state, sessionId)
    : isStructurallyValidNamedWorkflowState(state, sessionId);
}

// paused_at (written by the autopilot skill before a pause, set to null on resume): a string that Date.parse reads pauses the run.
// Missing, null or unparsable means not paused.
function isAutopilotPaused(state) {
  return typeof state?.paused_at === "string" && !Number.isNaN(Date.parse(state.paused_at));
}

function isEnforceableAutopilotCancellationTarget(state, directory, isGlobal, hasValidSessionId, sessionId) {
  if (!state?.active || isAwaitingConfirmation(state) || (isStaleState(state) && !hasNamedWorkflowMarkers(state))) return false;
  if (!isStateForCurrentProject(state, directory, isGlobal)) return false;
  if (hasValidSessionId ? state.session_id !== sessionId : state.session_id && state.session_id !== sessionId) return false;
  return (state.phase || "unspecified") !== "complete";
}

function isCurrentAutopilotState(state, directory, isGlobal, hasValidSessionId, sessionId) {
  if (!isStateForCurrentProject(state, directory, isGlobal)) return false;
  return hasValidSessionId ? state?.session_id === sessionId : !state?.session_id || state.session_id === sessionId;
}

/**
 * Normalize a path for comparison.
 * Uses path.resolve() + path.normalize() for proper handling of:
 * - Trailing slashes
 * - Path separators (\ vs /)
 * - Relative segments (../, ./)
 * - Case sensitivity on Windows
 */
function normalizePath(p) {
  if (!p) return "";
  // resolve() makes the path absolute, normalize() cleans up separators and relative segments
  let normalized = resolve(p);
  normalized = normalize(normalized);
  // Remove any trailing separators using a single regex that handles both / and \
  normalized = normalized.replace(/[\/\\]+$/, "");
  // On Windows, normalize to lowercase for case-insensitive comparison
  if (process.platform === "win32") {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Check if a state belongs to the current project.
 *
 * For local state files: Accept legacy states without project_path for backward compatibility.
 * For global state files: Require project_path to prevent cross-project leakage.
 *
 * @param state - The state object to check
 * @param currentDirectory - The current working directory
 * @param isGlobalState - Whether this state was loaded from global fallback path
 */
function isStateForCurrentProject(
  state,
  currentDirectory,
  isGlobalState = false,
) {
  if (!state) return true;

  // No project_path in state
  if (!state.project_path) {
    // For global state files, require project_path to prevent cross-project leakage
    if (isGlobalState) {
      return false;
    }
    // For local state files, accept legacy states for backward compatibility
    return true;
  }

  // Compare normalized paths
  return normalizePath(state.project_path) === normalizePath(currentDirectory);
}

/**
 * Read state file from local or global location, tracking the source.
 * Returns { state, path, isGlobal } to track where the state was loaded from.
 */
function readStateFile(stateDir, globalStateDir, filename) {
  const localPath = join(stateDir, filename);
  const globalPath = join(globalStateDir, filename);

  let state = readJsonFile(localPath);
  if (state) return { state, path: localPath, isGlobal: false };

  state = readJsonFile(globalPath);
  if (state) return { state, path: globalPath, isGlobal: true };

  return { state: null, path: localPath, isGlobal: false }; // Default to local for new writes
}

const SESSION_ID_ALLOWLIST = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

function sanitizeSessionId(sessionId) {
  if (!sessionId || typeof sessionId !== "string") return "";
  return SESSION_ID_ALLOWLIST.test(sessionId) ? sessionId : "";
}

function isValidSessionId(sessionId) {
  return typeof sessionId === "string" && SESSION_ID_ALLOWLIST.test(sessionId);
}

/**
 * Read state file with session-scoped path support.
 * If sessionId is provided, prefers the session-scoped path, then scans other
 * session directories and legacy state for matching ownership.
 */

function readStateFileWithSession(stateDir, globalStateDir, filename, sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  if (safeSessionId) {
    const sessionsDir = join(stateDir, "sessions", safeSessionId);
    const sessionPath = join(sessionsDir, filename);
    const state = readJsonFile(sessionPath);
    if (state) {
      return { state, path: sessionPath, isGlobal: false };
    }

    try {
      const allSessionsDir = join(stateDir, "sessions");
      if (existsSync(allSessionsDir)) {
        const dirs = readdirSync(allSessionsDir).filter((dir) => SESSION_ID_ALLOWLIST.test(dir));
        for (const dir of dirs) {
          const candidatePath = join(allSessionsDir, dir, filename);
          const candidateState = readJsonFile(candidatePath);
          if (candidateState && candidateState.session_id === safeSessionId) {
            return { state: candidateState, path: candidatePath, isGlobal: false };
          }
        }
      }
    } catch {
      // ignore scan failures
    }

    const legacyResult = readStateFile(stateDir, globalStateDir, filename);
    if (legacyResult.state && legacyResult.state.session_id === safeSessionId) {
      return legacyResult;
    }

    return { state: null, path: sessionPath, isGlobal: false };
  }

  return readStateFile(stateDir, globalStateDir, filename);
}

// The autoresearch state a Stop acts on, with the file it was loaded from so writes go back to that file. The runtime also
// writes unbound shared state, so the legacy file is read when this session has no file of its own.
async function loadAutoresearchState(directory, sessionId) {
  const { sessionScopedPath, legacyPath } = await resolveSessionStatePathsForHook(directory, "autoresearch", sessionId);
  function readOwnedState(path) {
    const state = readJsonFile(path);
    const owner = state?._meta?.sessionId || state?.session_id;
    return sessionId && owner && owner !== sessionId ? null : state;
  }

  const scoped = sessionScopedPath && readOwnedState(sessionScopedPath);
  const state = scoped || readOwnedState(legacyPath);
  return { state, path: scoped ? sessionScopedPath : legacyPath, legacyPath };
}

// A mission is stale only when it carries timestamps and they are old. Mirrors checkAutoresearch in src/hooks/persistent-mode/index.ts.
function isStaleAutoresearch(state) {
  const hasTimestamps = [state.updated_at, state.started_at].some(value => typeof value === "string" && value.length > 0);
  return hasTimestamps && isStaleState(state);
}

// complete and canceled are terminal only with OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1, as in src/hooks/persistent-mode.
function isTerminalAutoresearchPhase(state) {
  const phase = typeof state.current_phase === "string" ? state.current_phase.trim().toLowerCase() : "";
  const inactiveFallthrough = process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH === "1";
  return ["completed", "failed", "stopped", "cancelled"].includes(phase) || (inactiveFallthrough && ["complete", "canceled"].includes(phase));
}

function autoresearchDeadline(state) {
  let deadline = parseTimestamp(state.deadline_at);
  const started = parseTimestamp(state.started_at);
  if (deadline === null && started !== null && Number.isFinite(state.max_runtime_ms)) {
    deadline = started + state.max_runtime_ms;
  }
  return deadline;
}

// Stamps last_checked_at on the file a live mission was loaded from, so isStaleState() keeps it while the loop runs. The
// write is best-effort: a failed or skipped write never changes the Stop answer or its output.
function stampAutoresearchHeartbeat(path, loaded) {
  try {
    withStateFileLockSync(path, () => {
      if (JSON.stringify(readJsonFile(path)) !== JSON.stringify(loaded)) return;
      writeJsonFile(path, { ...loaded, last_checked_at: new Date().toISOString() });
    });
  } catch {
    // Best-effort: the Stop answer does not depend on the heartbeat.
  }
}

// Before a Stop releases for pending owned async work, keep a live mission's heartbeat fresh. Another session's state, a
// stale, expired or terminal mission and a fresh cancel signal are left alone.
async function refreshAutoresearchHeartbeat(directory, sessionId) {
  try {
    const { state, path, legacyPath } = await loadAutoresearchState(directory, sessionId);
    if (!state?.active || (sessionId && state.session_id && state.session_id !== sessionId)) return;
    if (isStaleAutoresearch(state) || isTerminalAutoresearchPhase(state)) return;
    const deadline = autoresearchDeadline(state);
    if (deadline !== null && Date.now() >= deadline) return;
    if (isSessionCancelInProgress(dirname(legacyPath), sessionId).active) return;
    stampAutoresearchHeartbeat(path, state);
  } catch {
    // Best-effort: the release does not depend on the heartbeat.
  }
}

// The team-wait release keeps this session's live modes fresh, so a wait longer than STALE_STATE_THRESHOLD_MS does not leave the
// leader with a state isStaleState() ends. A state is stamped only when it is active, not stale, not terminal, of this session and
// this project, and no cancel signal is in progress. Counters are untouched; a failed write never changes the Stop answer.
function refreshTeamWaitHeartbeats(directory, stateDir, globalStateDir, sessionId, hasValidSessionId) {
  try {
    const autopilot = readStateFileWithSession(stateDir, globalStateDir, "autopilot-state.json", sessionId);
    if (isSessionCancelInProgress(stateDir, sessionId, autopilot.path, { directory, isGlobal: autopilot.isGlobal, hasValidSessionId }).active) return;
    const liveChecks = {
      "ralph-state.json": () => true,
      "autopilot-state.json": () => true,
      "team-state.json": (state) => normalizeTeamPhase(state) !== null,
    };
    for (const [file, isLive] of Object.entries(liveChecks)) {
      const { state, path, isGlobal } = readStateFileWithSession(stateDir, globalStateDir, file, sessionId);
      if (state?.active !== true || isStaleState(state) || !isLive(state)) continue;
      if (!isStateForCurrentProject(state, directory, isGlobal)) continue;
      const sessionMatches = hasValidSessionId ? state.session_id === sessionId : !state.session_id || state.session_id === sessionId;
      if (sessionMatches) stampAutoresearchHeartbeat(path, state);
    }
  } catch {
    // Best-effort: the release does not depend on the heartbeat.
  }
}

// The cancel prompts, user aborts and rate limits that release a mission before it continues or expires, as in checkPersistentModes.
function isAutoresearchBypassStop(data) {
  const prompt = typeof data.prompt === "string" ? data.prompt.trim() : "";
  const reasons = stopReasonValues(data, false);
  const cancelReasons = stopReasonValues(data, true);
  const pausePatterns = [
    "user_cancel", "user_interrupt", "ctrl_c", "manual_stop",
    "rate_limit", "ratelimit", "too_many_requests", "429",
    "quota_exceeded", "quota_limit", "quota_exhausted", "request_limit", "api_limit",
    "overloaded", "capacity",
  ];
  const skill = (data.tool_input ?? data.toolInput)?.skill;
  return (
    /^\/(?:oh-my-claudecode:)?cancel(?:\s+--force(?:\s+--all)?|\s+--all(?:\s+--force)?)?$/i.test(prompt) ||
    /^(?:cancelomc|stopomc)$/i.test(prompt) ||
    cancelReasons.some(reason => /^(?:abort|aborted|cancel|cancelled|canceled|cancel_force|force_cancel)$/.test(reason)) ||
    reasons.some(reason => pausePatterns.some(pattern => reason.includes(pattern))) ||
    (/skill/i.test(data.tool_name ?? data.toolName) && typeof skill === "string" && /:cancel$/i.test(skill))
  );
}

// Mirror checkAutoresearch in src/hooks/persistent-mode/index.ts. The runtime
// also writes unbound shared state, so expire the file we actually loaded.
async function checkAutoresearch(directory, sessionId, data) {
  const { state, path, legacyPath } = await loadAutoresearchState(directory, sessionId);
  if (!state?.active || (sessionId && state.session_id && state.session_id !== sessionId)) return null;
  if (isStaleAutoresearch(state)) return null;

  // Match the cancellation, user-abort and rate-limit bypasses in
  // checkPersistentModes before continuing or expiring the mission.
  if (isAutoresearchBypassStop(data)) return SAFE_CONTINUE;

  const inactiveFallthrough = process.env.OMC_STOP_GATE_INACTIVE_FALLTHROUGH === "1";
  if (isTerminalAutoresearchPhase(state)) return inactiveFallthrough ? AUTORESEARCH_INACTIVE : SAFE_CONTINUE;

  const deadline = autoresearchDeadline(state);
  const now = Date.now();
  const expired = deadline !== null && now >= deadline;
  if (data.stop_hook_active === true) {
    // Re-entry skips the normal cancellation check and must never re-block. A live run keeps its heartbeat.
    const cancelled = isSessionCancelInProgress(dirname(legacyPath), sessionId).active;
    if (!expired && !cancelled) stampAutoresearchHeartbeat(path, state);
    if (!expired || cancelled) return SAFE_CONTINUE;
  }
  if (expired) {
    const locked = withStateFileLockSync(path, () => {
      if (JSON.stringify(readJsonFile(path)) !== JSON.stringify(state)) return;
      return writeJsonFile(path, {
        ...state,
        active: false,
        current_phase: "stopped",
        completed_at: new Date(now).toISOString(),
        stop_reason: "max-runtime ceiling reached",
      });
    });
    if (!locked.acquired) reportLockFailure("Autoresearch stop");
    else if (locked.value === false) console.error("[OMC] Failed to persist stopped Autoresearch state.");
    return inactiveFallthrough ? AUTORESEARCH_INACTIVE : SAFE_CONTINUE;
  }

  stampAutoresearchHeartbeat(path, state);
  return autoresearchContinuation(state, deadline, now);
}

// The continuation block of a live mission. Mirrors the block of checkAutoresearch in src/hooks/persistent-mode/index.ts.
function autoresearchContinuation(state, deadline, now) {
  const mission = typeof state.mission_slug === "string" && state.mission_slug ? state.mission_slug : "unknown-mission";
  const remaining = deadline === null ? "unknown" : `${Math.ceil((deadline - now) / 1000)}s`;
  const fixed = `<autoresearch-continuation>

[AUTORESEARCH - STATEFUL MISSION ACTIVE]
Mission: ${mission}
The autoresearch loop is still active and should continue iterating.
Do not stop just because the latest evaluation did not pass.
Strict stop boundary: explicit max-runtime ceiling.
`;
  return {
    decision: "block",
    reason: `${fixed}Remaining runtime: ${remaining}

</autoresearch-continuation>

---
`,
  };
}

// OMC_AUTORESEARCH_LOOP=1 only. A re-entrant Stop (stop_hook_active) of a live mission returns the continuation again, at most
// AUTORESEARCH_LOOP_MAX_BLOCKS times per mission iteration; the count is kept in autoresearch-loop.json beside this session's state.
// Every doubt releases the Stop: no valid session, no known future deadline, a cancel signal, an active Ralph, autopilot or
// ultragoal, a counter that cannot be read or written.
const AUTORESEARCH_LOOP_MAX_BLOCKS = 3;

function isAutoresearchLoopCounter(counter) {
  return counter !== null && typeof counter === "object" && !Array.isArray(counter)
    && typeof counter.mission_slug === "string"
    && (counter.started_at === null || typeof counter.started_at === "string")
    && Number.isInteger(counter.iteration)
    && Number.isInteger(counter.blocks) && counter.blocks >= 0;
}

async function autoresearchLoopBlock(directory, sessionId, data, stateDir, globalStateDir) {
  if (process.env.OMC_AUTORESEARCH_LOOP !== "1" || !sessionId) return null;
  try {
    const { state, legacyPath } = await loadAutoresearchState(directory, sessionId);
    if (!state?.active || (state.session_id && state.session_id !== sessionId)) return null;
    if (isStaleAutoresearch(state) || isTerminalAutoresearchPhase(state) || isAutoresearchBypassStop(data)) return null;
    const deadline = autoresearchDeadline(state);
    const now = Date.now();
    if (deadline === null || now >= deadline) return null;
    if (isSessionCancelInProgress(dirname(legacyPath), sessionId).active) return null;
    for (const file of ["ralph-state.json", "autopilot-state.json", "ultragoal-state.json"]) {
      if (readStateFileWithSession(stateDir, globalStateDir, file, sessionId).state?.active === true) return null;
    }

    const iteration = state.iteration ?? 0;
    if (!Number.isInteger(iteration)) return null;
    const key = {
      mission_slug: typeof state.mission_slug === "string" && state.mission_slug ? state.mission_slug : "unknown-mission",
      started_at: typeof state.started_at === "string" ? state.started_at : null,
      iteration,
    };
    const { sessionScopedPath } = await resolveSessionStatePathsForHook(directory, "autoresearch", sessionId);
    if (!sessionScopedPath) return null;
    const counterPath = join(dirname(sessionScopedPath), "autoresearch-loop.json");
    const locked = withStateFileLockSync(counterPath, () => {
      const exists = existsSync(counterPath);
      const counter = exists ? readJsonFile(counterPath) : null;
      if (exists && !isAutoresearchLoopCounter(counter)) return false;
      const sameKey = counter !== null && counter.mission_slug === key.mission_slug
        && counter.started_at === key.started_at && counter.iteration === key.iteration;
      const blocks = sameKey ? counter.blocks : 0;
      if (blocks >= AUTORESEARCH_LOOP_MAX_BLOCKS) return false;
      return writeJsonFile(counterPath, { ...key, blocks: blocks + 1 });
    });
    if (!locked.acquired) {
      reportLockFailure("Autoresearch loop");
      return null;
    }
    if (locked.value !== true) return null;
    return autoresearchContinuation(state, deadline, now);
  } catch {
    return null;
  }
}

const WORKFLOW_SLOT_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

function isWorkflowSlotTombstonedForMode(stateDir, mode, sessionId) {
  const safeSessionId = sanitizeSessionId(sessionId);
  const ledgerPath = safeSessionId
    ? join(stateDir, "sessions", safeSessionId, "skill-active-state.json")
    : join(stateDir, "skill-active-state.json");
  const ledger = readJsonFile(ledgerPath);
  const slot = ledger?.active_skills?.[mode];
  if (!slot || typeof slot !== "object") return false;
  if (typeof slot.completed_at !== "string" || !slot.completed_at) return false;
  const completedAt = new Date(slot.completed_at).getTime();
  if (!Number.isFinite(completedAt)) return true;
  return Date.now() - completedAt < WORKFLOW_SLOT_TOMBSTONE_TTL_MS;
}

function isAuthoritativeModeActive(stateDir, mode, loaded, sessionId) {
  const state = loaded?.state;
  if (!state?.active) return false;
  if (isWorkflowSlotTombstonedForMode(stateDir, mode, sessionId)) return false;
  const safeSessionId = sanitizeSessionId(sessionId);
  if (safeSessionId && state.session_id && state.session_id !== safeSessionId) return false;
  return true;
}

/**
 * Whether the Ralph loop of the session is released because its autopilot parent is paused. Needs a Ralph slot in the ledger; a
 * slot with no recorded parent (parent_skill null or absent) is taken as a child of the autopilot. The loop is released only if it
 * started no later than the pause: a `/ralph` run after the pause is a new loop. The start is the later readable time of the ledger
 * slot and of the loop state, since a restarted `/ralph` keeps the old slot time. Without a readable start the loop is not released.
 */
function isRalphReleasedWithPausedAutopilot(stateDir, sessionId, autopilotState, ralphState) {
  const safeSessionId = sanitizeSessionId(sessionId);
  const ledgerPath = safeSessionId
    ? join(stateDir, "sessions", safeSessionId, "skill-active-state.json")
    : join(stateDir, "skill-active-state.json");
  const slot = readJsonFile(ledgerPath)?.active_skills?.ralph;
  if (!slot || typeof slot !== "object" || slot.completed_at) return false;
  const parent = typeof slot.parent_skill === "string"
    ? slot.parent_skill.toLowerCase().replace(/^oh-my-claudecode:/, "")
    : "autopilot";
  if (parent !== "autopilot") return false;
  const pausedAt = parseTimestamp(autopilotState?.paused_at);
  if (pausedAt === null) return false;
  const starts = [parseTimestamp(slot.started_at), parseTimestamp(ralphState?.started_at)].filter((value) => value !== null);
  return starts.length > 0 && Math.max(...starts) <= pausedAt;
}


function getActiveSubagentCount(trackingPath) {
  try {
    const tracking = readJsonFile(trackingPath);
    if (!tracking || !Array.isArray(tracking.agents)) {
      return 0;
    }
    return tracking.agents.filter((agent) => agent?.status === "running").length;
  } catch {
    return 0;
  }
}



/**
 * Detect if stop was triggered by context-limit related reasons.
 * When context is exhausted, Claude Code needs to stop so it can compact.
 * Blocking these stops causes a deadlock: can't compact because can't stop,
 * can't continue because context is full.
 *
 * See: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/213
 */
function isContextLimitStop(data) {
  const contextPatterns = [
    "context_limit",
    "context_window",
    "context_exceeded",
    "context_full",
    "max_context",
    "token_limit",
    "max_tokens",
    "conversation_too_long",
    "input_too_long",
  ];

  const reasons = stopReasonFieldsStrict()
    ? stopReasonValues(data, true)
    : [
      legacyStopReason(data.stop_reason, data.stopReason),
      legacyStopReason(data.end_turn_reason, data.endTurnReason),
    ].filter((value) => value !== "");
  return reasons.some((reason) => contextPatterns.some((p) => reason.includes(p)));
}

const CRITICAL_CONTEXT_STOP_PERCENT = 95;

function estimateContextPercent(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return 0;
  let fd = -1;
  try {
    const size = statSync(transcriptPath).size;
    if (size === 0) return 0;

    // Read only the last 4KB to avoid OOM on large transcripts (10-100MB)
    const readSize = Math.min(4096, size);
    const buf = Buffer.alloc(readSize);
    fd = openSync(transcriptPath, "r");
    readSync(fd, buf, 0, readSize, size - readSize);
    closeSync(fd);
    fd = -1;

    const content = buf.toString("utf-8");
    const windowMatch = content.match(/"context_window"\s{0,5}:\s{0,5}(\d+)/g);
    const inputMatch = content.match(/"input_tokens"\s{0,5}:\s{0,5}(\d+)/g);
    if (!windowMatch || !inputMatch) return 0;

    const lastWindow = parseInt(windowMatch[windowMatch.length - 1].match(/(\d+)/)[1], 10);
    const lastInput = parseInt(inputMatch[inputMatch.length - 1].match(/(\d+)/)[1], 10);
    if (!Number.isFinite(lastWindow) || lastWindow <= 0 || !Number.isFinite(lastInput)) return 0;
    return Math.round((lastInput / lastWindow) * 100);
  } catch {
    if (fd !== -1) try { closeSync(fd); } catch { /* best-effort */ }
    return 0;
  }
}

/**
 * OMC_TODO_STOP_REASON_FIELDS=1 switches the stop-reason matching to the normalised fields of src/hooks/todo-continuation:
 * hyphens and spaces become underscores. Unset, the matching is the one of dev: lowercased, and the fields that dev reads for
 * each check. Same helpers as scripts/lib/stop-reasons.mjs.
 */
function stopReasonFieldsStrict() {
  return process.env.OMC_TODO_STOP_REASON_FIELDS === "1";
}

function normalizeStopReason(value) {
  return value.toLowerCase().replace(/[\s-]+/g, "_");
}

/**
 * The populated stop-reason fields as text: a non-empty string, or a number read as text. Any other value counts as unset, so an
 * empty field does not hide a populated one and a numeric status does not throw.
 */
function populatedStopReasonFields(...values) {
  return values
    .map((value) => (typeof value === "number" ? String(value) : value))
    .filter((value) => typeof value === "string" && value.trim().length > 0);
}

/**
 * Default matching of one pair of fields: the first populated one, lowercased, or "" when neither is populated. For
 * `{ stop_reason: 401, stopReason: "cancel" }` this is "401", so the stopReason behind a populated stop_reason is not read.
 */
function legacyStopReason(...values) {
  const populated = populatedStopReasonFields(...values);
  return populated.length > 0 ? populated[0].toLowerCase() : "";
}

/**
 * The stop-reason values that the matching checks read. Unset: the first populated field of the stop_reason/stopReason pair and
 * of the end_turn_reason/endTurnReason pair, lowercased. Strict: every field, normalised, and the generic reason field when
 * includeGenericReason is set.
 */
function stopReasonValues(data, includeGenericReason = false) {
  if (!stopReasonFieldsStrict()) {
    return [
      legacyStopReason(data.stop_reason, data.stopReason),
      legacyStopReason(data.end_turn_reason, data.endTurnReason),
    ].filter((value) => value !== "");
  }
  return populatedStopReasonFields(
    data.stop_reason,
    data.stopReason,
    data.end_turn_reason,
    data.endTurnReason,
    ...(includeGenericReason ? [data.reason] : []),
  ).map(normalizeStopReason);
}

/**
 * Detect if stop was triggered by user abort (Ctrl+C, cancel button, etc.)
 */
function isUserAbort(data) {
  if (data.user_requested || data.userRequested) return true;

  // Exact-match patterns: short generic words that cause false positives with .includes()
  const exactPatterns = ["aborted", "abort", "cancel", "interrupt"];
  // Substring patterns: compound words safe for .includes() matching
  const substringPatterns = [
    "user_cancel",
    "user_interrupt",
    "ctrl_c",
    "manual_stop",
  ];
  const matchesAbort = (reason) =>
    exactPatterns.some((p) => reason === p) ||
    substringPatterns.some((p) => reason.includes(p));

  if (stopReasonFieldsStrict()) {
    return stopReasonValues(data, true).some(matchesAbort);
  }
  return matchesAbort(legacyStopReason(data.stop_reason, data.stopReason));
}

const AUTHENTICATION_ERROR_PATTERNS = [
  "authentication_error",
  "authentication_failed",
  "auth_error",
  "unauthorized",
  "unauthorised",
  "401",
  "403",
  "forbidden",
  "invalid_token",
  "token_invalid",
  "token_expired",
  "expired_token",
  "oauth_expired",
  "oauth_token_expired",
  "invalid_grant",
  "insufficient_scope",
];

function isAuthenticationError(data) {
  return stopReasonValues(data, false).some((value) =>
    AUTHENTICATION_ERROR_PATTERNS.some((pattern) => value.includes(pattern)),
  );
}

function isScheduledWakeupStop(data) {
  const stopPatterns = [
    "schedulewakeup",
    "schedule_wakeup",
    "scheduled_wakeup",
    "scheduled_task",
    "scheduled_resume",
    "loop_resume",
    "loop_wakeup",
  ];

  const toolName = String(data.tool_name || data.toolName || "").toLowerCase().replace(/[\s-]+/g, "_");
  if (stopPatterns.some((pattern) => toolName.includes(pattern))) {
    return true;
  }

  const reasons = [
    data.stop_reason,
    data.stopReason,
    data.end_turn_reason,
    data.endTurnReason,
    data.reason,
  ]
    .filter((value) => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.toLowerCase().replace(/[\s-]+/g, "_"));

  return reasons.some((reason) => stopPatterns.some((pattern) => reason.includes(pattern)));
}

const PRD_FILENAME = "prd.json";

/**
 * Same PRD lookup order as findPrdPath() in src/hooks/ralph/prd.ts:
 * session-scoped first, then the project root, then .omc/, then .omc/state/.
 * Deriving the path from the Ralph state file alone misses every PRD that
 * lives at one of the project-level locations.
 */
async function resolvePrdPath(stateDir, omcRoot, directory, sessionId) {
  const candidates = [];
  if (sessionId) {
    const { sessionScopedPath } = await resolveSessionStatePathsForHook(
      directory,
      "ralph",
      sessionId,
      { fileName: PRD_FILENAME },
    );
    if (sessionScopedPath) candidates.push(sessionScopedPath);
  }
  if (directory) {
    candidates.push(join(directory, PRD_FILENAME));
  }
  candidates.push(join(omcRoot, PRD_FILENAME));
  candidates.push(join(stateDir, PRD_FILENAME));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Rebuild amendment entries in normalizeCriterionAmendment()'s canonical field
 * order before hashing. Hashing the raw JSON would make the digest depend on
 * the key order a writer happened to use, so a PRD the loader accepts could
 * look like a different revision here.
 */
function canonicalAmendments(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((amendment) => ({
    kind: amendment?.kind,
    original: amendment?.original,
    replacement: amendment?.kind === "replaced" ? amendment?.replacement : undefined,
    reason: amendment?.reason,
    evidence: amendment?.evidence,
    authority: amendment?.authority,
    timestamp: amendment?.timestamp,
  }));
}

function governingCriteriaRevisionOf(story) {
  const acceptanceCriteria = Array.isArray(story?.acceptanceCriteria) ? story.acceptanceCriteria : [];
  const criterionAmendments = canonicalAmendments(story?.criterionAmendments);
  return `sha256:${createHash("sha256")
    .update(JSON.stringify({ acceptanceCriteria, criterionAmendments }))
    .digest("hex")}`;
}

/**
 * True when a story carries a completion claim that still needs reviewer
 * sign-off.
 *
 * The skill tells the agent never to write `architectVerified` itself
 * (skills/ralph/SKILL.md, Step 5) — approval binds it separately. That binding
 * lives in the full persistent-mode implementation, which this standalone
 * script does not contain, so a story that passed stays unverified forever
 * unless we hand the stop event to the bridge.
 */
function storyNeedsReviewerSignoff(story) {
  if (!story || story.passes !== true) {
    return false;
  }
  // Mirror normalizeStory()'s revision binding on both sides:
  // - `passes: true` without the matching completionCriteriaRevision is not a
  //   completion claim, and
  // - `architectVerified: true` without the matching
  //   architectVerificationCriteriaRevision is an approval for an older
  //   revision, i.e. still unverified.
  // Delegating for either would spawn the bridge on every Stop of a
  // hand-edited PRD; the bridge reaches the same conclusion, so skipping is
  // not a loss.
  const governingCriteriaRevision = governingCriteriaRevisionOf(story);
  if (story.completionCriteriaRevision !== governingCriteriaRevision) {
    return false;
  }
  return !(
    story.architectVerified === true
    && story.architectVerificationCriteriaRevision === governingCriteriaRevision
  );
}

function hasPendingArchitectVerification(prd) {
  const stories = Array.isArray(prd?.userStories) ? prd.userStories : [];
  return stories.some(storyNeedsReviewerSignoff);
}

/**
 * A pending verification request also needs the bridge. Once the last story is
 * signed off, checkRalphLoop() starts a run-level (completion) request, and no
 * story is left in the passes-but-unverified state the predicate above watches.
 *
 * The path comes from the canonical resolver so this agrees with what
 * readVerificationState() reads. With a session id that means the
 * session-scoped file only: falling back to the unscoped legacy file would
 * delegate for a request the bridge deliberately does not read.
 */
async function readPendingVerificationRequest(directory, omcRoot, sessionId) {
  if (sessionId) {
    try {
      const { sessionScopedPath } = await resolveSessionStatePathsForHook(
        directory,
        "ralph-verification",
        sessionId,
      );
      const state = sessionScopedPath ? readJsonFile(sessionScopedPath) : null;
      return state && state.pending === true ? state : null;
    } catch {
      return null;
    }
  }

  const state = readJsonFile(join(omcRoot, "ralph-verification.json"));
  return state && state.pending === true ? state : null;
}

/**
 * Everything the delegation predicates need for one Stop event.
 *
 * The request identity is what lets the re-entrant path tell "the bridge
 * produced new work" apart from "the bridge re-emitted the request that is
 * already pending": a fresh request carries a new id, and a rejection keeps
 * the id but advances verification_attempts.
 */
async function reviewerWorkState({ directory, sessionId, omcRoot, stateDir }) {
  const request = await readPendingVerificationRequest(directory, omcRoot, sessionId);
  if (request) {
    return {
      pending: true,
      requestId: request.request_id,
      attempts: request.verification_attempts,
      storyId: request.story_id,
    };
  }
  const prdPath = await resolvePrdPath(stateDir, omcRoot, directory, sessionId);
  const prd = prdPath ? readJsonFile(prdPath) : null;
  return { pending: hasPendingArchitectVerification(prd) };
}

function reviewerWorkKey(work) {
  if (!work.pending) return "none";
  return `pending:${work.requestId ?? ""}:${work.attempts ?? ""}:${work.storyId ?? ""}`;
}

/**
 * Translate the bridge's hook output into the Stop-hook protocol.
 *
 * createHookOutput() returns `{ continue, message }`, while Stop needs
 * `{ decision: "block", reason }` to keep the agent running with a prompt.
 * Passing `continue: false` through unchanged stops the agent silently and
 * drops the reviewer prompt.
 */
function adaptBridgeOutput(stdout) {
  const trimmed = (stdout || "").trim();
  if (!trimmed) return null;

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  if (typeof parsed.decision === "string" && parsed.decision) {
    return parsed;
  }
  // createHookOutput() pairs `continue: true` with the loop-complete notice, so
  // an allow-stop may carry a message. Honouring `continue` before the message
  // keeps that notice from being converted into one more forced turn.
  if (parsed.continue === true) {
    return { continue: true, suppressOutput: true };
  }
  if (typeof parsed.message === "string" && parsed.message.trim()) {
    return { decision: "block", reason: parsed.message };
  }
  return null;
}

/**
 * Run the full persistent-mode implementation (bridge) for one stop event.
 * Returns a Stop-hook response, or null so the caller can fall back to the
 * plain continuation path — a missing or broken bridge must never wedge the
 * loop.
 */
function delegateToBridge(input) {
  const candidates = [];
  const bundled = join(__dirname, "..", "bridge", "cli.cjs");
  if (existsSync(bundled)) {
    candidates.push({ command: process.execPath, args: [bundled, "--hook=persistent-mode"] });
  }
  // Standalone installs copy this script to ~/.claude/hooks/, where the bundled
  // bridge is not reachable; the npm bin shim is. On Windows that shim is
  // `omc-cli.cmd`, which spawnSync cannot execute without an interpreter, so
  // route it through the command processor.
  if (process.platform === "win32") {
    candidates.push({
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", "omc-cli", "--hook=persistent-mode"],
    });
  } else {
    candidates.push({ command: "omc-cli", args: ["--hook=persistent-mode"] });
  }

  // One shared deadline. hooks.json allows 10s for this script and the run.cjs
  // supervisor 9.5s, so a second candidate must not get a fresh budget; a
  // synchronous spawn also blocks this script's own watchdog.
  const deadline = Date.now() + BRIDGE_DELEGATION_TIMEOUT_MS;
  const failures = [];

  for (const { command, args } of candidates) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      failures.push("deadline");
      break;
    }
    try {
      const result = spawnSync(command, args, {
        input: JSON.stringify(input),
        encoding: "utf-8",
        timeout: remaining,
        env: {
          ...process.env,
          // The bridge is also the interactive CLI. Without this it parses
          // argv as a user command and refuses to run inside a [CC] session.
          OMC_CLI_SKIP_PARSE: "1",
        },
      });
      if (result.status !== 0) {
        failures.push(String(result.status ?? result.signal ?? result.error?.code ?? "no exit status"));
        continue;
      }
      const adapted = adaptBridgeOutput(result.stdout);
      if (adapted) return adapted;
      failures.push("no usable output");
    } catch {
      failures.push("spawn threw");
      continue;
    }
  }
  const reason = failures.join(", ") || "no candidate ran";
  console.error(`[omc persistent-mode] bridge delegation failed (${reason}); reviewer gate skipped`);
  return null;
}

// The open question of a worker that this Stop has not shown yet. Set once the modes may decide the Stop.
let teamQuestion = null;
function withTeamQuestion(output) {
  if (!teamQuestion || (output?.decision !== "block" && output?.continue !== true)) return output;
  const { text, commit } = teamQuestion;
  teamQuestion = null;
  if (!commit()) return output;
  if (output.decision === "block") return { ...output, reason: [output.reason, text].filter(Boolean).join("\n\n") };
  return { decision: "block", reason: text, ...(output.systemMessage ? { systemMessage: output.systemMessage } : {}) };
}

async function main() {
  try {
    if (shouldSkipPersistentModeHook()) {
      writeSafeContinue();
      return;
    }

    const input = await readStdin();
    let data = {};
    try {
      data = JSON.parse(input);
    } catch {
      // Invalid JSON - allow stop to prevent hanging
      writeSafeContinue();
      return;
    }

    const directory = data.cwd || data.directory || process.cwd();
    const sessionIdRaw = data.sessionId || data.session_id || data.sessionid || "";
    const sessionId = sanitizeSessionId(sessionIdRaw);
    const hasValidSessionId = isValidSessionId(sessionIdRaw);
    const omcRoot = await resolveOmcStateRoot(directory);
    const stateDir = join(omcRoot, "state");
    const globalStateDir = join(homedir(), ".omc", "state");
    const stateSessionId = hasValidSessionId ? sessionId : undefined;
    const toolErrorPath = await resolveToolErrorStatePath(directory, stateSessionId);
    const { readPath: subagentTrackingPath } = await resolveSessionStatePathsForHook(directory, "subagent-tracking", stateSessionId);

    // CRITICAL: Never block context-limit stops.
    // Blocking these causes a deadlock where Claude Code cannot compact.
    // See: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/213
    if (isContextLimitStop(data)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }
    if (estimateContextPercent(data.transcript_path || data.transcriptPath || "") >= CRITICAL_CONTEXT_STOP_PERCENT) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    // Respect user abort (Ctrl+C, cancel)
    if (isUserAbort(data)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    // Never block auth failures (401/403/expired OAuth): allow re-auth flow.
    if (isAuthenticationError(data)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    if (isScheduledWakeupStop(data)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    // The team question of this Stop (scripts/lib/stalled-waiters.mjs). A failed load or read releases the Stop.
    let question = null;
    try {
      const { teamQuestionStopReminder } = await import(pathToFileURL(join(__dirname, 'lib', 'stalled-waiters.mjs')).href);
      question = teamQuestionStopReminder(data, omcRoot, sessionId, sessionIdRaw);
    } catch { /* never breaks the Stop */ }

    if (hasPendingOwnedAsyncWork(stateDir, sessionId)) {
      await refreshAutoresearchHeartbeat(directory, stateSessionId);
      if (question?.commit()) { console.log(JSON.stringify({ decision: "block", reason: question.text })); return; }
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    if (waitsOnTeam(data)) {
      await refreshAutoresearchHeartbeat(directory, stateSessionId);
      refreshTeamWaitHeartbeats(directory, stateDir, globalStateDir, sessionId, hasValidSessionId);
      if (question?.commit()) { console.log(JSON.stringify({ decision: "block", reason: question.text })); return; }
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    // A team worker that ends its turn with a claimed task still in progress and no report to the leader is sent back once
    // (lib/team-worker-reports.mjs). It runs only when OMC_TEAM_WORKER is set and OMC_TEAM_WORKER_REPORTS is exactly 1; the
    // library is imported only then. Fail-open: a failed import or read releases the Stop.
    if (process.env.OMC_TEAM_WORKER && process.env.OMC_TEAM_WORKER_REPORTS === "1") {
      let report = null;
      try {
        const { workerStopReport } = await import(pathToFileURL(join(__dirname, 'lib', 'team-worker-reports.mjs')).href);
        report = workerStopReport(data, process.env);
      } catch { /* never breaks the Stop */ }
      if (report) {
        console.log(JSON.stringify({ decision: "block", reason: report }));
        return;
      }
    }

    // Read all mode states (session-scoped when sessionId provided)
    const ralph = readStateFileWithSession(
      stateDir,
      globalStateDir,
      "ralph-state.json",
      sessionId,
    );

    // Consume reviewer results on re-entry without issuing another block.
    if (data.stop_hook_active === true) {
      const ralphSessionMatches = hasValidSessionId
        ? ralph.state?.session_id === sessionId
        : !ralph.state?.session_id || ralph.state.session_id === sessionId;
      if (isAuthoritativeModeActive(stateDir, "ralph", ralph, sessionId)
        && !isAwaitingConfirmation(ralph.state)
        && !isStaleState(ralph.state)
        && ralphSessionMatches) {
        const before = await reviewerWorkState({ directory, sessionId, omcRoot, stateDir });
        if (before.pending) {
          const beforeKey = reviewerWorkKey(before);
          const beforeIteration = typeof ralph.state.iteration === "number" ? ralph.state.iteration : null;
          const beforeStoryId = ralph.state.current_story_id;
          const delegated = delegateToBridge(data);
          const after = await reviewerWorkState({ directory, sessionId, omcRoot, stateDir });
          const afterRalph = readStateFileWithSession(
            stateDir,
            globalStateDir,
            "ralph-state.json",
            sessionId,
          );
          const ralphProgressed = afterRalph.state?.active === true
            && ((beforeIteration !== null
              && typeof afterRalph.state.iteration === "number"
              && afterRalph.state.iteration > beforeIteration)
              || afterRalph.state.current_story_id !== beforeStoryId);
          const verificationAdvanced = after.pending && reviewerWorkKey(after) !== beforeKey;
          if (delegated && delegated.decision === "block" && (verificationAdvanced || ralphProgressed)) {
            console.log(JSON.stringify(delegated));
            return;
          }
        }
      }

      // Process named workflow advancement/completion on re-entry without re-blocking.
      // The initial Stop already emitted a block; this re-entry must consume completion
      // or advancement without triggering safety overrides for repeated blocks.
      const autopilotForReentry = readStateFileWithSession(
        stateDir,
        globalStateDir,
        "autopilot-state.json",
        sessionId,
      );
      const currentAutopilotReentry = isCurrentAutopilotState(autopilotForReentry.state, directory, autopilotForReentry.isGlobal, hasValidSessionId, sessionId)
        ? autopilotForReentry.state
        : null;
      
      // Check for pending cancellation before advancing the workflow on re-entry.
      // A fresh cancel-signal-state.json must win over stage-completion advancement.
      if (currentAutopilotReentry && autopilotForReentry.state?.active && hasNamedWorkflowMarkers(currentAutopilotReentry)) {
        const cancellation = isSessionCancelInProgress(stateDir, sessionId, autopilotForReentry.path, { directory, isGlobal: autopilotForReentry.isGlobal, hasValidSessionId });
        if (cancellation.currentAutopilot) autopilotForReentry.state = cancellation.currentAutopilot;
        if (cancellation.active) {
          console.log(JSON.stringify({ continue: true, suppressOutput: true }));
          return;
        }
      }
      
      if (currentAutopilotReentry && autopilotForReentry.state?.active && !isAutopilotPaused(currentAutopilotReentry) && hasNamedWorkflowMarkers(currentAutopilotReentry)) {
        // Check if workflow has advanced to a new stage or completed
        const workflowAdvance = advanceWorkflowOnStop(currentAutopilotReentry, data, sessionId);
        if (workflowAdvance) {
          const commit = commitWorkflowAdvance(autopilotForReentry.path, workflowAdvance);
          if (commit.committed) {
            // Workflow advanced; dispatch the newly activated stage's prompt
            if (workflowAdvance.nextStage) {
              console.log(JSON.stringify({ decision: "block", reason: workflowAdvance.nextStagePrompt }));
            } else {
              console.log(JSON.stringify({ decision: "block", reason: "[AUTOPILOT WORKFLOW] All selected stages are complete." }));
            }
            return;
          }
        }
      }

      // Finalize a mission that expired during the forced continuation.
      await checkAutoresearch(directory, stateSessionId, data);
      // The finalize gate on re-entry releases with a message and never blocks. The discipline gate may block here; its block
      // spends its counter when it goes out.
      const reentryEndGate = settleEndGate(evaluateEndGates({ directory, omcRoot, sessionId: hasValidSessionId ? sessionId : "", data, reentry: true }));
      if (reentryEndGate?.decision === "block") {
        console.log(JSON.stringify(settledBlockOutput(reentryEndGate)));
        return;
      }
      // OMC_AUTORESEARCH_LOOP=1: a live mission may block again. It runs after the gate, so a gate block wins and spends no loop count.
      const loopBlock = await autoresearchLoopBlock(directory, hasValidSessionId ? sessionId : "", data, stateDir, globalStateDir);
      if (loopBlock) {
        console.log(JSON.stringify(reentryEndGate?.systemMessage ? { ...loopBlock, systemMessage: reentryEndGate.systemMessage } : loopBlock));
        return;
      }
      console.log(JSON.stringify(reentryEndGate ?? { continue: true, suppressOutput: true }));
      return;
    }
    const autopilot = readStateFileWithSession(
      stateDir,
      globalStateDir,
      "autopilot-state.json",
      sessionId,
    );
    const team = readStateFileWithSession(
      stateDir,
      globalStateDir,
      "team-state.json",
      sessionId,
    );

    const currentAutopilot = isCurrentAutopilotState(autopilot.state, directory, autopilot.isGlobal, hasValidSessionId, sessionId)
      ? autopilot.state
      : null;
    if (currentAutopilot && hasNamedWorkflowMarkers(currentAutopilot) && !isValidNamedWorkflowState(currentAutopilot, sessionId)) {
      const transcriptFailure = takeWorkflowTranscriptFailure(sessionId);
      const reason = transcriptFailure === "workflow_transcript_record_too_large"
        ? `[AUTOPILOT WORKFLOW] ${transcriptFailure}. Run /cancel and re-invoke the workflow.`
        : "[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed. Run /cancel and re-invoke the workflow.";
      console.log(JSON.stringify({ continue: false, stopReason: reason }));
      return;
    }
    if (currentAutopilot && hasNamedWorkflowMarkers(currentAutopilot) && !isWorkflowRuntimeSupported()) {
      console.log(JSON.stringify(SAFE_CONTINUE));
      return;
    }
    const cancellation = isSessionCancelInProgress(stateDir, sessionId, autopilot.path, { directory, isGlobal: autopilot.isGlobal, hasValidSessionId });
    if (cancellation.currentAutopilot) autopilot.state = cancellation.currentAutopilot;
    if (cancellation.active) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }
    teamQuestion = question;

    // Priority 1: Ralph Loop (explicit persistence mode)
    // Skip if state is stale (older than 2 hours) - prevents blocking new sessions.
    // A paused autopilot releases a Ralph loop under it that started before the pause, so the loop does not resume the paused run.
    const ralphReleasedWithAutopilot = isCurrentAutopilotState(autopilot.state, directory, autopilot.isGlobal, hasValidSessionId, sessionId) &&
      isAutopilotPaused(autopilot.state) && isRalphReleasedWithPausedAutopilot(stateDir, sessionId, autopilot.state, ralph.state);
    if (
      isAuthoritativeModeActive(stateDir, "ralph", ralph, sessionId) && !isAwaitingConfirmation(ralph.state) &&
      !ralphReleasedWithAutopilot && !isStaleState(ralph.state) &&
      isStateForCurrentProject(ralph.state, directory, ralph.isGlobal)
    ) {
      const sessionMatches = hasValidSessionId
        ? ralph.state.session_id === sessionId
        : !ralph.state.session_id || ralph.state.session_id === sessionId;
      if (sessionMatches) {
        const iteration = ralph.state.iteration || 1;
        const maxIter = ralph.state.max_iterations || 100;

        // Hard max: check the iteration count directly against the security
        // limit before continuing or extending, so a high max_iterations value
        // cannot bypass it (mirrors src/hooks/persistent-mode/index.ts).
        const hardMax = getHardMaxIterations();
        if (hardMax > 0 && iteration >= hardMax) {
          ralph.state.active = false;
          ralph.state.last_checked_at = new Date().toISOString();
          if (!shouldWriteStateBack(ralph.path)) {
            console.log(JSON.stringify(withTeamQuestion({ continue: true, suppressOutput: true })));
            return;
          }
          writeJsonFile(ralph.path, ralph.state);

          console.log(
            JSON.stringify(withTeamQuestion({
              decision: "block",
              reason: `[RALPH LOOP - HARD LIMIT] Reached hard max iterations (${hardMax}). Mode auto-disabled. Restart with /oh-my-claudecode:ralph if needed.`,
            })),
          );
          return;
        }

        // A story that passed but was never signed off, or a pending
        // verification request, has to go through the reviewer gate before the
        // loop can advance. Only the bridge holds that state machine, so hand
        // this stop event to it and use its decision.
        const work = await reviewerWorkState({ directory, sessionId, omcRoot, stateDir });
        if (work.pending) {
          const delegated = delegateToBridge(data);
          if (delegated) {
            console.log(JSON.stringify(withTeamQuestion(delegated)));
            return;
          }
        }

        if (iteration < maxIter) {
          const toolError = readLastToolError(toolErrorPath);
          const errorGuidance = getToolErrorRetryGuidance(toolError);

          ralph.state.iteration = iteration + 1;
          ralph.state.last_checked_at = new Date().toISOString();
          if (!shouldWriteStateBack(ralph.path)) {
            console.log(JSON.stringify(withTeamQuestion({ continue: true, suppressOutput: true })));
            return;
          }
          writeJsonFile(ralph.path, ralph.state);

          let reason = `[RALPH LOOP - ITERATION ${iteration + 1}/${maxIter}] Work is NOT done. Continue working.\nWhen FULLY complete (after Architect verification), run /oh-my-claudecode:cancel to cleanly exit ralph mode and clean up all state files. If cancel fails, retry with /oh-my-claudecode:cancel --force.\n${ralph.state.prompt ? `Task: ${ralph.state.prompt}` : ""}`;
          if (errorGuidance) {
            reason = errorGuidance + reason;
          }

          console.log(
            JSON.stringify(withTeamQuestion({
              decision: "block",
              reason,
            })),
          );
          return;
        }

        // Do not silently stop Ralph once it hits max iterations; extend and keep going.
        // This prevents abrupt stops in long-running loops where the model hasn't finished.
        ralph.state.max_iterations = maxIter + 10;
        ralph.state.last_checked_at = new Date().toISOString();
        if (!shouldWriteStateBack(ralph.path)) {
          console.log(JSON.stringify(withTeamQuestion({ continue: true, suppressOutput: true })));
          return;
        }
        writeJsonFile(ralph.path, ralph.state);

        console.log(
          JSON.stringify(withTeamQuestion({
            decision: "block",
            reason: `[RALPH LOOP - EXTENDED] Max iterations reached; extending to ${ralph.state.max_iterations} and continuing. When FULLY complete (after Architect verification), run /oh-my-claudecode:cancel (or --force).`,
          })),
        );
        return;
      }
    }

    // Set by the autopilot step when autopilot.maxIterations is reached. withAutopilotCapNote adds it to the releases below that
    // end this Stop; a block keeps its output, as scripts/persistent-mode.mjs does.
    let autopilotCapNote = null;
    const withAutopilotCapNote = (out) => (autopilotCapNote && out.continue === true && out.decision !== "block"
      ? { ...out, systemMessage: [out.systemMessage, autopilotCapNote].filter(Boolean).join("\n") }
      : out);

    // Priority 2: Autopilot (high-level orchestration)
    if (
      autopilot.state?.active && !isAwaitingConfirmation(autopilot.state) && !isAutopilotPaused(autopilot.state) &&
      (!isStaleState(autopilot.state) || autopilot.state.workflow) &&
      isStateForCurrentProject(autopilot.state, directory, autopilot.isGlobal)
    ) {
      const sessionMatches = hasValidSessionId
        ? autopilot.state.session_id === sessionId
        : !autopilot.state.session_id || autopilot.state.session_id === sessionId;
      if (sessionMatches) {
        if (hasNamedWorkflowMarkers(autopilot.state) && !isValidNamedWorkflowState(autopilot.state, sessionId)) {
          const transcriptFailure = takeWorkflowTranscriptFailure(sessionId);
          console.log(JSON.stringify(withTeamQuestion({ continue: false, stopReason: transcriptFailure === 'workflow_transcript_record_too_large' ? '[AUTOPILOT WORKFLOW] workflow_transcript_record_too_large. Run /cancel and re-invoke the workflow.' : "[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed. Run /cancel and re-invoke the workflow." })));
          return;
        }
        if (hasNamedWorkflowMarkers(autopilot.state) && !isWorkflowRuntimeSupported()) {
          console.log(JSON.stringify(withTeamQuestion(SAFE_CONTINUE)));
          return;
        }
        const workflowAdvance = advanceWorkflowOnStop(autopilot.state, data, sessionId);
        if (workflowAdvance) {
          const commit = commitWorkflowAdvance(autopilot.path, workflowAdvance);
          if (commit.committed) {
            if (workflowAdvance.nextStage) {
              console.log(JSON.stringify(withTeamQuestion({ decision: "block", reason: workflowAdvance.nextStagePrompt })));
            } else {
              console.log(JSON.stringify(withTeamQuestion({ decision: "block", reason: "[AUTOPILOT WORKFLOW] All selected stages are complete." })));
            }
          } else if (takeWorkflowTranscriptFailure(sessionId) === 'workflow_transcript_record_too_large') {
            console.log(JSON.stringify(withTeamQuestion({ continue: false, stopReason: '[AUTOPILOT WORKFLOW] workflow_transcript_record_too_large. Run /cancel and re-invoke the workflow.' })));
          } else if (hasNamedWorkflowMarkers(commit.state) && (!isValidWorkflowDescriptor(commit.state.workflow) || !isValidWorkflowTrackingState(commit.state, sessionId))) {
            console.log(JSON.stringify(withTeamQuestion({ continue: false, stopReason: "[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed. Run /cancel and re-invoke the workflow." })));
          } else {
            console.log(JSON.stringify(withTeamQuestion(hasNamedWorkflowMarkers(commit.state) ? workflowStopResponse(commit.state) : SAFE_CONTINUE)));
          }
          return;
        }
        if (takeWorkflowTranscriptFailure(sessionId) === 'workflow_transcript_record_too_large') {
          console.log(JSON.stringify(withTeamQuestion({ continue: false, stopReason: '[AUTOPILOT WORKFLOW] workflow_transcript_record_too_large. Run /cancel and re-invoke the workflow.' })));
          return;
        }
        if (hasNamedWorkflowMarkers(autopilot.state) && (!isValidWorkflowDescriptor(autopilot.state.workflow) || !isValidWorkflowTrackingState(autopilot.state, sessionId))) {
          console.log(JSON.stringify(withTeamQuestion({ continue: false, stopReason: "[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed. Run /cancel and re-invoke the workflow." })));
          return;
        }
        if (hasNamedWorkflowMarkers(autopilot.state)) {
          const expected = {
            workflowRunId: autopilot.state.workflowRunId,
            sessionId: autopilot.state.session_id,
            profileHash: autopilot.state.workflow.profileHash,
            trackingRevision: autopilot.state.pipelineTracking.trackingRevision,
            stageIndex: autopilot.state.pipelineTracking.currentStageIndex,
            stageId: autopilot.state.pipelineTracking.stages?.[autopilot.state.pipelineTracking.currentStageIndex]?.id,
            phase: autopilot.state.phase,
          };
          const refresh = refreshNamedWorkflowDispatch(autopilot.path, expected);
          if (refresh.integrityFailed || (hasNamedWorkflowMarkers(refresh.state) && (!isValidWorkflowDescriptor(refresh.state.workflow) || !isValidWorkflowTrackingState(refresh.state, sessionId)))) {
            console.log(JSON.stringify(withTeamQuestion({ continue: false, stopReason: "[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed. Run /cancel and re-invoke the workflow." })));
          } else {
            console.log(JSON.stringify(withTeamQuestion(refresh.committed ? workflowStopResponse(refresh.state) : SAFE_CONTINUE)));
          }
          return;
        }
        const phase = autopilot.state.phase || "unspecified";
        if (phase !== "complete") {
          const loadedSnapshot = JSON.stringify(autopilot.state);
          const currentCount = autopilot.state.reinforcement_count || 0;
          // autopilot.maxIterations (1 to 19): at the cap this Stop does not block for autopilot and does not count. It falls through
          // to the other modes, which may still block; the release that ends this Stop carries autopilotCapNote. The state stays for
          // resume; its heartbeat is refreshed under the same snapshot check.
          const userCap = autopilotIterationCap(directory);
          const capReached = userCap !== null && currentCount >= userCap;
          if (capReached) {
            withStateFileLockSync(autopilot.path, () => {
              const current = readJsonFile(autopilot.path);
              if (!current || JSON.stringify(current) !== loadedSnapshot) return;
              writeJsonFile(autopilot.path, { ...autopilot.state, last_checked_at: new Date().toISOString() });
            });
            autopilotCapNote = `[AUTOPILOT] autopilot.maxIterations reached (${userCap} resumptions). The autopilot state is kept. Raise or remove autopilot.maxIterations in the config to continue.`;
          }
          const newCount = currentCount + 1;
          if (!capReached && newCount <= 20) {
            const toolError = readLastToolError(toolErrorPath);
            const errorGuidance = getToolErrorRetryGuidance(toolError);
            const reinforced = { ...autopilot.state, reinforcement_count: newCount, last_checked_at: new Date().toISOString() };
            let committed = false;
            const locked = withStateFileLockSync(autopilot.path, () => {
              const current = readJsonFile(autopilot.path);
              if (!current || JSON.stringify(current) !== loadedSnapshot) return;
              committed = writeJsonFile(autopilot.path, reinforced);
            });
            if (!locked.acquired || !committed) {
              if (!locked.acquired) reportLockFailure('Autopilot state reinforcement');
              console.log(JSON.stringify(withTeamQuestion(SAFE_CONTINUE)));
              return;
            }
            autopilot.state = reinforced;

            const cancelGuidance = hasValidSessionId && autopilot.state.session_id === sessionId
              ? " When all phases are complete, run /oh-my-claudecode:cancel to cleanly exit and clean up this session's autopilot state files. If cancel fails, retry with /oh-my-claudecode:cancel --force."
              : "";
            const iterationNote = userCap === null ? "" : ` Iteration ${newCount} of ${userCap} (autopilot.maxIterations).`;
            let reason = `[AUTOPILOT - Phase: ${phase}] Autopilot not complete. Continue working.${iterationNote}${cancelGuidance}`;
            if (errorGuidance) {
              reason = errorGuidance + reason;
            }

            console.log(
              JSON.stringify(withTeamQuestion({
                decision: "block",
                reason,
                ...(userCap !== null && newCount === userCap ? { systemMessage: `[AUTOPILOT] Last resumption before autopilot.maxIterations (${userCap}): after this block, a fresh Stop (stop_hook_active false) releases autopilot.` } : {}),
              })),
            );
            return;
          }
        }
      }
    }

    // Priority 2.5: Autoresearch (stateful single-mission runtime)
    const autoresearch = await checkAutoresearch(directory, stateSessionId, data);
    if (autoresearch && autoresearch !== AUTORESEARCH_INACTIVE) {
      console.log(JSON.stringify(withTeamQuestion(withAutopilotCapNote(autoresearch))));
      return;
    }

    // Priority 6: Team (omc-teams / staged pipeline)
    if (
      team.state?.active &&
      !isStaleState(team.state) &&
      isStateForCurrentProject(team.state, directory, team.isGlobal)
    ) {
      const sessionMatches = hasValidSessionId
        ? team.state.session_id === sessionId
        : !team.state.session_id || team.state.session_id === sessionId;
      if (sessionMatches) {
        const phase = normalizeTeamPhase(team.state);
        if (phase) {
          const newCount = getSafeReinforcementCount(team.state.reinforcement_count) + 1;
          if (newCount <= 20) {
            const toolError = readLastToolError(toolErrorPath);
            const errorGuidance = getToolErrorRetryGuidance(toolError);

            team.state.reinforcement_count = newCount;
            team.state.last_checked_at = new Date().toISOString();
            writeJsonFile(team.path, team.state);

            let reason = `[TEAM - Phase: ${phase}] Team mode active. Continue working. When all team tasks complete, run /oh-my-claudecode:cancel to cleanly exit. If cancel fails, retry with /oh-my-claudecode:cancel --force.`;
            if (errorGuidance) {
              reason = errorGuidance + reason;
            }

            console.log(
              JSON.stringify(withTeamQuestion({
                decision: "block",
                reason,
              })),
            );
            return;
          }
        }
      }
    }

    // Skills like code-review, plan, tdd, etc. write skill-active-state.json
    // when invoked via the Skill tool. This prevents premature stops mid-skill.
    const skillState = readStateFileWithSession(
      stateDir,
      globalStateDir,
      "skill-active-state.json",
      sessionId,
    );
    if (
      skillState.state?.active &&
      !isStaleSkillState(skillState.state)
    ) {
      const sessionMatches = hasValidSessionId
        ? skillState.state.session_id === sessionId
        : !skillState.state.session_id || skillState.state.session_id === sessionId;
      if (sessionMatches) {
        const count = skillState.state.reinforcement_count || 0;
        const maxReinforcements = skillState.state.max_reinforcements || 3;

        if (count < maxReinforcements) {
          if (getActiveSubagentCount(subagentTrackingPath) > 0) {
            console.log(JSON.stringify(withTeamQuestion(withAutopilotCapNote({ continue: true, suppressOutput: true }))));
            return;
          }

          const toolError = readLastToolError(toolErrorPath);
          const errorGuidance = getToolErrorRetryGuidance(toolError);

          skillState.state.reinforcement_count = count + 1;
          skillState.state.last_checked_at = new Date().toISOString();
          // Block only once the count is saved: if the write fails, the next Stop would block again past the limit.
          if (!writeJsonFile(skillState.path, skillState.state)) {
            console.log(JSON.stringify(withTeamQuestion(withAutopilotCapNote({ continue: true, suppressOutput: true }))));
            return;
          }

          const skillName = skillState.state.skill_name || "unknown";
          let reason = `[SKILL ACTIVE: ${skillName}] The "${skillName}" skill is still executing (reinforcement ${count + 1}/${maxReinforcements}). Continue working on the skill's instructions. Do not stop until the skill completes its workflow.`;
          if (errorGuidance) {
            reason = errorGuidance + reason;
          }

          // A block keeps the turn open; continue:false would end it and override the other Stop hooks.
          console.log(JSON.stringify(withTeamQuestion({ decision: 'block', reason })));
          return;
        } else {
          // Reinforcement limit reached - clear state and allow stop
          try {
            if (existsSync(skillState.path)) {
              unlinkSync(skillState.path);
            }
          } catch {
            // Ignore cleanup errors
          }
        }
      }
    }

    // Finalize gate: a completion claim needs valid finalize receipts for HEAD (no-op unless OMC_FINALIZE=1).
    const endGate = settleEndGate(evaluateEndGates({ directory, omcRoot, sessionId: hasValidSessionId ? sessionId : "", data, reentry: false }));
    if (endGate?.decision === "block") {
      console.log(JSON.stringify(withTeamQuestion(settledBlockOutput(endGate))));
      return;
    }
    // Research gate (OMC_RESEARCH_GATE=1): the last check, after every mode, so an open research run keeps the session
    // from ending. Not run on the re-entry of a continuation (stop_hook_active): one block per turn. The module is loaded
    // only with the switch on; a failed load releases the Stop.
    let researchGate = null;
    if (process.env.OMC_RESEARCH_GATE === "1" && data.stop_hook_active !== true) {
      try {
        const { checkResearchGate } = await import(pathToFileURL(join(__dirname, "lib", "research-gate.mjs")).href);
        researchGate = await checkResearchGate(directory, hasValidSessionId ? sessionId : undefined, process.env);
      } catch (error) {
        process.stderr.write(`[research-gate] Stop released: ${error?.message || error}\n`);
      }
    }
    if (researchGate?.decision === "block") {
      console.log(JSON.stringify(withTeamQuestion({ decision: "block", reason: researchGate.reason })));
      return;
    }

    // No blocking needed. A finalize release keeps its system message; the messages go with a held question too.
    const release = endGate ?? { continue: true, suppressOutput: true };
    const systemMessage = [
      release.systemMessage,
      researchGate?.decision === "release" ? researchGate.systemMessage : undefined,
      autopilotCapNote,
    ].filter(Boolean).join("\n");

    // A worker's open question is held here, before the release below, so the Stop is not released without it. Only a block
    // that goes out marks the end gate message shown.
    if (teamQuestion) {
      const held = withTeamQuestion(systemMessage ? { continue: true, systemMessage } : { continue: true });
      if (held.decision === "block") { console.log(JSON.stringify(held)); endGateShown(endGate); return; }
    }

    // OpenClaw stop wake (OMC_OPENCLAW=1 only; not awaited). Reached only when the hook releases the stop.
    if (hasValidSessionId && process.env.OMC_OPENCLAW === '1') {
      import('./lib/openclaw-wake.mjs').then((m) => m.wakeOpenClawForHook('stop', { sessionId, projectPath: directory, stateDir }), () => {});
    }

    console.log(JSON.stringify(withTeamQuestion(systemMessage ? { ...release, systemMessage } : release)));
    endGateShown(endGate);
  } catch (error) {
    // On any error, allow stop rather than blocking forever
    // CRITICAL: Use process.stdout.write instead of console.log to avoid
    // cascading errors if stdout/stderr are broken (issue #319)
    // Wrap in try-catch to handle EPIPE and other stream errors gracefully
    try {
      process.stderr.write(
        `[persistent-mode] Error: ${error?.message || error}\n`,
      );
    } catch {
      // Ignore stderr errors - we just need to return valid JSON
    }
    writeSafeContinue();
  }
}


main().finally(() => {
  clearTimeout(safetyTimeout);
});

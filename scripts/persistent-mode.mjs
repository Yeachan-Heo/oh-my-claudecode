#!/usr/bin/env node
/* global process, console, setTimeout, clearTimeout, Buffer */

/**
 * OMC Persistent Mode Hook (Node.js)
 * Minimal continuation enforcer for all OMC modes.
 * Stripped down for reliability — no optional imports, no PRD, no notepad pruning.
 *
 * Supported modes: ralph, ultragoal, autopilot, autoresearch, team
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  statSync,
  realpathSync,
  openSync,
  readSync,
  closeSync,
} from "fs";
import { stripLeadingUtf8Bom } from './lib/utf8-bom.mjs';
import { recordTurnCompleted } from './lib/coordinator-events.mjs';
import { recordTurnEnd as recordRecoveryTurnEnd } from './lib/session-recover.mjs';
import { clearDeckEntry } from './lib/deck-events.mjs';
import { createHash } from "node:crypto";
import { spawnSync } from "child_process";
import { join, dirname, resolve, normalize, sep } from "path";
import { homedir } from "os";
import { fileURLToPath, pathToFileURL } from "url";
import { dispatchNotificationInBackground } from "./lib/notify-background.mjs";
import { isJevShadowOptedIn, jevLastModel, jevLastRequestId, jevNoulOf, jevStateIds, recordJevApplied, recordJevShadow, setJevHookContext, setJevSessionId } from "./lib/jev-shadow.mjs";
import { ProgressState, classifyTranscript, isAcknowledgedBlockedExit, MAX_BLOCKS_WITHOUT_PROGRESS } from "./lib/jev-progress.mjs";
import { CADENCE_WINDOW, cadenceHint, trailingThinStreak } from "./lib/cadence-hint.mjs";
import { currentBlockerClassification, hasPlanId, isCappedReviewRefusalCurrent, ultragoalPlanDir, ultragoalPlanTerminal } from "./lib/ultragoal-plan.mjs";
import { JEV_POINTS, LOOP_CONTINUATION_NOUL_YES_THRESHOLD } from "./lib/jev-points.mjs";
import { isYesProbability } from "./lib/jev-answers.mjs";
import { loadContextText } from './lib/context-text-loader.mjs';
import { CRITICAL_CONTEXT_STOP_PERCENT, estimateContextPercent } from './lib/context-usage.mjs';
import { isAuthenticationError, isContextLimitStop, isUserAbort, stopReasonValues } from './lib/stop-reasons.mjs';
import { denialLogDir, keyHash, writeDenialRow } from "./lib/jev-denial-counter.mjs";
import { DISCIPLINE_UNWRITTEN_MESSAGE, endGateShown, evaluateEndGates, settleEndGate, settledBlockOutput } from "./lib/end-gates.mjs";
import { isStopPrimaryEnabled, yieldToDispatcher } from "./lib/stop-primary.mjs";
import { advisorEnabled, advisorStopMode, markAdvisorDelivered, peekAdvisorStop, takeAdvisorStopBlock } from "./lib/advisor.mjs";
import { nudgeThreshold, SERIES_WINDOW_MS } from "./lib/jev-failure-signature.mjs";
import { scanSessionUsage, sessionKey } from "./lib/usage-ledger.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const SAFE_CONTINUE = { continue: true, suppressOutput: true };
// checkAutoresearch returns this for a terminal mission only under OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1: the lower-priority
// checks (team, OMC Teams) run first, and the release is the fallback. A distinct object, so it is never mistaken for SAFE_CONTINUE.
const AUTORESEARCH_INACTIVE = { continue: true, suppressOutput: true };

// One turn ends once: the coordinator's turn_completed row is written by the first exit that ends the turn.
let turnRecorded = false;
// The state root of this run, set once main resolves it. The turn end of a recovery record is written under it (none before that).
let recoveryRoot = null;
// The Stop input of this run, once it is read. Declared here, not beside recordTurnEnd(): the skip path and the safety timer
// call writeSafeContinue(), which reads it through recordTurnEnd(), before the module reaches a later declaration (TDZ ReferenceError).
let stopInput = null;
// The channel stream module, loaded only when OMC_CHANNEL_STREAM is set (it reads dist/ at load time).
let channelStreamRows = null;
// Below the 20 s hooks.json timeout minus the run.cjs cushion (1.5 s on Windows), so that the
// Jev requests and the bridge delegation of one Stop event are not cut by this watchdog.
const DEFAULT_SAFETY_TIMEOUT_MS = 18000;
const SAFE_EXIT_FLUSH_TIMEOUT_MS = 100;
// A terminal path owns stdout before it awaits the advisory Herdr report: a normal Stop branch that finishes meanwhile must not
// write a second JSON answer. safeContinueStarted makes the one safe-continue write idempotent across those branches.
let terminalExitStarted = false;
let safeContinueStarted = false;
let safeContinueFlushed = false;
const safeContinueWaiters = [];
/** Shared budget for all bridge delegation attempts inside one Stop event. */
const BRIDGE_DELEGATION_TIMEOUT_MS = 6000;
const LOOP_CONTINUATION_NOUL_QUESTIONS = JEV_POINTS["loop-continuation"].variants.script.questionSets[0];
const LEARNER_EXTRACTION_QUESTIONS = JEV_POINTS["learner-extraction"].variants.script.questionSets[0];

function isJevFlagOn(name, env = process.env) {
  return ["1", "true"].includes(String(env[name] ?? "").trim().toLowerCase());
}

// OMC_JEV_LEARNER_HINT=1: when the active learner-extraction answer is at or above
// this probability of "yes", the non-blocking Stop output carries a systemMessage
// that points to /oh-my-claudecode:remember, at most once per session.
const LEARNER_HINT_MIN_NOUL = 0.8;
const LEARNER_HINT_MESSAGE =
  "[JEV: LEARNER] The last response looks worth keeping; save it with /oh-my-claudecode:remember.";
const LEARNER_HINT_MARKER = "jev-learner-hint.json";
let learnerHintNoul;

/** Stop output that releases the stop, with the learner hint when one is due and not yet shown in this session. */
async function releaseOutput(directory, sessionId, hasValidSessionId) {
  if (learnerHintNoul === undefined || !hasValidSessionId) return SAFE_CONTINUE;
  const { sessionScopedPath: markerPath } = await resolveSessionStatePathsForHook(
    directory,
    "jev-learner-hint",
    sessionId,
    { fileName: LEARNER_HINT_MARKER },
  );
  if (!markerPath) return SAFE_CONTINUE;
  if (existsSync(markerPath)) return SAFE_CONTINUE;
  if (!writeJsonFile(markerPath, { ts: new Date().toISOString(), noul: learnerHintNoul })) return SAFE_CONTINUE;
  // OMC_JEV_APPLIED_LOG: the active answer added the hint to this Stop's output.
  recordJevApplied("learner-extraction", { action: { from: "none", to: "hint", noul: learnerHintNoul } });
  return { ...SAFE_CONTINUE, systemMessage: LEARNER_HINT_MESSAGE };
}

function boundLastAssistantMessage(text, maxChars = 2000) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars ? trimmed.substring(0, maxChars) : trimmed;
}

function recordLoopContinuationShadow(state, heuristic, permissionMode) {
  // Noul question ("Is the task complete?"): blocking the stop is an explicit
  // "not complete"; a release carries no completion signal, so it is non-comparable.
  const mappedHeuristic = heuristic.shouldBlock ? false : null;
  return recordJevShadow({
    point: "loop-continuation",
    state,
    questions: LOOP_CONTINUATION_NOUL_QUESTIONS,
    heuristic: mappedHeuristic,
    permissionMode,
  });
}

async function recordLearnerExtractionShadow(data) {
  const assistantMessage = data.last_assistant_message;
  if (typeof assistantMessage !== "string" || !assistantMessage.trim() || !isJevShadowOptedIn("learner-extraction", process.env, data.permission_mode)) {
    return;
  }

  try {
    const detectorPath = join(__dirname, "..", "dist", "hooks", "learner", "detector.js");
    if (!existsSync(detectorPath)) return;
    const { detectExtractableMoment } = await import(pathToFileURL(detectorPath).href);
    const detectionResult = detectExtractableMoment(assistantMessage);
    const heuristic = detectionResult.detected;
    const jevResult = recordJevShadow({
      point: "learner-extraction",
      state: { assistant_message: assistantMessage, user_message: null },
      questions: LEARNER_EXTRACTION_QUESTIONS,
      heuristic,
      permissionMode: data.permission_mode,
      // The answer is read only for the learner hint; without it the Stop does not wait for it.
      waitForAnswer: isJevFlagOn("OMC_JEV_LEARNER_HINT"),
    });
    if (isJevFlagOn("OMC_JEV_LEARNER_HINT")) {
      const noul = jevNoulOf(jevResult, "extractable_moment");
      if (noul !== undefined && noul >= LEARNER_HINT_MIN_NOUL) learnerHintNoul = noul;
    }
  } catch {
    // Missing optional detector output or resolver plumbing must not affect Stop.
  }
}


function getSafetyTimeoutMs() {
  const raw = (process.env.OMC_PERSISTENT_MODE_TIMEOUT_MS || "").trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_SAFETY_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SAFETY_TIMEOUT_MS;
}

function writeSafeContinue(onFlushed) {
  if (onFlushed) safeContinueWaiters.push(onFlushed);
  if (safeContinueStarted) {
    if (safeContinueFlushed) flushSafeContinueWaiters();
    return;
  }
  safeContinueStarted = true;
  // The safety exits (the watchdog, an exception in main) end the turn too, so they record it like an emitted release.
  recordTurnEnd();
  const finish = () => {
    if (safeContinueFlushed) return;
    safeContinueFlushed = true;
    flushSafeContinueWaiters();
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

// budget-guard.mjs keeps the usage ledger only when run.cjs starts it (budgetGuardPreCheck). It does not start for
// OMC_BUDGET_ENFORCE=off, and under OMC_STOP_PRIMARY=1 it yields to the dispatcher before it scans. With a positive
// OMC_RUN_BUDGET_TOKENS it scans itself. In the remaining case this hook keeps the ledger.
function keepsUsageLedger() {
  if (process.env.OMC_BUDGET_ENFORCE === "off" || process.env.OMC_STOP_PRIMARY === "1") return false;
  const budget = Number(process.env.OMC_RUN_BUDGET_TOKENS);
  return !(Number.isFinite(budget) && budget > 0);
}

// The Stop state for the Herdr bridge: working when this output blocks the stop, idle otherwise. Sent once: from main's finally on a
// normal exit, and from forceSafeExit, because process.exit there skips finally. Without a payload (stdin did not arrive) it reports idle.
// Declared before the safety timer can fire: the top-level awaits below let a timer run while the module is still loading.
let herdrStopInput = null;
let stopBlocking = false;
// Set by the autopilot step when autopilot.maxIterations is reached. The release that ends this Stop (emit, below) names it; a block does not.
let autopilotCapNote = null;
let herdrStopReported = false;
async function reportHerdrStop() {
  if (herdrStopReported || process.env.OMC_HERDR_BRIDGE !== '1') return;
  herdrStopReported = true;
  await import('./lib/herdr-bridge.mjs').then((m) => m.reportHerdrHook('Stop', { ...herdrStopInput, blocking: stopBlocking }), () => {});
}

// Skip before the runtime imports and the Stop work (stdin wait, context load) so
// DISABLE_OMC and OMC_SKIP_HOOKS exit on the hook's own clock. A skipped Stop
// still reports idle to the Herdr bridge.
if (shouldSkipPersistentModeHook()) {
  await reportHerdrStop();
  writeSafeContinue(() => process.exit(0));
  await new Promise(() => undefined);
}

// A terminal path owns stdout before it awaits the advisory Herdr report: a normal Stop branch that finishes meanwhile must not
// write a second JSON answer. safeContinueStarted makes the one safe-continue write idempotent across those branches.
function flushSafeContinueWaiters() {
  for (const waiter of safeContinueWaiters.splice(0)) {
    try {
      waiter();
    } catch {
      // A waiter only calls process.exit; a failure here must not hide the answer.
    }
  }
}

function forceSafeExit(message) {
  // Set before the advisory await: main's pending work must not emit after the watchdog owns the answer.
  terminalExitStarted = true;
  try {
    if (message) process.stderr.write(message + "\n");
  } catch {
    // Ignore stderr failures; the JSON decision is what matters.
  }
  reportHerdrStop().finally(() => writeSafeContinue(() => process.exit(0)));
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
const { advanceWorkflowOnStop, isValidWorkflowDescriptor, isValidWorkflowTrackingState, isWorkflowRuntimeSupported, refreshWorkflowBoundaryForCommit, resolveWorkflowStagePrompt, takeWorkflowTranscriptFailure } = await import(pathToFileURL(join(__dirname, "lib", "workflow-profile-runtime.mjs")).href);
const { acquireStateFileLockSync, atomicWriteFileSync, getStateFileLockFailureMessage, isExclusiveStateLockingAvailable, releaseStateFileLockSync, withStateFileLockSync } = await import(pathToFileURL(join(__dirname, "lib", "atomic-write.mjs")).href);

const { getClaudeConfigDir } = await import(pathToFileURL(join(__dirname, "lib", "config-dir.mjs")).href);
const { readStdin } = await import(
  pathToFileURL(join(__dirname, "lib", "stdin.mjs")).href
);
const { projectRootOf, resolveOmcStateRoot, resolveSessionStatePathsForHook } = await import(pathToFileURL(join(__dirname, "lib", "state-root.mjs")).href);

function readJsonFile(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * Check if the state file has been modified since it was last read.
 * Re-reads the state from disk and verifies that key identifiers
 * (session_id, iteration, updated_at, active, phase, current_phase and the
 * _meta.written_at generation stamp) haven't changed.
 * Returns true if the state is safe to write (unchanged), false otherwise.
 */
function isStateUnchangedSinceJevRequest(originalState, statePath) {
  if (!originalState || !statePath) return false;
  const currentState = readJsonFile(statePath);
  if (!currentState) return false;
  
  // Verify key identifiers haven't changed
  if (originalState.session_id !== currentState.session_id) return false;
  if (originalState.iteration !== currentState.iteration) return false;
  if (originalState.updated_at !== currentState.updated_at) return false;
  if (originalState.active !== currentState.active) return false;
  if (originalState.phase !== currentState.phase) return false;
  if (originalState.current_phase !== currentState.current_phase) return false;
  if (originalState._meta?.written_at !== currentState._meta?.written_at) return false;
  
  return true;
}

function jevSaysTaskComplete(result) {
  // jevNoulOf() requires an active result, a Noul answer to this question and a value in 0-1.
  return isYesProbability(jevNoulOf(result, "task_complete"), LOOP_CONTINUATION_NOUL_YES_THRESHOLD);
}

/**
 * OMC_JEV_LOOP_RELEASE_ONLY=1: a Jev "task complete" answer releases only the
 * Stop it was asked about. The mode is not completed: its state stays active
 * with the counter already advanced, and the next Stop asks Jev again. The
 * user ends the loop with /oh-my-claudecode:cancel. Without the variable a
 * "task complete" answer completes the mode (completeModeFromJev).
 */
function isJevLoopReleaseOnly() {
  return isJevFlagOn("OMC_JEV_LOOP_RELEASE_ONLY");
}

/**
 * Outcome of a Jev "task complete" answer for one mode: null when Jev did not
 * say complete, with OMC_JEV_LOOP_RELEASE_ONLY "released" (without completing
 * the mode) or,
 * when the mode ended while Jev was answering, "cancelled" (a silent release,
 * see isModeEndedSinceJevRequest); otherwise the
 * completeModeFromJev() outcome.
 */
function jevCompletionOutcome(result, state, statePath, heuristicShouldBlock) {
  if (!jevSaysTaskComplete(result)) return null;
  if (!isJevLoopReleaseOnly()) return completeModeFromJev(state, statePath);
  if (isStateUnchangedSinceJevRequest(state, statePath)) {
    // OMC_JEV_APPLIED_LOG: Record only when Jev's "task complete" actually released a Stop the heuristic would have blocked
    // (a child Ralph under an active autopilot passes false: the autopilot handler decides that Stop).
    if (heuristicShouldBlock) {
      const modeName = /([^\\/]+)-state\.json$/.exec(statePath)?.[1] ?? null;
      recordJevApplied("loop-continuation", { mode: modeName, block: { from: true, to: false }, noul: jevNoulOf(result, "task_complete") });
    }
    return "released";
  }
  return isModeEndedSinceJevRequest(statePath) ? "cancelled" : null;
}

/**
 * True when the mode ended while Jev was answering: cancel removed the state
 * file (#2088), or another writer persisted it as inactive (for example
 * transitionPhase(..., "complete") keeps the file with active: false). Such a
 * Stop is released silently; a state that is still active but changed keeps
 * blocking.
 */
function isModeEndedSinceJevRequest(statePath) {
  if (!shouldWriteStateBack(statePath)) return true;
  return readJsonFile(statePath)?.active === false;
}

/** Stop output for a release that leaves the mode active; see isJevLoopReleaseOnly(). */
function jevReleaseOnlyStopOutput(modeName) {
  return {
    ...SAFE_CONTINUE,
    systemMessage: `[JEV-COMPLETION] Task complete per Jev answer; this Stop is released and ${modeName} mode stays active. Run /oh-my-claudecode:cancel to end it.`,
  };
}

/**
 * Stop output for a completeModeFromJev() outcome that releases the stop. A
 * Stop hook's `decision` accepts only "approve" or "block", so a release omits
 * it; `systemMessage` is the field shown to the user. A cancelled mode is
 * released silently, like every other stop whose state file is gone.
 */
function jevCompletionStopOutput(outcome, modeName) {
  if (outcome === "released") return jevReleaseOnlyStopOutput(modeName);
  if (outcome !== "completed") return SAFE_CONTINUE;
  return {
    ...SAFE_CONTINUE,
    systemMessage: `[JEV-COMPLETION] Task complete per Jev answer; ${modeName} mode exited and transitioned to completion.`,
  };
}

/**
 * Persist the terminal state for a Jev-confirmed completion.
 * - "completed": the terminal state reached disk.
 * - "cancelled": the mode ended while Jev was answering (the state file is
 *   gone, #2088, or now says active: false); it is not written back.
 * - null: the state changed meanwhile or the write failed; the caller keeps
 *   blocking, so Stop is never released while the file still says active: true.
 */
function completeModeFromJev(state, statePath) {
  if (isStateUnchangedSinceJevRequest(state, statePath)) {
    const terminalState = {
      ...state,
      active: false,
      current_phase: "complete",
      phase: "complete",
      completed_at: new Date().toISOString(),
    };
    if (shouldWriteStateBack(statePath) && writeJsonFile(statePath, terminalState)) {
      Object.assign(state, terminalState);
      // OMC_JEV_APPLIED_LOG: Jev's "task complete" ended the mode instead of blocking the stop.
      const modeName = /([^\\/]+)-state\.json$/.exec(statePath)?.[1] ?? null;
      recordJevApplied("loop-continuation", { mode: modeName, completed: { from: false, to: true } });
      return "completed";
    }
  }
  return isModeEndedSinceJevRequest(statePath) ? "cancelled" : null;
}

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
// built-in cap of 20 then applies unchanged). The project file (<project root>/.claude/omc.jsonc, the project root of <directory>) wins over
// the user file, and the first file holding a positive integer decides. A file that cannot be read or parsed sets nothing.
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

function writeJsonFile(path, data) {
  try {
    atomicWriteFileSync(path, JSON.stringify(data, null, 2));
    return true;
  } catch {
    return false;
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
    process.stderr.write(`${lockFailureReason(operation)}\n`);
  } catch {
    // Diagnostics never affect control flow.
  }
}

// The delivery key of a workflow stage prompt: a repeated Stop of the same stage of the same run is a reminder; a new run or stage is in full.
function workflowStageKey(state) {
  return `workflow-stage:${state.workflowRunId}:${state.pipelineTracking?.stages?.[state.pipelineTracking?.currentStageIndex]?.id}`;
}

async function workflowStopResponse(directory, sessionId, state) {
  const stage = state?.workflow?.stages?.[state?.pipelineTracking?.currentStageIndex];
  if (!stage) return { decision: "block", reason: "[AUTOPILOT WORKFLOW] All selected stages are complete." };
  const prompt = resolveWorkflowStagePrompt(state, stage);
  if (!prompt) return { decision: "block", reason: "[AUTOPILOT WORKFLOW] workflow_stage_dispatch_failed. Run /cancel and re-invoke the workflow." };
  return { decision: "block", reason: await deliveredStopText(directory, sessionId, workflowStageKey(state), prompt, WORKFLOW_STAGE_LEAD) };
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

// Mirrors src/utils/paths.ts:getGlobalOmcConfigCandidates('config.json'), as
// scripts/code-simplifier.mjs does: OMC_HOME alone when set; otherwise the XDG
// config root on Linux/Unix, then the legacy ~/.omc fallback.
function getGlobalOmcConfigCandidates() {
  const explicitRoot = process.env.OMC_HOME?.trim();
  if (explicitRoot) return [join(explicitRoot, "config.json")];

  const home = process.platform === "win32"
    ? process.env.USERPROFILE || process.env.HOME || homedir()
    : process.env.HOME || homedir();
  const legacy = join(home, ".omc", "config.json");
  if (process.platform === "win32" || process.platform === "darwin") return [legacy];

  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return [...new Set([join(configHome, "omc", "config.json"), legacy])];
}

function getIdleCooldownSeconds() {
  const configPath = getGlobalOmcConfigCandidates().find((candidate) => existsSync(candidate));
  const config = configPath ? readJsonFile(configPath) : null;
  const val = config?.notificationCooldown?.sessionIdleSeconds;
  return typeof val === "number" ? val : 60;
}

// A team worker whose leader set OMC_TEAM_WORKER_NOTIFY=0 sends no session-idle notice (teamWorkerQuiet in notifications/index.ts).
// It must not record the shared cooldown either, or the leader's own notice within that window is skipped.
function teamWorkerIdleNoticeOff() {
  return process.env.OMC_TEAM_WORKER_NOTIFY === "0" && Boolean(process.env.OMC_TEAM_WORKER || process.env.OMX_TEAM_WORKER);
}

function shouldSendIdleNotification(stateDir) {
  const cooldownSecs = getIdleCooldownSeconds();
  const cooldownPath = join(stateDir, "idle-notif-cooldown.json");
  const data = readJsonFile(cooldownPath);

  if (cooldownSecs === 0) return true;

  if (data?.lastSentAt) {
    const elapsed = (Date.now() - new Date(data.lastSentAt).getTime()) / 1000;
    if (Number.isFinite(elapsed) && elapsed < cooldownSecs) return false;
  }
  return true;
}

// Keeps the fields this write does not change (repoSignature, backlogZero, written by the OpenClaw stop wake).
function recordIdleNotificationSent(stateDir) {
  const cooldownPath = join(stateDir, "idle-notif-cooldown.json");
  const stored = readJsonFile(cooldownPath);
  const kept = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  writeJsonFile(cooldownPath, { ...kept, lastSentAt: new Date().toISOString() });
}

function dispatchIdleNotificationInBackground(sessionId, directory, lastMessage) {
  // The reply is sent only when OMC_NOTIFY_LAST_REPLY=1; otherwise the field is left out of the payload.
  return dispatchNotificationInBackground("session-idle", {
    sessionId,
    projectPath: directory,
    profileName: process.env.OMC_NOTIFY_PROFILE,
    lastAssistantMessage: process.env.OMC_NOTIFY_LAST_REPLY === "1"
      ? boundLastAssistantMessage(lastMessage) ?? undefined
      : undefined,
  });
}

// Whether notify() would send session-stop, following getNotificationConfig and the opt-in check in notify(): OMC_NOTIFY is not
// "0", the section is the profile named by OMC_NOTIFY_PROFILE when it exists (else notifications, plus the presence profiles
// when the variable is unset, since their state is not read here), and an enabled section must enable the event, where the
// hook file's boolean value replaces it when that file is enabled. A missing or broken file counts as off; notify() decides.
function sessionStopSwitchedOn() {
  if (process.env.OMC_NOTIFY === "0") return false;
  const config = readJsonFile(join(getClaudeConfigDir(), ".omc-config.json"));
  const profiles = config?.notificationProfiles;
  const profileName = process.env.OMC_NOTIFY_PROFILE;
  let candidates;
  if (profileName) {
    candidates = [profiles?.[profileName] || config?.notifications];
  } else {
    candidates = [config?.notifications];
    const active = process.env.OMC_PRESENCE_PROFILE_ACTIVE?.trim();
    const away = process.env.OMC_PRESENCE_PROFILE_AWAY?.trim();
    if (active && away) candidates.push(profiles?.[active], profiles?.[away]);
  }
  const enabled = candidates.filter((section) => section?.enabled === true);
  if (enabled.length === 0) return false;
  const hook = readJsonFile(process.env.OMC_HOOK_CONFIG || join(getClaudeConfigDir(), "omc_config.hook.json"));
  const hookValue = hook?.enabled ? hook?.events?.["session-stop"]?.enabled : undefined;
  return enabled.some((section) => (typeof hookValue === "boolean" ? hookValue : section.events?.["session-stop"]?.enabled) === true);
}

function dispatchSessionStop(mode, iteration, maxIterations, sessionId, directory) {
  return dispatchNotificationInBackground("session-stop", {
    sessionId,
    projectPath: directory,
    profileName: process.env.OMC_NOTIFY_PROFILE,
    activeMode: mode,
    iteration,
    maxIterations,
  });
}

// The mark is written by the Stop that sends the message, into the mode state it already writes. A mark older than the
// start of the current run comes from an earlier run: a new autopilot state is merged over the old one and keeps its mark.
function stopNotifiedThisRun(state) {
  if (!state?.stop_notified_at) return false;
  const started = parseTimestamp(state.started_at);
  if (started === null) return true;
  const marked = parseTimestamp(state.stop_notified_at);
  return marked !== null && marked >= started;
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
// A delegated subagent counts as pending owned async work while its tracking
// entry stays "running". Bound by 30 min so an orphaned entry (subagent killed
// without SubagentStop) eventually releases the gate; over-suppression is the
// benign direction (the agent stops cleanly instead of being nagged mid-work).
const RUNNING_SUBAGENT_STALE_MS = 30 * 60 * 1000;
const CANCEL_SIGNAL_TTL_MS = 30_000;
const CANCEL_SIGNAL_CLOCK_SKEW_MS = 5_000;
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
const ULTRAGOAL_TERMINAL_PHASES = new Set([
  "complete",
  "completed",
  "done",
  "all-done",
  "all_done",
  "failed",
  "cancelled",
  "canceled",
  "aborted",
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

function hasRunningSubagent(trackingPath) {
  // The subagent tracker (SubagentStart/SubagentStop hooks) writes
  // subagent-tracking-state.json via resolveSessionStatePaths, so callers pass
  // the same resolved read path (#5148). A "running" entry means a delegated
  // agent is still working, so persistent modes must not inject a "stalled"
  // reinforcement while we wait for it (mirrors the background-task gate).
  const tracking = readJsonFile(trackingPath);
  const agents = Array.isArray(tracking?.agents) ? tracking.agents : [];
  return agents.some((agent) => {
    if (agent?.status !== "running") return false;
    return isFreshTimestamp(agent.started_at, RUNNING_SUBAGENT_STALE_MS);
  });
}

function hasPendingOwnedAsyncWork(stateDir, sessionId, subagentTrackingPath, data) {
  // OMC_BG_JOBS_GATE=1: when the host lists its background jobs or session crons, the host decides. The HUD and the
  // tracker are read only when the host lists neither.
  if (process.env.OMC_BG_JOBS_GATE === "1" && (listsHostWork(data.background_tasks) || listsHostWork(data.session_crons))) {
    return hostListsPendingWork(data);
  }
  return (
    hasPendingBackgroundTask(stateDir, sessionId) ||
    hasRunningSubagent(subagentTrackingPath) ||
    hasPendingScheduledWakeup(stateDir, sessionId)
  );
}

// `omc team wait` running in the background wakes the leader when the team needs it, so the turn may end.
function waitsOnTeam(data) {
  return Array.isArray(data.background_tasks) && data.background_tasks.some((task) =>
    task?.type === "shell" && task.status === "running" && /\bteam\s+wait\b/.test(String(task.command ?? "")));
}

// A Stop field the host fills in: a list, an object or a count (the shapes nonEmptyWait reads).
function listsHostWork(value) {
  return (value !== null && typeof value === "object") || typeof value === "number";
}

// The host decides for the gate: the same reading of background_tasks and session_crons as the Stop wait (waitsOnBackgroundWork).
function hostListsPendingWork(data) {
  return waitsOnBackgroundWork(data);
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

  const preferred = state.awaiting_confirmation_set_at;
  const timestamp = typeof preferred === "string" && preferred.trim()
    ? preferred
    : typeof state.started_at === "string" && state.started_at.trim()
      ? state.started_at
      : null;
  if (!timestamp) {
    return false;
  }

  const timestampMs = new Date(timestamp).getTime();
  const ageMs = Date.now() - timestampMs;
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < AWAITING_CONFIRMATION_TTL_MS;
}

// paused_at (written by the autopilot skill before a pause, set to null on resume): a string that Date.parse reads pauses the run.
// Missing, null or unparsable means not paused.
function isAutopilotPaused(state) {
  return typeof state?.paused_at === "string" && !Number.isNaN(Date.parse(state.paused_at));
}

function getAutopilotPhase(state) {
  const rawPhase = state?.phase ?? state?.current_phase ?? "unspecified";
  return typeof rawPhase === "string" && rawPhase.trim()
    ? rawPhase.trim().toLowerCase()
    : "unspecified";
}

// keyword-detector persists this in place of a prompt that was only a pasted
// system echo; a state carrying it has no user request to resume (#4250).
const PASTED_ECHO_PROMPT_SENTINEL = "(prompt omitted: pasted system echo)";

function isAutopilotRoutingEchoPrompt(promptText) {
  return /^\[MAGIC KEYWORDS?(?: DETECTED)?:\s*AUTOPILOT\s*\]\s*$/i.test(promptText) ||
    /^\/(?:oh-my-claudecode:|omc:)?autopilot(?:\s+execute)?\s*$/i.test(promptText) ||
    promptText === PASTED_ECHO_PROMPT_SENTINEL;
}

function isOrphanedAutopilotRoutingEchoState(state) {
  if (!state || typeof state !== "object") return false;
  if (hasNamedWorkflowMarkers(state)) return false;

  const phase = getAutopilotPhase(state);
  if (phase && phase !== "unspecified") return false;

  const promptText = [
    state.originalIdea,
    state.original_idea,
    state.original_prompt,
    state.prompt,
    state.task_description,
  ]
    .filter((value) => typeof value === "string")
    .join("\n")
    .trim();

  return isAutopilotRoutingEchoPrompt(promptText);
}

function clearLoadedStateFile(loaded) {
  const statePath = loaded?.path;
  const expectedSnapshot = loaded?.state ? JSON.stringify(loaded.state) : null;
  if (!statePath || !expectedSnapshot || !existsSync(statePath)) return false;

  let cleared = false;
  try {
    const locked = withStateFileLockSync(statePath, () => {
      const current = readJsonFile(statePath);
      if (current && JSON.stringify(current) === expectedSnapshot && existsSync(statePath)) {
        unlinkSync(statePath);
        cleared = true;
      }
    });
    if (!locked.acquired) process.stderr.write(`${lockFailureReason('Orphaned state cleanup')}\n`);
  } catch {
    // Best effort: failing to clean an orphan should not re-arm stop blocking.
  }
  return cleared;
}

/**
 * Normalize a path for comparison.
 */
function normalizePath(p) {
  if (!p) return "";
  let normalized = resolve(p);
  normalized = normalize(normalized);
  normalized = normalized.replace(/[/\\]+$/, "");
  if (process.platform === "win32") {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/**
 * The root of the git worktree that holds `directory`: its nearest ancestor with a .git entry, found without spawning git.
 * A directory outside git is its own root. Two worktrees of one repository have two roots.
 */
function worktreeRootOf(directory) {
  if (!directory) return "";
  const start = resolve(directory);
  for (let cursor = start; ; cursor = dirname(cursor)) {
    if (existsSync(join(cursor, ".git"))) return normalizePath(cursor);
    if (dirname(cursor) === cursor) return normalizePath(start);
  }
}

/**
 * Check if a state belongs to the current project: the worktree root of its project_path is the worktree root of the directory.
 */
function isStateForCurrentProject(
  state,
  currentDirectory,
  isGlobalState = false,
) {
  if (!state) return true;

  if (!state.project_path) {
    if (isGlobalState) {
      return false;
    }
    return true;
  }

  return worktreeRootOf(state.project_path) === worktreeRootOf(currentDirectory);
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
function refreshTeamWaitHeartbeats(directory, omcRoot, stateDir, globalStateDir, sessionId, hasValidSessionId) {
  try {
    const autopilot = readStateFileWithSession(stateDir, globalStateDir, "autopilot-state.json", sessionId);
    if (isSessionCancelInProgress(stateDir, sessionId, autopilot.path, { directory, isGlobal: autopilot.isGlobal, hasValidSessionId }).active) return;
    const liveChecks = {
      "ralph-state.json": () => true,
      "autopilot-state.json": () => true,
      "ultragoal-state.json": (state) => !isUltragoalTerminalState(state, omcRoot),
      "team-state.json": (state) => normalizeTeamPhase(state) !== null,
      "omc-teams-state.json": (state) => normalizeTeamPhase(state) !== null,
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

function normalizePhaseValue(value) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim().toLowerCase()
    : "";
}

function isUltragoalTerminalState(state, omcRoot) {
  if (!state || typeof state !== "object") return false;
  if (state.active === false) return true;
  if (typeof state.completed_at === "string" && state.completed_at.length > 0) return true;
  if (state.all_done === true || state.done === true) return true;

  const phase = normalizePhaseValue(state.current_phase ?? state.phase ?? state.status);
  if (phase && ULTRAGOAL_TERMINAL_PHASES.has(phase)) return true;

  // The plan-aware judgement (the plan the state names, or the only plan under plans/, and the plan's own verdict) runs with
  // OMC_JEV_STOP_PROGRESS=1 or when the state names a plan. Otherwise the legacy goals.json decides, as before.
  const planAware = stopProgressEnabled() || hasPlanId(state.plan_id);
  const planDir = planAware ? ultragoalPlanDir(omcRoot, state.plan_id) : join(omcRoot, "ultragoal");
  return ultragoalPlanTerminal(readJsonFile(join(planDir, "goals.json")), planAware);
}

function getUltragoalObjective(state, omcRoot) {
  const candidates = [
    state?.claude_goal_objective,
    state?.claudeGoalObjective,
    state?.codex_objective,
    state?.codexObjective,
    state?.goal_objective,
    state?.goalObjective,
    state?.objective,
    state?.prompt,
    state?.original_prompt,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const plan = readJsonFile(join(omcRoot, "ultragoal", "goals.json"));
  if (typeof plan?.claudeObjective === "string" && plan.claudeObjective.trim()) return plan.claudeObjective.trim();
  if (typeof plan?.aggregateCompletion?.objective === "string" && plan.aggregateCompletion.objective.trim()) {
    return plan.aggregateCompletion.objective.trim();
  }
  const activeGoal = Array.isArray(plan?.goals) ? plan.goals.find((goal) => goal?.status === "in_progress") : null;
  if (typeof activeGoal?.objective === "string" && activeGoal.objective.trim()) return activeGoal.objective.trim();
  return "";
}

// --- Ultragoal Stop progress release (opt-in via OMC_JEV_STOP_PROGRESS) ---

// The ultragoal Stop block with the progress condition and the acknowledged
// blocked exit is opt-in: without OMC_JEV_STOP_PROGRESS=1 the Stop block is
// exactly the pre-existing behavior (the reinforcement counter up to
// max_reinforcements, no progress condition, no persisted progress state).
function stopProgressEnabled() {
  return String(process.env.OMC_JEV_STOP_PROGRESS ?? "").trim() === "1";
}

// OMC_JEV_STOP_BACKGROUND_WAIT=1 (inside the OMC_JEV_STOP_PROGRESS=1 branch): a Stop while the session waits on its own
// background work is released without spending the block counter. Any other value leaves the progress branch unchanged.
function stopBackgroundWaitEnabled() {
  return String(process.env.OMC_JEV_STOP_BACKGROUND_WAIT ?? "").trim() === "1";
}

// OMC_JEV_STOP_CONTEXT_OUTPUT=1: the ultragoal Stop block carries its text in hookSpecificOutput.additionalContext
// instead of reason. Any other value keeps reason.
function stopContextOutputEnabled() {
  return String(process.env.OMC_JEV_STOP_CONTEXT_OUTPUT ?? "").trim() === "1";
}

function nonEmptyWait(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return typeof value === "number" && value > 0;
}

// The Stop payload waits on background work when background_tasks or session_crons is a non-empty array, a non-empty
// object or a positive count.
function waitsOnBackgroundWork(data) {
  return nonEmptyWait(data?.background_tasks) || nonEmptyWait(data?.session_crons);
}

// Opens a workflow stage block that the delta replaces with a reminder: the stage is not done, and its full text is in the file the reminder names.
const WORKFLOW_STAGE_LEAD = "[AUTOPILOT WORKFLOW] Stage not complete. Continue the stage. Its full instruction is in the file named below; read it if it is not in your context.";
// Opt-in delta delivery (OMC_CONTEXT_DELTA=1) of the fixed text of a Stop block: the full text or a reminder (lib/context-delivery.mjs).
// Off, or without a valid session, the text goes out as it is. A failed delivery (an unwritable state root) sends the full text, so the
// Stop is never broken by the switch. `lead` goes in front of a reminder only; the full text goes out as it is.
async function deliveredStopText(directory, sessionId, key, fixed, lead = "") {
  if (process.env.OMC_CONTEXT_DELTA !== "1" || !sessionId) return fixed;
  try {
    const { deliverContext } = await import(pathToFileURL(join(__dirname, "lib", "context-delivery.mjs")).href);
    const text = await deliverContext({ stateRoot: await resolveOmcStateRoot(directory), session: sessionId, key, fixed });
    return lead && text !== fixed ? `${lead}\n${text}` : text;
  } catch {
    return fixed;
  }
}

// The ultragoal Stop block output: reason by default, additionalContext with OMC_JEV_STOP_CONTEXT_OUTPUT=1.
function stopBlockOutput(reason) {
  if (stopContextOutputEnabled()) return { decision: "block", hookSpecificOutput: { hookEventName: "Stop", additionalContext: reason } };
  return { decision: "block", reason };
}

// With OMC_JEV_STOP_PROGRESS=1 the Stop rows go to denials.jsonl in the Jev log directory (the writer never throws): a
// release row and an end row for the ultragoal release at the progress threshold, at the reinforcement ceiling and on the
// acknowledged blocked exit. The other releases of the Stop write no row.
const STOP_GUARD = "ultragoal-stop";
function writeStopReleaseRow({ action, blocksWithoutProgress, totalBlocks, reasonCode }, sessionId, stateDir, maxReinforcements) {
  return writeDenialRow({
    kind: "release", session_id: sessionId || null, agent_id: null,
    guard: STOP_GUARD, key: keyHash(`${STOP_GUARD}|${action}`), n: blocksWithoutProgress ?? null, sessionCount: totalBlocks || null,
    k: MAX_BLOCKS_WITHOUT_PROGRESS + 1, maxSession: maxReinforcements || 50,
    degree: 0, result: "passed", action, reason_code: reasonCode || "stop_release",
    effectiveness: null, state: "ok", tool_name: null, tool_use_id: null,
  }, denialLogDir(stateDir));
}
function writeStopEndRow(endType, totalBlocks, sessionId, stateDir) {
  return writeDenialRow({
    kind: "end", session_id: sessionId || null, agent_id: null,
    guard: STOP_GUARD, key: keyHash(`${STOP_GUARD}|${endType}`), sessionCount: totalBlocks || 0,
    degree: 0, result: "passed", action: endType, reason_code: "stop_release",
    effectiveness: null, state: "ok", tool_name: null, tool_use_id: null,
  }, denialLogDir(stateDir));
}

// A provider process (the OMC_PROVIDER marker of the provider settings, see docs/PROVIDER-WORKERS.md) that has crossed
// the threshold of blocks without progress gets the blocked text instead of a release, and the series ends at the
// reinforcement ceiling at the latest. Only inside the OMC_JEV_STOP_PROGRESS=1 branch.
function isProviderProcess() {
  return Boolean(process.env.OMC_PROVIDER);
}

// The progress state of the current block series, kept in the ultragoal state
// (tolerant read: a broken state restarts the counter, a dependency failure
// must not trap the session).
function readStopProgressState(state) {
  const p = (state?.stopProgress && typeof state.stopProgress === "object" && !Array.isArray(state.stopProgress)) ? state.stopProgress : null;
  return {
    progress: new ProgressState(p?.progress),
    hash: typeof p?.hash === "string" ? p.hash : "",
    blocks: typeof p?.blocks === "number" && Number.isFinite(p.blocks) && p.blocks >= 0 ? Math.floor(p.blocks) : 0,
    ts: typeof p?.ts === "number" && Number.isFinite(p.ts) ? p.ts : 0,
    totalBlocks: typeof p?.totalBlocks === "number" && Number.isFinite(p.totalBlocks) ? Math.floor(p.totalBlocks) : 0,
    parts: readWorkParts(p?.parts),
    window: readCadenceWindow(p?.window),
  };
}

// Ledger events that change the state of a goal. Notes (annotate_ledger, rejected steering) and
// blocker classifications are not progress: a series of notes must not reset the Stop block counter.
const GOAL_STATE_CHANGE_EVENTS = new Set(["goal_started", "goal_completed", "goal_failed", "goal_review_blocked"]);

function countLedgerGoalStateChanges(ledgerText) {
  let count = 0;
  for (const line of ledgerText.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== "object") continue;
    if (GOAL_STATE_CHANGE_EVENTS.has(entry.event)) count += 1;
    else if (entry.event === "steering_accepted" && entry.steeringKind !== "annotate_ledger") count += 1;
  }
  return count;
}

// The work-state hash: git status over the paths this session saved plus
// the count of goal state changes in the plan ledger. Guard denials are out of the hash
// (a denial is not progress). The previous parts are kept past a git error
// or timeout, and only a successful read replaces a part.
function workStateHash(directory, planDir, sessionPaths, previous) {
  const prev = (previous && typeof previous === "object" && !Array.isArray(previous)) ? previous : {};
  let gitPart = typeof prev.git === "string" ? prev.git : "";
  let ledgerPart = typeof prev.ledger === "string" ? prev.ledger : "";
  const paths = Array.isArray(sessionPaths) ? sessionPaths.filter((s) => typeof s === "string" && s.trim()).slice(-64) : [];
  if (paths.length) {
    try {
      const r = spawnSync("git", ["-C", directory, "status", "--porcelain", "--", ...paths], { timeout: 3000, encoding: "utf8", windowsHide: true });
      if (r.status === 0 && typeof r.stdout === "string") gitPart = "git=" + r.stdout.trim().slice(0, 4000);
    } catch { /* git missing or failing: the previous part stays */ }
  }
  try {
    const ledger = readFileSync(join(planDir, "ledger.jsonl"), "utf8");
    ledgerPart = "ledger=" + countLedgerGoalStateChanges(ledger);
  } catch { /* no ledger: the previous part stays */ }
  return {
    hash: createHash("sha256").update([gitPart, ledgerPart].join("\n")).digest("hex").slice(0, 16),
    parts: { git: gitPart, ledger: ledgerPart },
  };
}

const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024; // the transcript tail read for the calls between two Stop blocks

// Classify the calls between two Stop blocks from the transcript tail; any
// read failure means no data (the counter then counts without progress).
function classifySinceBlock(transcriptPath, fromTsMs, progress) {
  const none = { calls: 0, progress: false };
  if (!transcriptPath || typeof transcriptPath !== "string") return none;
  let fd = -1;
  try {
    const size = statSync(transcriptPath).size;
    if (!size) return none;
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    fd = openSync(transcriptPath, "r");
    readSync(fd, buf, 0, length, size - length);
    closeSync(fd);
    fd = -1;
    return classifyTranscript(buf.toString("utf8"), progress, fromTsMs);
  } catch {
    if (fd >= 0) { try { closeSync(fd); } catch { /* already closed */ } }
    return none;
  }
}

// --- Long-task cadence hint (opt-in via OMC_CADENCE_HINT=1) ---

// Ralph, autopilot and team keep the windows of their last continuations in their state (`cadence`); ultragoal keeps its
// windows in stopProgress.window. A window is the work between two blocks of the mode. Without the switch none of this
// runs and no state field is written.
const CADENCE_WAIT_MESSAGE = "[WAIT] A subagent is still running; the next step waits for its result.";

function cadenceHintEnabled() {
  return String(process.env.OMC_CADENCE_HINT ?? "").trim() === "1";
}

function readWorkParts(value) {
  return (value && typeof value === "object" && !Array.isArray(value))
    ? { git: typeof value.git === "string" ? value.git : "", ledger: typeof value.ledger === "string" ? value.ledger : "" }
    : { git: "", ledger: "" };
}

function readCadenceWindow(value) {
  return Array.isArray(value) ? value.slice(-CADENCE_WINDOW) : [];
}

function appendCadenceWindow(window, entry) {
  return [...window, entry].slice(-CADENCE_WINDOW);
}

// One block of ralph, autopilot or team with the switch on: the window of the calls since the mode's previous block and the
// record to keep in the state. The first block has no previous block, so its window is unknown (no calls).
function cadenceStep(prev, { transcriptPath, directory }) {
  const record = (prev && typeof prev === "object" && !Array.isArray(prev)) ? prev : {};
  const progress = new ProgressState(record.progress);
  const since = typeof record.ts === "number" && record.ts > 0
    ? classifySinceBlock(transcriptPath, record.ts, progress)
    : { calls: 0, progress: false };
  // These modes read no ultragoal plan: the ledger part stays as it was, and the hash covers the saved paths only.
  const work = workStateHash(directory, null, progress.state().paths, readWorkParts(record.parts));
  const moved = typeof record.hash === "string" && record.hash !== "" && work.hash !== record.hash;
  return {
    ts: Date.now(),
    hash: work.hash,
    parts: work.parts,
    progress: progress.state(),
    window: appendCadenceWindow(readCadenceWindow(record.window), { calls: since.calls, progress: since.progress || moved }),
  };
}

// The line appended to a block reason: a wait note while a subagent holds the step, the delivery nudge after two thin
// continuations, nothing otherwise. The open task items are read here, only when a block is built.
async function cadenceReasonLine(window, { trackingPath, data, sessionId }) {
  const openTodos = await openTaskCount(data, sessionId);
  const hint = cadenceHint({ series: window, openTodos, agentsRunning: hasRunningSubagent(trackingPath) });
  if (hint.class === "blocked") return `\n${CADENCE_WAIT_MESSAGE}`;
  if (hint.class === "thin_progress") {
    return `\n[CADENCE] ${trailingThinStreak(window)} continuations without a saved file, test run or checkpoint. Next turn: finish one whole story to its evidence (level=delivery) instead of reporting status.`;
  }
  return "";
}

// Open items (pending or in progress) of the main task list, read only; null when the list is not in use.
async function openTaskCount(data, sessionId) {
  if (process.env.OMC_TASK_LIST !== "1") return null;
  try {
    const taskList = await import(pathToFileURL(join(__dirname, "lib", "jev-task-list.mjs")).href);
    const record = taskList.readList(sessionId, taskList.MAIN, await taskList.hookEnv(data));
    if (!record || !Array.isArray(record.items)) return null;
    return record.items.filter((item) => item.status === "pending" || item.status === "in_progress").length;
  } catch {
    return null;
  }
}

function isSessionCancelInProgress(stateDir, sessionId, currentAutopilotPath, cancellationContext) {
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

function isEnforceableAutopilotCancellationTarget(state, directory, isGlobal, hasValidSessionId, sessionId) {
  if (!state?.active || isAwaitingConfirmation(state) || (isStaleState(state) && !hasNamedWorkflowMarkers(state))) return false;
  if (!isStateForCurrentProject(state, directory, isGlobal)) return false;
  if (hasValidSessionId ? state.session_id !== sessionId : state.session_id && state.session_id !== sessionId) return false;
  return getAutopilotPhase(state) !== "complete";
}

function isCurrentAutopilotState(state, directory, isGlobal, hasValidSessionId, sessionId) {
  if (!isStateForCurrentProject(state, directory, isGlobal)) return false;
  return hasValidSessionId ? state?.session_id === sessionId : !state?.session_id || state.session_id === sessionId;
}

function shouldWriteStateBack(path) {
  return Boolean(path && existsSync(path));
}

function isValidSessionId(sessionId) {
  return typeof sessionId === "string" && SESSION_ID_ALLOWLIST.test(sessionId);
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
async function readPendingVerificationRequest(directory, omcRoot, sessionId, { includeSettled = false } = {}) {
  if (sessionId) {
    try {
      const { sessionScopedPath } = await resolveSessionStatePathsForHook(
        directory,
        "ralph-verification",
        sessionId,
      );
      const state = sessionScopedPath ? readJsonFile(sessionScopedPath) : null;
      return state && (includeSettled || state.pending === true) ? state : null;
    } catch {
      return null;
    }
  }

  const state = readJsonFile(join(omcRoot, "ralph-verification.json"));
  return state && (includeSettled || state.pending === true) ? state : null;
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
  // If continue:false with stopReason, pass it through (workflow failure case)
  if (parsed.continue === false && typeof parsed.stopReason === "string") {
    return { continue: false, stopReason: parsed.stopReason };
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

  // One shared deadline. hooks.json allows 20s for this script and the run.cjs
  // supervisor 19.5s, so a second candidate must not get a fresh budget; a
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

// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the Ralph task line and the /goal objective in Stop blocks are
// cleaned only when the switch is on. main() loads the module; with the switch off nothing is imported.
let contextText = null;
// Texts that a Stop output asks the model to give back exactly (the /goal objective): cleanHookOutput does not cut them.
const wholeTexts = [];

// With the switch on, every text that a Stop output carries is cleaned and bounded here, at the one place where the hook emits, so
// that no branch (a delegation to the bridge, a fallback, a tool error notice, a workflow stage prompt) can skip it. With the
// switch off the output is written as it is.
// A release (an output that lets the Stop through) ends the turn, and the turn is recorded in the session coordinator's log from
// here, so every release path records it, not only the last one. A block never ends the turn. turnEnds: false is for the releases
// that leave the turn open (owned async work still running, the Stop background wait). Before stopInput is read (skip path, safety timer during
// module load) it is null, so nothing is recorded and no ReferenceError is thrown.
/** Channel stream end row (OMC_CHANNEL_STREAM): every exit that lets the turn end writes it, so the reply daemon settles the draft. */
function recordChannelStopRow() {
  try {
    channelStreamRows?.recordChannelStreamRow("Stop", stopInput, stopInput.cwd || stopInput.directory || process.cwd());
  } catch { /* never breaks the hook */ }
}

function recordTurnEnd() {
  if (turnRecorded || !stopInput) return;
  turnRecorded = true;
  recordTurnCompleted(stopInput); // a no-op unless the session is coordinated or registered; never throws
  if (recoveryRoot) recordRecoveryTurnEnd(recoveryRoot, stopInput.session_id || stopInput.sessionId || '');
}

// The questions of this session that no Stop named yet, as one line (OMC_WISHLIST=1; set at the start of a Stop). A block keeps
// the turn running, so it names nothing.
let askStop = null;

function askStopMessage() {
  if (!askStop) return "";
  try {
    const named = askStop.wishlist.claimOpenAskStopList(askStop.omcRoot, askStop.sessionId);
    return named.length > 0 ? askStop.wishlist.askStopText(named) : '';
  } catch {
    return "";
  }
}

// The open question of a worker that this Stop has not shown yet. Set once the modes may decide the Stop.
let teamQuestion = null;
function withTeamQuestion(output) {
  if (!teamQuestion || (output?.decision !== "block" && output?.continue !== true)) return output;
  const { text, path: recordPath, messageIds, commit } = teamQuestion;
  teamQuestion = null;
  // Under the dispatcher (scripts/stop-dispatch.mjs) the block carries the question for the dispatcher to record after it prints the
  // answer, so a failed write still shows the question. Otherwise the question is recorded here, and a failed write releases the Stop.
  let field = {};
  if (isStopPrimaryEnabled()) {
    const shownText = contextText ? contextText.cleanHookOutput({ reason: text }, { whole: wholeTexts }).reason : text;
    field = { teamQuestion: { text: shownText, path: recordPath, messageIds } };
  } else if (!commit()) {
    return output;
  }
  if (output.decision === "block") return { ...output, reason: [output.reason, text].filter(Boolean).join("\n\n"), ...field };
  // A release turned into a block keeps its system message and the autopilot cap note, which emit() adds only to releases.
  const systemMessage = [output.systemMessage, autopilotCapNote].filter(Boolean).join("\n");
  return { decision: "block", reason: text, ...(systemMessage ? { systemMessage } : {}), ...field };
}

function emit(output, { turnEnds = true } = {}) {
  if (terminalExitStarted) return;
  output = withTeamQuestion(output);
  stopBlocking = output?.decision === 'block';
  if (turnEnds && autopilotCapNote && !stopBlocking && output?.continue === true) {
    output = { ...output, systemMessage: [output.systemMessage, autopilotCapNote].filter(Boolean).join("\n") };
  }
  if (turnEnds && !stopBlocking) {
    const askLine = askStopMessage();
    if (askLine) output = { ...(output ?? {}), systemMessage: [output?.systemMessage, askLine].filter(Boolean).join("\n") };
  }
  console.log(JSON.stringify(contextText ? contextText.cleanHookOutput(output, { whole: wholeTexts }) : output));
  if (turnEnds && stopInput && output?.decision !== "block") recordChannelStopRow();
  // A release (continue true) and a stop of the host (continue false) both end the turn; a block keeps it running.
  if (turnEnds && (output?.continue === true || output?.continue === false) && output.decision !== "block") recordTurnEnd();
}

// The reviewer prompt that the bridge composes quotes the original task, the completion claim and the earlier reviewer feedback
// verbatim. With the switch on they are cut here, where the hook knows them (the bridge is not changed), and emit() then cleans
// and bounds the whole message. The story id in the approval tag has to be copied exactly: it is written as a JSON string when
// it holds a removed character.
const DELEGATED_QUOTE_LIMITS = [["original_task", 2000], ["completion_claim", 1000], ["architect_feedback", 2000]];
async function boundDelegated(delegated, { directory, omcRoot, sessionId, task }) {
  if (!contextText || !delegated) return delegated;
  // The bridge may have settled the request while it answered (a rejection prompt quotes the same fields), so a settled one counts.
  const request = await readPendingVerificationRequest(directory, omcRoot, sessionId, { includeSettled: true });
  const substitutions = [];
  const quote = (value, limit) => {
    if (typeof value === "string" && value.length > limit) substitutions.push([value, contextText.cutText(value, limit)]);
  };
  for (const [field, limit] of DELEGATED_QUOTE_LIMITS) quote(request?.[field], limit);
  quote(task, DELEGATED_QUOTE_LIMITS[0][1]);
  // The story id has to be copied exactly, so emit() does not cut it either, in the form in which it stands in the tag.
  if (typeof request?.story_id === "string" && request.story_id) wholeTexts.push(contextText.escapeIdentifier(request.story_id));
  return contextText.cleanHookOutput(delegated, { identifiers: [request?.story_id], substitutions });
}

// --- Task list Stop reminder (opt-in: OMC_TASK_LIST=1 and OMC_TASK_LIST_STOP=1) ---

// Ids of the tasks that the native task store still holds as incomplete. Without the built dist the check is not there, so none is confirmed.
async function nativeIncompleteTaskIds(sessionId) {
  try {
    const { checkIncompleteTasks } = await import(pathToFileURL(join(__dirname, "..", "dist", "hooks", "todo-continuation", "index.js")).href);
    return new Set(checkIncompleteTasks(sessionId).tasks.map((task) => task.id));
  } catch {
    return new Set();
  }
}

// A task that waits for a gate is not open work while the event is still awaited. The state is written by `omc gate check --tasks`.
// A timer waits until its time only when that time is within TIMER_WAIT_HORIZON_MS from now, unless the gate check has settled it (satisfied,
// failed or expired). A later timer counts as open work, so a far-future timer cannot hide the task. A GitHub gate waits only once a check has
// seen it open: a gate that nobody checked does not hide the task, so an agent cannot park its own work behind a gate no one evaluates.
// The gate is read only with OMC_GRAPH_WAITS=1.
const TIMER_WAIT_HORIZON_MS = 24 * 60 * 60 * 1000;

function gateWaits(gate) {
  if (process.env.OMC_GRAPH_WAITS !== "1" || gate === undefined) return false;
  if (gate.type === "timer") {
    if (gate.state === "satisfied" || gate.state === "failed" || gate.state === "expired") return false;
    const remaining = Date.parse(gate.until) - Date.now();
    return remaining > 0 && remaining <= TIMER_WAIT_HORIZON_MS;
  }
  return gate.state === "open";
}

// The reason of the task-list Stop reminder, or null when this Stop is released. The reminders are counted in the marks of the session per
// version of the main list (its `updates`), so a change of the list starts the count again and one version gets at most STOP_REMINDERS_MAX blocks.
async function taskListStopReminder(data, sessionId) {
  if (process.env.OMC_TASK_LIST !== "1" || process.env.OMC_TASK_LIST_STOP !== "1") return null;
  if (data.stop_hook_active === true) return null;
  const taskList = await import(pathToFileURL(join(__dirname, "lib", "jev-task-list.mjs")).href);
  if (taskList.skipped("stop")) return null;
  // An assistant that asks the user is waiting for an answer, not leaving work undone.
  if (boundLastAssistantMessage(data.last_assistant_message)?.endsWith("?")) return null;
  const env = await taskList.hookEnv(data);
  const record = taskList.readList(sessionId, taskList.MAIN, env);
  if (!record || !Array.isArray(record.items)) return null;
  const open = [];
  let native = null;
  for (const [index, item] of record.items.entries()) {
    if (item.status !== "pending" && item.status !== "in_progress") continue;
    if (gateWaits(item.gate)) continue;
    if (item.id !== undefined) {
      native ??= await nativeIncompleteTaskIds(sessionId);
      if (!native.has(item.id)) continue;
    }
    open.push({ n: index + 1, content: item.content, status: item.status });
  }
  if (open.length === 0) return null;
  const updates = Number.isInteger(record.updates) ? record.updates : 0;
  const marks = await import(pathToFileURL(join(__dirname, "lib", "task-list-marks.mjs")).href);
  const notes = await import(pathToFileURL(join(__dirname, "lib", "task-list-notes.mjs")).href);
  let reminder = null;
  const saved = marks.updateMarks(sessionId, env, (current) => {
    const count = current.stop?.updates === updates && Number.isInteger(current.stop?.count) ? current.stop.count : 0;
    if (count >= notes.STOP_REMINDERS_MAX) return current;
    reminder = count + 1;
    return { ...current, stop: { updates, count: reminder } };
  });
  if (!saved || reminder === null) return null;
  return notes.stopReminder(open, reminder);
}

// Opt-in background limit (permissions.maxBackgroundTasks, OMC_MAX_BACKGROUND_TASKS; scripts/lib/background-limit.mjs): the bash slots the host no longer lists as running are freed.
// It changes no stop decision. Fail-open. The library is imported and the limit read only when the session's state file exists: the file is
// written only once the limit has taken a slot, and without it there is nothing to settle.
async function reconcileBackgroundSlots(data) {
  try {
    const directory = data.cwd || data.directory || process.cwd();
    const sessionId = data.session_id || data.sessionId;
    if (typeof sessionId !== "string" || sessionId === "") return;
    const omcRoot = await resolveOmcStateRoot(directory);
    // The file the library keeps (sessionDirPath(omcRoot, sessionId, BACKGROUND_TASKS_FILE)), named here without importing the library.
    const { sessionDirPath } = await import(pathToFileURL(join(__dirname, "lib", "agent-result-store.mjs")).href);
    const stateFile = sessionDirPath(omcRoot, sessionId, "background-tasks.json");
    if (stateFile === undefined || !existsSync(stateFile)) return;
    const { backgroundTaskLimit, reconcileWithHost } = await import(pathToFileURL(join(__dirname, "lib", "background-limit.mjs")).href);
    if (backgroundTaskLimit(directory, process.env) === null) return;
    reconcileWithHost(omcRoot, sessionId, data.background_tasks);
  } catch { /* fail-open: the stop decision does not depend on the limit */ }
}

// A team worker whose turn ends normally has no provider error left: its provider-failure file is removed
// (scripts/lib/team-worker-reports.mjs). It runs only when OMC_TEAM_WORKER is set and OMC_TEAM_WORKER_REPORTS is exactly 1; the
// library is imported only then. Fail-open: the stop decision does not depend on it.
async function clearWorkerProviderFailure() {
  if (!process.env.OMC_TEAM_WORKER || process.env.OMC_TEAM_WORKER_REPORTS !== "1") return;
  try {
    const { clearProviderFailure } = await import(pathToFileURL(join(__dirname, "lib", "team-worker-reports.mjs")).href);
    clearProviderFailure(process.env);
  } catch { /* fail-open */ }
}

async function main() {
  if (yieldToDispatcher()) return;
  try {
    if (shouldSkipPersistentModeHook()) {
      writeSafeContinue();
      return;
    }
    contextText = await loadContextText();
    const input = await readStdin();
    let data = {};
    try {
      data = JSON.parse(input);
    } catch {
      writeSafeContinue();
      return;
    }
    stopInput = data;
    await clearWorkerProviderFailure();
    await reconcileBackgroundSlots(data);
    // The turn ended: no permission, question or idle prompt of it is pending any more, whether or not this Stop blocks.
    clearDeckEntry(data.session_id || data.sessionId);
    if (process.env.OMC_CHANNEL_STREAM) {
      try {
        channelStreamRows = await import("./lib/progress-draft.mjs");
      } catch { /* never breaks the hook */ }
    }
    herdrStopInput = data;
    setJevSessionId(data.session_id || data.sessionId, data.agent_id || data.agentId);

    // The stop_hook_active guard runs after the Ralph state read: a forced
    // continuation re-enters here carrying the reviewer's verdict, and that
    // verdict still has to be consumed. See the guard below.

    await setJevHookContext(data);

    // Stop supplies the assistant response text directly; only load the
    // existing detector when this advisory point is explicitly enabled.
    await recordLearnerExtractionShadow(data);

    const directory = data.cwd || data.directory || process.cwd();
    const sessionIdRaw = data.sessionId || data.session_id || data.sessionid || "";
    const sessionId = sanitizeSessionId(sessionIdRaw);
    const hasValidSessionId = isValidSessionId(sessionIdRaw);
    const omcRoot = await resolveOmcStateRoot(directory);
    recoveryRoot = omcRoot;
    if (keepsUsageLedger()) {
      try {
        scanSessionUsage({ stateRoot: omcRoot, key: sessionKey(data.session_id, data.transcript_path), transcriptPath: data.transcript_path });
      } catch {
        // the usage ledger never breaks the Stop
      }
    }
    if (process.env.OMC_WISHLIST === "1" && hasValidSessionId) {
      // The raw id: the asks are owned by the session id the PostToolUse hook saw, which sanitizing could change.
      const wishlist = await import("./lib/wishlist.mjs");
      askStop = { omcRoot: await resolveOmcStateRoot(wishlist.sharedProjectDir(directory)), sessionId: sessionIdRaw, wishlist };
    }
    const stateDir = join(omcRoot, "state");
    const globalStateDir = join(homedir(), ".omc", "state");
    const stateSessionId = hasValidSessionId ? sessionId : undefined;
    const toolErrorPath = await resolveToolErrorStatePath(directory, stateSessionId);
    // Opt-in delta delivery (OMC_CONTEXT_DELTA=1): this Stop follows the turn whose blocks it approves as their baseline.
    if (process.env.OMC_CONTEXT_DELTA === "1" && hasValidSessionId) {
      try {
        await (await import(pathToFileURL(join(__dirname, "lib", "context-delivery.mjs")).href)).approveContextBaselines({ stateRoot: omcRoot, session: sessionId });
      } catch {
        // never breaks the Stop
      }
    }
    const { readPath: subagentTrackingPath } = await resolveSessionStatePathsForHook(directory, "subagent-tracking", stateSessionId);

    // CRITICAL: Never block context-limit stops.
    // Blocking these causes a deadlock where Claude Code cannot compact.
    // See: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/213
    if (isContextLimitStop(data)) {
      emit({ continue: true, suppressOutput: true });
      return;
    }

    const criticalTranscriptPath = data.transcript_path || data.transcriptPath || "";
    if (estimateContextPercent(criticalTranscriptPath) >= CRITICAL_CONTEXT_STOP_PERCENT) {
      emit({ continue: true, suppressOutput: true });
      return;
    }

    // Respect user abort (Ctrl+C, cancel)
    if (isUserAbort(data)) {
      emit({ continue: true, suppressOutput: true });
      return;
    }

    // Never block auth failures (401/403/expired OAuth): allow re-auth flow.
    if (isAuthenticationError(data)) {
      emit({ continue: true, suppressOutput: true });
      return;
    }

    // A run at its cost limit gets one Stop reminder to write its report; the next Stop of that run is released, so the loop ends.
    // It comes after the context-limit checks, the user abort and the authentication error: those Stops are never blocked, and the reminder stays for a later Stop.
    const { stopVerdict } = await import("./lib/run-budget.mjs");
    const runBudget = await stopVerdict({ stateRoot: omcRoot, sessionId: stateSessionId, transcriptPath: data.transcript_path });
    if (runBudget !== null) {
      if (runBudget.remind) emit({ decision: "block", reason: runBudget.reason });
      else emit({ continue: true });
      return;
    }

    if (isScheduledWakeupStop(data)) {
      emit({ continue: true, suppressOutput: true });
      return;
    }

    // The team question of this Stop (scripts/lib/stalled-waiters.mjs). A failed load or read releases the Stop.
    let question = null;
    try {
      const { teamQuestionStopReminder } = await import(pathToFileURL(join(__dirname, "lib", "stalled-waiters.mjs")).href);
      question = teamQuestionStopReminder(data, omcRoot, sessionId, sessionIdRaw);
    } catch { /* never breaks the Stop */ }

    if (hasPendingOwnedAsyncWork(stateDir, sessionId, subagentTrackingPath, data)) {
      await refreshAutoresearchHeartbeat(directory, stateSessionId);
      // A running `omc team wait` counts as owned work here, so the team-wait refresh below must also run on this path.
      if (waitsOnTeam(data)) refreshTeamWaitHeartbeats(directory, omcRoot, stateDir, globalStateDir, sessionId, hasValidSessionId);
      teamQuestion = question;
      const held = withTeamQuestion({ continue: true });
      if (held.decision === "block") { emit(held); return; }
      // With the cadence switch, a running subagent gets the wait note. A release carries no reason for the model, so the note
      // is a system message here.
      emit(cadenceHintEnabled() && hasRunningSubagent(subagentTrackingPath)
        ? { continue: true, suppressOutput: true, systemMessage: CADENCE_WAIT_MESSAGE }
        : { continue: true, suppressOutput: true }, { turnEnds: false });
      return;
    }

    if (waitsOnTeam(data)) {
      await refreshAutoresearchHeartbeat(directory, stateSessionId);
      refreshTeamWaitHeartbeats(directory, omcRoot, stateDir, globalStateDir, sessionId, hasValidSessionId);
      teamQuestion = question;
      const held = withTeamQuestion({ continue: true });
      if (held.decision === "block") { emit(held); return; }
      emit({ continue: true, suppressOutput: true }, { turnEnds: false });
      return;
    }

    // A team worker that ends its turn with a claimed task still in progress and no report to the leader is sent back once
    // (scripts/lib/team-worker-reports.mjs). It runs only when OMC_TEAM_WORKER is set and OMC_TEAM_WORKER_REPORTS is exactly 1; the
    // library is imported only then. Fail-open: a failed import or read releases the Stop.
    if (process.env.OMC_TEAM_WORKER && process.env.OMC_TEAM_WORKER_REPORTS === "1") {
      let report = null;
      try {
        const { workerStopReport } = await import(pathToFileURL(join(__dirname, "lib", "team-worker-reports.mjs")).href);
        report = workerStopReport(data, process.env);
      } catch { /* never breaks the Stop */ }
      if (report) {
        emit({ decision: "block", reason: report });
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

    // [CC] sets stop_hook_active when a Stop hook is already running.
    // Never emit another decision:block in that re-entrant path: doing so trips
    // [CC]'s safety override for repeatedly blocked Stop hooks. The discipline gate's block, below, is the exception:
    // it is bounded by its own counter (MAX_BLOCKS_PER_EDIT per edit).
    //
    // That re-entry is also the Stop that carries the reviewer verdict for the
    // prompt we just blocked with, so it still has to be consumed: delegate for
    // the state mutation. A block is delivered only when the bridge actually
    // produced new work (a fresh request, or an advanced attempt count) —
    // re-emitting the request that was already pending is exactly the re-block
    // this guard exists to prevent.
    if (data.stop_hook_active === true) {
      if (ralph.state && ralph.state.active === true && !isStaleState(ralph.state)) {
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
            emit(await boundDelegated(delegated, { directory, omcRoot, sessionId, task: ralph.state.prompt }));
            return;
          }
        }
      }

      // Process named workflow advancement/completion on re-entry without re-blocking.
      // The initial Stop already emitted a block; this re-entry must consume completion
      // or advancement without triggering safety overrides for repeated blocks.
      const autopilot = readStateFileWithSession(
        stateDir,
        globalStateDir,
        "autopilot-state.json",
        sessionId,
      );
      const currentAutopilot = isCurrentAutopilotState(autopilot.state, directory, autopilot.isGlobal, hasValidSessionId, sessionId)
        ? autopilot.state
        : null;

      // Check for pending cancellation before advancing the workflow on re-entry.
      // A fresh cancel-signal-state.json must win over stage-completion advancement.
      if (currentAutopilot && autopilot.state?.active === true && hasNamedWorkflowMarkers(currentAutopilot)) {
        const cancellation = isSessionCancelInProgress(stateDir, sessionId, autopilot.path, { directory, isGlobal: autopilot.isGlobal, hasValidSessionId });
        if (cancellation.currentAutopilot) autopilot.state = cancellation.currentAutopilot;
        if (cancellation.active) {
          emit({ continue: true, suppressOutput: true });
          return;
        }
      }

      if (currentAutopilot && autopilot.state?.active === true && !isAutopilotPaused(currentAutopilot) && hasNamedWorkflowMarkers(currentAutopilot)) {
        // Check if workflow has advanced to a new stage or completed
        const workflowAdvance = advanceWorkflowOnStop(currentAutopilot, data, sessionId);
        if (workflowAdvance) {
          const commit = commitWorkflowAdvance(autopilot.path, workflowAdvance);
          if (commit.committed) {
            // Workflow advanced; dispatch the newly activated stage's prompt
            if (workflowAdvance.nextStage) {
              emit({ decision: "block", reason: await deliveredStopText(directory, stateSessionId, workflowStageKey(workflowAdvance.updated), workflowAdvance.nextStagePrompt, WORKFLOW_STAGE_LEAD) });
            } else {
              emit({ decision: "block", reason: "[AUTOPILOT WORKFLOW] All selected stages are complete." });
            }
            return;
          }
        }
      }

      // Finalize a mission that expired during the forced continuation.
      await checkAutoresearch(directory, stateSessionId, data);
      // The finalize gate on re-entry releases with a message and never blocks (see the re-entry note above). The discipline
      // gate may block here; its block spends its counter when it goes out.
      const reentryUltragoal = readStateFileWithSession(stateDir, globalStateDir, "ultragoal-state.json", sessionId);
      const reentryEndGate = settleEndGate(evaluateEndGates({
        directory, omcRoot, sessionId: hasValidSessionId ? sessionId : "", data, reentry: true,
        ultragoalActive: reentryUltragoal.state?.active === true && !isUltragoalTerminalState(reentryUltragoal.state, omcRoot),
      }));
      if (reentryEndGate?.decision === "block") {
        emit(settledBlockOutput(reentryEndGate));
        return;
      }
      // OMC_AUTORESEARCH_LOOP=1: a live mission may block again. It runs after the gate, so a gate block wins and spends no loop count.
      const loopBlock = await autoresearchLoopBlock(directory, hasValidSessionId ? sessionId : "", data, stateDir, globalStateDir);
      if (loopBlock) {
        emit(reentryEndGate?.systemMessage ? { ...loopBlock, systemMessage: reentryEndGate.systemMessage } : loopBlock);
        return;
      }
      if (reentryEndGate) {
        emit(reentryEndGate);
        return;
      }
      if (stopProgressEnabled()) {
        emit({ continue: true, suppressOutput: true, systemMessage: "[OMC] Stop released: Stop already handled this turn (stop_hook_active)." });
      } else {
        emit({ continue: true, suppressOutput: true });
      }
      return;
    }
    const ultragoal = readStateFileWithSession(
      stateDir,
      globalStateDir,
      "ultragoal-state.json",
      sessionId,
    );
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
    const omcTeams = readStateFileWithSession(
      stateDir,
      globalStateDir,
      "omc-teams-state.json",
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
      emit({ continue: false, stopReason: reason });
      return;
    }
    if (currentAutopilot && hasNamedWorkflowMarkers(currentAutopilot) && !isWorkflowRuntimeSupported()) {
      emit(SAFE_CONTINUE);
      return;
    }
    const cancellation = isSessionCancelInProgress(stateDir, sessionId, autopilot.path, { directory, isGlobal: autopilot.isGlobal, hasValidSessionId });
    if (cancellation.currentAutopilot) autopilot.state = cancellation.currentAutopilot;
    if (cancellation.active) {
      emit({ continue: true, suppressOutput: true });
      return;
    }
    teamQuestion = question;

    // OMC_JEV_APPLIED_LOG: the noul of a child Ralph that Jev released while its autopilot parent decides the Stop;
    // its row is written only if the parent then releases the Stop too.
    let childRalphRelease = null;
    // The request_id and the served model are kept because the parent's later request replaces
    // the point's last ones: the child's row names the model of the child's own answer.
    const takeChildRalphRelease = (result) => {
      const noul = jevNoulOf(result, "task_complete");
      return noul === undefined ? null : { noul, requestId: jevLastRequestId("loop-continuation"), model: jevLastModel("loop-continuation") };
    };
    const writeChildRalphRelease = () => {
      if (childRalphRelease === null) return;
      recordJevApplied(
        "loop-continuation",
        { mode: "ralph", block: { from: true, to: false }, noul: childRalphRelease.noul },
        childRalphRelease.requestId,
        {},
        undefined,
        childRalphRelease.model,
      );
      childRalphRelease = null;
    };
    // A release (continue: true) of this Stop writes the deferred child Ralph row; a block or a halt does not.
    const emitStop = (output, options) => {
      output = withTeamQuestion(output);
      if (output.continue === true) writeChildRalphRelease();
      emit(output, options);
    };

    // Priority 1: Ralph Loop (explicit persistence mode)
    // Skip if state is stale (older than 2 hours) - prevents blocking new sessions.
    // A paused autopilot releases a Ralph loop under it that started before the pause, so the loop does not resume the paused run.
    const ralphReleasedWithAutopilot = isCurrentAutopilotState(autopilot.state, directory, autopilot.isGlobal, hasValidSessionId, sessionId) &&
      isAutopilotPaused(autopilot.state) && isRalphReleasedWithPausedAutopilot(stateDir, sessionId, autopilot.state, ralph.state);
    ralphPriority: if (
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
        const autopilotSessionMatches = hasValidSessionId
          ? autopilot.state?.session_id === sessionId
          : !autopilot.state?.session_id || autopilot.state.session_id === sessionId;
        const hasActiveAutopilotForSession = Boolean(
          autopilot.state?.active && !isAwaitingConfirmation(autopilot.state) && !isAutopilotPaused(autopilot.state) &&
          (!isStaleState(autopilot.state) || autopilot.state.workflow) &&
          isStateForCurrentProject(autopilot.state, directory, autopilot.isGlobal) &&
          autopilotSessionMatches
        );
        // Hard max: check the iteration count directly against the security
        // limit before continuing or extending, so a high max_iterations value
        // cannot bypass it (mirrors src/hooks/persistent-mode/index.ts).
        const hardMax = getHardMaxIterations();
        if (hardMax > 0 && iteration >= hardMax) {
          ralph.state.active = false;
          ralph.state.last_checked_at = new Date().toISOString();
          if (!shouldWriteStateBack(ralph.path)) {
            emit({ continue: true, suppressOutput: true });
            return;
          }
          writeJsonFile(ralph.path, ralph.state);

          emit({
            decision: "block",
            reason: `[RALPH LOOP - HARD LIMIT] Reached hard max iterations (${hardMax}). Mode auto-disabled. Restart with /oh-my-claudecode:ralph if needed.`,
          });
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
            emit(await boundDelegated(delegated, { directory, omcRoot, sessionId, task: ralph.state.prompt }));
            return;
          }
        }

        if (iteration < maxIter) {
          const toolError = readLastToolError(toolErrorPath);
          const errorGuidance = getToolErrorRetryGuidance(toolError);

          ralph.state.iteration = iteration + 1;
          ralph.state.last_checked_at = new Date().toISOString();
          if (!shouldWriteStateBack(ralph.path)) {
            emit({ continue: true, suppressOutput: true });
            return;
          }
          const cadence = cadenceHintEnabled() ? cadenceStep(ralph.state.cadence, { transcriptPath: criticalTranscriptPath, directory }) : null;
          if (cadence) ralph.state.cadence = cadence;
          const notifyStop = Boolean(sessionId) && !stopNotifiedThisRun(ralph.state) && sessionStopSwitchedOn();
          if (notifyStop) ralph.state.stop_notified_at = new Date().toISOString();
          writeJsonFile(ralph.path, ralph.state);

          // The imperative line always goes out in full; only the exit sentence follows the delta (OMC_CONTEXT_DELTA).
          const ralphImperative = "Work is NOT done. Continue working.";
          const ralphFixed = "When FULLY complete (after Architect verification), run /oh-my-claudecode:cancel to cleanly exit ralph mode and clean up all state files. If cancel fails, retry with /oh-my-claudecode:cancel --force.";
          let reason = `[RALPH LOOP - ITERATION ${iteration + 1}/${maxIter}] ${ralphImperative}\n${await deliveredStopText(directory, stateSessionId, "ralph", ralphFixed)}\n${ralph.state.prompt ? `Task: ${contextText ? contextText.cleanHostText(ralph.state.prompt, 500) : ralph.state.prompt}` : ""}`;
          if (errorGuidance) {
            reason = errorGuidance + reason;
          }

          const heuristic = {
            mode: "ralph",
            shouldBlock: true,
            iteration: ralph.state.iteration,
            maxIterations: maxIter,
          };
          const judgmentState = {
            mode_name: "ralph",
            ...jevStateIds({ session_id: sessionId || null }),
            iteration: ralph.state.iteration,
            phase: null,
            should_block: true,
            continuation_excerpt: reason,
            last_assistant_message: boundLastAssistantMessage(data.last_assistant_message),
          };
          const jevResult = recordLoopContinuationShadow(judgmentState, heuristic, data.permission_mode);

          const jevCompletion = jevCompletionOutcome(jevResult, ralph.state, ralph.path, heuristic.shouldBlock && !hasActiveAutopilotForSession);

          if (jevCompletion) {
            if (!hasActiveAutopilotForSession) {
              emit(jevCompletionStopOutput(jevCompletion, "ralph"));
              return;
            }

            // Ralph is a child workflow here, completed or cancelled; let the
            // active autopilot handler below decide Stop instead of releasing
            // the turn.
            if (jevCompletion === "released") childRalphRelease = takeChildRalphRelease(jevResult);
            break ralphPriority;
          }

          if (cadence) reason += await cadenceReasonLine(cadence.window, { trackingPath: subagentTrackingPath, data, sessionId });
          if (notifyStop) dispatchSessionStop("ralph", ralph.state.iteration, maxIter, sessionId, directory);
          emit({
            decision: "block",
            reason: reason,
          });
          return;
        }

        // Extend and keep going.
        ralph.state.max_iterations = maxIter + 10;
        ralph.state.last_checked_at = new Date().toISOString();
        if (!shouldWriteStateBack(ralph.path)) {
          emit({ continue: true, suppressOutput: true });
          return;
        }
        writeJsonFile(ralph.path, ralph.state);

        const ralphExtendedReason = `[RALPH LOOP - EXTENDED] Max iterations reached; extending to ${ralph.state.max_iterations} and continuing. When FULLY complete (after Architect verification), run /oh-my-claudecode:cancel (or --force).`;
        const jevExtendResult = recordLoopContinuationShadow({
          mode_name: "ralph",
          ...jevStateIds({ session_id: sessionId || null }),
          iteration: ralph.state.iteration,
          phase: null,
          should_block: true,
          continuation_excerpt: ralphExtendedReason,
          last_assistant_message: boundLastAssistantMessage(data.last_assistant_message),
        }, {
          mode: "ralph",
          shouldBlock: true,
          iteration: ralph.state.iteration,
          maxIterations: ralph.state.max_iterations,
        }, data.permission_mode);
        
        const jevCompletionAtExtend = jevCompletionOutcome(jevExtendResult, ralph.state, ralph.path, !hasActiveAutopilotForSession);

        if (!jevCompletionAtExtend) {
          emit({
            decision: "block",
            reason: ralphExtendedReason,
          });
          return;
        }

        if (!hasActiveAutopilotForSession) {
          emit(jevCompletionStopOutput(jevCompletionAtExtend, "ralph"));
          return;
        }

        // Completed or cancelled child Ralph: continue into the active
        // autopilot handler below.
        if (jevCompletionAtExtend === "released") childRalphRelease = takeChildRalphRelease(jevExtendResult);
        break ralphPriority;
      }
    }

    // Priority 1.5: Ultragoal durable goal execution
    if (
      isAuthoritativeModeActive(stateDir, "ultragoal", ultragoal, sessionId) && !isAwaitingConfirmation(ultragoal.state) &&
      !isStaleState(ultragoal.state) &&
      isStateForCurrentProject(ultragoal.state, directory, ultragoal.isGlobal)
    ) {
      const sessionMatches = hasValidSessionId
        ? ultragoal.state.session_id === sessionId
        : !ultragoal.state.session_id || ultragoal.state.session_id === sessionId;
      if (sessionMatches && !isUltragoalTerminalState(ultragoal.state, omcRoot)) {
        // The finalize gate is read once for this Stop. Every exit of the ultragoal block goes through ultragoalRelease or the
        // block output below, so a completion claim is checked on the release paths too and no release message is replaced.
        let finalizeGate = evaluateEndGates({ directory, omcRoot, sessionId: hasValidSessionId ? sessionId : "", data, reentry: false, ultragoalActive: true });
        let finalizeText = finalizeGate ? (finalizeGate.reason ?? finalizeGate.systemMessage) : "";
        let finalizeBlocks = finalizeGate?.decision === "block";
        // An ultragoal block carries the finalize reason; it does not spend the finalize block budget, since the ultragoal blocks anyway.
        // A discipline reason carried the same way is a block that goes out, so it spends the discipline counter.
        // A discipline block goes out only when its counter is written. When it is not, the Stop takes the finalize verdict as it
        // is without discipline (the gate's fallback), and DISCIPLINE_UNWRITTEN_MESSAGE is attached to the output.
        let disciplineNote = "";
        const spendDiscipline = () => {
          if (!finalizeGate?.discipline || finalizeGate.count()) return true;
          finalizeGate = finalizeGate.fallback?.() ?? null;
          disciplineNote = DISCIPLINE_UNWRITTEN_MESSAGE;
          finalizeBlocks = finalizeGate?.decision === "block";
          finalizeText = [finalizeGate?.reason ?? finalizeGate?.systemMessage, disciplineNote].filter(Boolean).join("\n");
          return finalizeBlocks;
        };
        const ultragoalBlock = (reason) => ({ ...stopBlockOutput(reason), ...(disciplineNote ? { systemMessage: disciplineNote } : {}) });
        const withFinalizeBlock = (reason) => {
          if (!finalizeBlocks || !spendDiscipline()) return reason;
          return `${reason}\n${finalizeGate.reason}`;
        };
        // A hard release ends the Stop. A finalize block takes its place: no release row is written and no release text is sent.
        // Returns false when the block does not go out: its discipline counter is not written (the note is in spendDiscipline), or
        // its finalize counter is not written. The caller then releases with the finalize text; the discipline note is attached
        // only when the discipline counter is the one that failed. A finalize counter failure goes to stderr once per Stop, because
        // the release path calls finalizeBlock again.
        let finalizeUnwrittenReported = false;
        const finalizeBlock = () => {
          if (!spendDiscipline()) return false;
          if (!finalizeGate.discipline) {
            try {
              finalizeGate.count();
            } catch (error) {
              if (!finalizeUnwrittenReported) {
                finalizeUnwrittenReported = true;
                process.stderr.write(`[persistent-mode] finalize-gate.json cannot be written; the finalize block does not go out: ${error?.message || error}\n`);
              }
              return false;
            }
          }
          emit(ultragoalBlock(finalizeGate.reason));
          return true;
        };
        const ultragoalRelease = (systemMessage) => {
          if (finalizeBlocks && finalizeBlock()) return;
          const out = emitStop({ continue: true, suppressOutput: true, systemMessage: [systemMessage, finalizeText].filter(Boolean).join("\n") || undefined });
          endGateShown(finalizeGate);
          return out;
        };
        // A soft release (acknowledged blocked exit, human_blocked, background wait) is never a block: the finalize text goes to its system message.
        const ultragoalSoftRelease = (systemMessage, options) => {
          const out = emitStop({ continue: true, suppressOutput: true, systemMessage: [systemMessage, finalizeText].filter(Boolean).join("\n") || undefined }, options);
          endGateShown(finalizeGate);
          return out;
        };
        if (stopProgressEnabled()) {
          // Progress release (opt-in): the acknowledged blocked exit and a block
          // series with the progress condition replace the silent reinforcement
          // loop. With the switch off, the original block below runs unchanged.
          // A final review round refused at the blocker ceiling (itself opt-in): the remaining blockers are for the user, so
          // the turn ends here. The ledger row written by record-review-blockers is the marker.
          if (isCappedReviewRefusalCurrent(ultragoalPlanDir(omcRoot, ultragoal.state.plan_id))) {
            ultragoalRelease("[ULTRAGOAL] Stop released: the final review blocker ceiling is reached; hand the remaining blockers to the user.");
            return;
          }
          const maxReinforcements = ultragoal.state.max_reinforcements || 50;
          const progressState = readStopProgressState(ultragoal.state);

          // Waiting on the session's own background work is neither done nor a counted block: the Stop is released
          // and the block counter and the progress state are left as they are. The turn stays open: turnEnds: false, so no turn_completed.
          if (stopBackgroundWaitEnabled() && waitsOnBackgroundWork(data)) {
            writeStopReleaseRow({ action: "stop-background-wait", totalBlocks: progressState.totalBlocks }, sessionId, stateDir, maxReinforcements);
            ultragoalSoftRelease("[ULTRAGOAL] Stop released: the session waits on its own background work (background_tasks/session_crons); the block counter is not spent.", { turnEnds: false });
            return;
          }

          // The acknowledged blocked exit: the agent declared itself blocked
          // in the final message, the counter is not spent and the state is
          // not rewritten on this path.
          const lastMessage = typeof data.last_assistant_message === "string" ? data.last_assistant_message : "";
          if (isAcknowledgedBlockedExit(lastMessage)) {
            writeStopReleaseRow({ action: "stop-acknowledged-exit", totalBlocks: progressState.totalBlocks }, sessionId, stateDir, maxReinforcements);
            writeStopEndRow("blocked-with-reason", progressState.totalBlocks, sessionId, stateDir);
            ultragoalSoftRelease("[ULTRAGOAL] Stop released: acknowledged blocked exit; the block counter is not spent.");
            return;
          }

          // A current human_blocked classification of the active goal is the same kind of exit: the agent has triaged the
          // blocker as one only the user can clear. Only the audit trail is written; the classification never closes the goal.
          const planDir = ultragoalPlanDir(omcRoot, ultragoal.state.plan_id);
          const activeGoalId = readJsonFile(join(planDir, "goals.json"))?.activeGoalId;
          if (currentBlockerClassification(planDir, activeGoalId) === "human_blocked") {
            writeStopReleaseRow({ action: "stop-acknowledged-exit", totalBlocks: progressState.totalBlocks }, sessionId, stateDir, maxReinforcements);
            writeStopEndRow("blocked-with-reason", progressState.totalBlocks, sessionId, stateDir);
            ultragoalSoftRelease("[ULTRAGOAL] Stop released: the blocker is classified human_blocked; the block counter is not spent.");
            return;
          }

          // The progress condition: the call classifier between the blocks
          // (the accumulator gains this window's saved paths before the hash
          // reads them) plus the work-state hash over the session's saved paths.
          const classification = classifySinceBlock(data.transcript_path || data.transcriptPath || "", progressState.ts, progressState.progress);
          const stateHash = workStateHash(directory, planDir, progressState.progress.state().paths, progressState.parts);
          const newHash = stateHash.hash;
          const progressObserved = classification.progress || (Boolean(progressState.hash) && newHash !== progressState.hash);

          // Exit conditions first: the release at the threshold is checked
          // before the reinforcement bump.
          if (!progressObserved && progressState.blocks + 1 > MAX_BLOCKS_WITHOUT_PROGRESS) {
            const blocksAfter = progressState.blocks + 1;
            const totalBlocksAfter = progressState.totalBlocks + 1;
            ultragoal.state.stopProgress = { hash: newHash, blocks: blocksAfter, ts: Date.now(), progress: progressState.progress.state(), totalBlocks: totalBlocksAfter, parts: stateHash.parts };
            if (shouldWriteStateBack(ultragoal.path)) writeJsonFile(ultragoal.path, ultragoal.state);
            if (isProviderProcess()) {
              const newCountProvider = (ultragoal.state.reinforcement_count || 0) + 1;
              if (newCountProvider > maxReinforcements) {
                if (finalizeBlocks && finalizeBlock()) return;
                writeStopReleaseRow({ action: "stop-step-limit", totalBlocks: totalBlocksAfter, reasonCode: "timeout" }, sessionId, stateDir, maxReinforcements);
                writeStopEndRow("step-budget", totalBlocksAfter, sessionId, stateDir);
                ultragoalRelease("[ULTRAGOAL] Stop released: the limit of " + maxReinforcements + " ultragoal reinforcements is exhausted (block " + newCountProvider + ").");
                return;
              }
              ultragoal.state.reinforcement_count = newCountProvider; // the blocked path counts toward the ceiling
              if (!shouldWriteStateBack(ultragoal.path)) {
                ultragoalRelease();
                return;
              }
              writeJsonFile(ultragoal.path, ultragoal.state);
              emit(ultragoalBlock(withFinalizeBlock(`[ULTRAGOAL: BLOCKED] ${blocksAfter} Stop blocks without progress (progress condition: work-state hash and the calls between blocks, threshold ${MAX_BLOCKS_WITHOUT_PROGRESS + 1}). End the turn with a line \`BLOCKED: <reason, at least 20 characters>\`; do not continue the loop.`)));
              return;
            }
            if (finalizeBlocks && finalizeBlock()) return;
            writeStopReleaseRow({ action: "stop-progress-release", blocksWithoutProgress: blocksAfter, totalBlocks: totalBlocksAfter, reasonCode: "timeout" }, sessionId, stateDir, maxReinforcements);
            writeStopEndRow("step-budget", totalBlocksAfter, sessionId, stateDir);
            ultragoalRelease("[ULTRAGOAL] Stop released after " + blocksAfter + " Stop blocks without progress (threshold " + (MAX_BLOCKS_WITHOUT_PROGRESS + 1) + " blocks; progress condition: work-state hash and the calls between blocks).");
            return;
          }

          const newCount = (ultragoal.state.reinforcement_count || 0) + 1;
          if (newCount > maxReinforcements) {
            if (finalizeBlocks && finalizeBlock()) return;
            writeStopReleaseRow({ action: "stop-step-limit", totalBlocks: progressState.totalBlocks, reasonCode: "timeout" }, sessionId, stateDir, maxReinforcements);
            writeStopEndRow("step-budget", progressState.totalBlocks, sessionId, stateDir);
            ultragoalRelease("[ULTRAGOAL] Stop released: the limit of " + maxReinforcements + " ultragoal reinforcements is exhausted (block " + newCount + ").");
            return;
          }

          const toolError = readLastToolError(toolErrorPath);
          const errorGuidance = getToolErrorRetryGuidance(toolError);

          ultragoal.state.reinforcement_count = newCount;
          ultragoal.state.last_checked_at = new Date().toISOString();
          // The window of this continuation (switch on): unknown before the first block of the series, which has no previous block.
          const cadenceWindowNext = cadenceHintEnabled()
            ? appendCadenceWindow(progressState.window, progressState.ts > 0 ? { calls: classification.calls, progress: progressObserved } : { calls: 0, progress: false })
            : null;
          ultragoal.state.stopProgress = { hash: newHash, blocks: progressObserved ? 0 : progressState.blocks + 1, ts: Date.now(), progress: progressState.progress.state(), totalBlocks: progressState.totalBlocks + 1, parts: stateHash.parts, ...(cadenceWindowNext ? { window: cadenceWindowNext } : {}) };
          if (!shouldWriteStateBack(ultragoal.path)) {
            ultragoalRelease();
            return;
          }
          writeJsonFile(ultragoal.path, ultragoal.state);

          let reason = `[ULTRAGOAL #${newCount}/${maxReinforcements}] Ultragoal mode is active. Continue the durable goal workflow, keep the matching Claude /goal active, and checkpoint .omc/ultragoal/ledger.jsonl before stopping. When all ultragoal stories are complete and the final quality gate passes, run /oh-my-claudecode:cancel to cleanly exit.`;
          const objective = getUltragoalObjective(ultragoal.state, omcRoot);
          if (objective) reason += `\nClaude /goal objective: ${objective}`;
          reason += `\nWhen work is genuinely blocked by something outside your control, end the turn with a line \`BLOCKED: <reason, at least 20 characters>\` instead of continuing the loop.`;
          if (errorGuidance) {
            reason = errorGuidance + reason;
          }

          // The finalize gate adds its reason to this block; it does not block on its own here.
          if (cadenceWindowNext) reason += await cadenceReasonLine(cadenceWindowNext, { trackingPath: subagentTrackingPath, data, sessionId });
          emit(ultragoalBlock(withFinalizeBlock(reason)));
          return;
        }
        const newCount = (ultragoal.state.reinforcement_count || 0) + 1;
        const maxReinforcements = ultragoal.state.max_reinforcements || 50;

        if (newCount > maxReinforcements) {
          ultragoalRelease();
          return;
        }

        const toolError = readLastToolError(toolErrorPath);
        const errorGuidance = getToolErrorRetryGuidance(toolError);

        ultragoal.state.reinforcement_count = newCount;
        ultragoal.state.last_checked_at = new Date().toISOString();
        if (!shouldWriteStateBack(ultragoal.path)) {
          ultragoalRelease();
          return;
        }
        writeJsonFile(ultragoal.path, ultragoal.state);

        let reason = `[ULTRAGOAL #${newCount}/${maxReinforcements}] Ultragoal mode is active. Continue the durable goal workflow, keep the matching Claude /goal active, and checkpoint .omc/ultragoal/ledger.jsonl before stopping. When all ultragoal stories are complete and the final quality gate passes, run /oh-my-claudecode:cancel to cleanly exit.`;
        const objective = getUltragoalObjective(ultragoal.state, omcRoot);
        if (objective) {
          // The objective is a value that the model has to give back in full, so the bound on the output does not cut it.
          const objectiveText = contextText ? contextText.cleanHostText(objective, Infinity) : objective;
          if (contextText && objectiveText) wholeTexts.push(objectiveText);
          reason += `\nClaude /goal objective: ${objectiveText}`;
        }
        if (errorGuidance) {
          reason = errorGuidance + reason;
        }

        // The finalize gate adds its reason to this block; it does not block on its own here.
        emit(ultragoalBlock(withFinalizeBlock(reason)));
        return;
      }
    }

    // Priority 2: Autopilot (high-level orchestration)
    const orphanSessionMatches = hasValidSessionId
      ? autopilot.state?.session_id === sessionId
      : !autopilot.state?.session_id || autopilot.state.session_id === sessionId;
    if (
      isOrphanedAutopilotRoutingEchoState(autopilot.state) &&
      orphanSessionMatches &&
      isStateForCurrentProject(autopilot.state, directory, autopilot.isGlobal)
    ) {
      clearLoadedStateFile(autopilot);
      // Flush deferred Ralph rows on orphan-parent releases: when an autopilot state
      // contains only the routing echo and is deleted, any deferred child Ralph release
      // must be written before the orphan handler returns SAFE_CONTINUE.
      writeChildRalphRelease();
      emit({ continue: true, suppressOutput: true });
      return;
    }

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
          emit({ continue: false, stopReason: transcriptFailure === 'workflow_transcript_record_too_large' ? '[AUTOPILOT WORKFLOW] workflow_transcript_record_too_large. Run /cancel and re-invoke the workflow.' : "[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed. Run /cancel and re-invoke the workflow." });
          return;
        }
        if (hasNamedWorkflowMarkers(autopilot.state) && !isWorkflowRuntimeSupported()) {
          emitStop(SAFE_CONTINUE);
          return;
        }
        const workflowAdvance = advanceWorkflowOnStop(autopilot.state, data, sessionId);
        if (workflowAdvance) {
          const commit = commitWorkflowAdvance(autopilot.path, workflowAdvance);
          if (commit.committed) {
            if (workflowAdvance.nextStage) {
              emit({ decision: "block", reason: await deliveredStopText(directory, stateSessionId, workflowStageKey(workflowAdvance.updated), workflowAdvance.nextStagePrompt, WORKFLOW_STAGE_LEAD) });
            } else {
              emit({ decision: "block", reason: "[AUTOPILOT WORKFLOW] All selected stages are complete." });
            }
          } else if (takeWorkflowTranscriptFailure(sessionId) === 'workflow_transcript_record_too_large') {
            emit({ continue: false, stopReason: '[AUTOPILOT WORKFLOW] workflow_transcript_record_too_large. Run /cancel and re-invoke the workflow.' });
          } else if (hasNamedWorkflowMarkers(commit.state) && (!isValidWorkflowDescriptor(commit.state.workflow) || !isValidWorkflowTrackingState(commit.state, sessionId))) {
            emit({ continue: false, stopReason: "[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed. Run /cancel and re-invoke the workflow." });
          } else {
            emitStop(hasNamedWorkflowMarkers(commit.state) ? await workflowStopResponse(directory, stateSessionId, commit.state) : SAFE_CONTINUE);
          }
          return;
        }
        if (takeWorkflowTranscriptFailure(sessionId) === 'workflow_transcript_record_too_large') {
          emit({ continue: false, stopReason: '[AUTOPILOT WORKFLOW] workflow_transcript_record_too_large. Run /cancel and re-invoke the workflow.' });
          return;
        }
        if (hasNamedWorkflowMarkers(autopilot.state) && (!isValidWorkflowDescriptor(autopilot.state.workflow) || !isValidWorkflowTrackingState(autopilot.state, sessionId))) {
          emit({ continue: false, stopReason: "[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed. Run /cancel and re-invoke the workflow." });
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
            emit({ continue: false, stopReason: "[AUTOPILOT WORKFLOW] workflow_descriptor_integrity_failed. Run /cancel and re-invoke the workflow." });
          } else {
            emitStop(refresh.committed ? await workflowStopResponse(directory, stateSessionId, refresh.state) : SAFE_CONTINUE);
          }
          return;
        }
        const phase = getAutopilotPhase(autopilot.state);
        if (phase !== "complete") {
          const loadedSnapshot = JSON.stringify(autopilot.state);
          const releaseOnly = isJevLoopReleaseOnly();
          const currentCount = autopilot.state.reinforcement_count || 0;
          const reinforcementLimitReached = currentCount >= 20;
          // autopilot.maxIterations (1 to 19): at the cap this Stop does not block for autopilot, does not ask Jev and does not count.
          // It falls through to the other modes (autoresearch, team, OMC Teams), which may still block; the release that ends this
          // Stop carries autopilotCapNote. The state stays for resume; its heartbeat is refreshed under the same snapshot check.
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
          // Release-only still asks Jev at the cap without advancing the bounded fallback counter.
          // The capped fallback releases; only a valid active answer refreshes the heartbeat (after the request).
          const newCount = releaseOnly ? Math.min(currentCount + 1, 20) : currentCount + 1;
          let notifyStop = false;
          if (!capReached && newCount <= 20) {
            const toolError = readLastToolError(toolErrorPath);
            const errorGuidance = getToolErrorRetryGuidance(toolError);
            const cadence = cadenceHintEnabled() ? cadenceStep(autopilot.state.cadence, { transcriptPath: criticalTranscriptPath, directory }) : null;
            if (!reinforcementLimitReached) {
              notifyStop = Boolean(sessionId) && !stopNotifiedThisRun(autopilot.state) && sessionStopSwitchedOn();
              const reinforced = { ...autopilot.state, reinforcement_count: newCount, last_checked_at: new Date().toISOString(), ...(cadence ? { cadence } : {}), ...(notifyStop ? { stop_notified_at: new Date().toISOString() } : {}) };
              let committed = false;
              const locked = withStateFileLockSync(autopilot.path, () => {
                const current = readJsonFile(autopilot.path);
                if (!current || JSON.stringify(current) !== loadedSnapshot) return;
                committed = writeJsonFile(autopilot.path, reinforced);
              });
              if (!locked.acquired || !committed) {
                if (!locked.acquired) reportLockFailure('Autopilot state reinforcement');
                emitStop(SAFE_CONTINUE);
                return;
              }
              autopilot.state = reinforced;
            }

            const cancelGuidance = hasValidSessionId && autopilot.state.session_id === sessionId
              ? " When all phases are complete, run /oh-my-claudecode:cancel to cleanly exit and clean up this session's autopilot state files. If cancel fails, retry with /oh-my-claudecode:cancel --force."
              : "";
            const iterationNote = userCap === null ? "" : ` Iteration ${newCount} of ${userCap} (autopilot.maxIterations).`;
            let reason = `[AUTOPILOT - Phase: ${phase}] Autopilot not complete. Continue working.${iterationNote}${cancelGuidance}`;
            if (errorGuidance) {
              reason = errorGuidance + reason;
            }

            const jevAutopilotResult = recordLoopContinuationShadow({
              mode_name: "autopilot",
              ...jevStateIds({ session_id: sessionId || null }),
              iteration: newCount,
              phase,
              // At the cap (release-only) the fallback releases Stop unless Jev answers.
              should_block: !reinforcementLimitReached,
              continuation_excerpt: reason,
              last_assistant_message: boundLastAssistantMessage(data.last_assistant_message),
            }, {
              mode: "autopilot",
              shouldBlock: !reinforcementLimitReached,
              iteration: newCount,
              phase,
            }, data.permission_mode);

            // Capped: only a valid Jev answer given while the state is still current may block. The
            // heartbeat write doubles as that check, so a state cancelled or changed meanwhile releases.
            let refreshed = false;
            if (reinforcementLimitReached && jevNoulOf(jevAutopilotResult, "task_complete") !== undefined) {
              // Keep the count, refresh the heartbeat so isStaleState() does not end per-Stop judgment.
              // Same snapshot and lock checks; a changed or removed state is left alone.
              const heartbeat = { ...autopilot.state, last_checked_at: new Date().toISOString(), ...(cadence ? { cadence } : {}) };
              withStateFileLockSync(autopilot.path, () => {
                const current = readJsonFile(autopilot.path);
                if (!current || JSON.stringify(current) !== loadedSnapshot) return;
                refreshed = writeJsonFile(autopilot.path, heartbeat);
              });
              if (refreshed) autopilot.state = heartbeat;
            }

            const jevAutopilotCompletion = jevCompletionOutcome(jevAutopilotResult, autopilot.state, autopilot.path, !reinforcementLimitReached);
            if (jevAutopilotCompletion) {
              if (jevAutopilotCompletion === "released") writeChildRalphRelease();
              emit(jevCompletionStopOutput(jevAutopilotCompletion, "autopilot"));
              return;
            }

            if (!reinforcementLimitReached || refreshed) {
              if (cadence) reason += await cadenceReasonLine(cadence.window, { trackingPath: subagentTrackingPath, data, sessionId });
              if (notifyStop) dispatchSessionStop("autopilot", newCount, userCap ?? 20, sessionId, directory);
              emit({
                decision: "block",
                reason: reason,
                ...(userCap !== null && newCount === userCap ? { systemMessage: `[AUTOPILOT] Last resumption before autopilot.maxIterations (${userCap}): after this block, a fresh Stop (stop_hook_active false) releases autopilot.` } : {}),
              });
              return;
            }
          }
        }
      }
    }

    // Priority 2.5: Autoresearch (stateful single-mission runtime)
    const autoresearch = await checkAutoresearch(directory, stateSessionId, data);
    if (autoresearch && autoresearch !== AUTORESEARCH_INACTIVE) {
      emitStop(autoresearch);
      return;
    }

    // Priority 6: Team (native Claude Code teams / staged pipeline)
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
            const cadence = cadenceHintEnabled() ? cadenceStep(team.state.cadence, { transcriptPath: criticalTranscriptPath, directory }) : null;
            if (cadence) team.state.cadence = cadence;
            writeJsonFile(team.path, team.state);

            let reason = `[TEAM - Phase: ${phase}] Team mode active. Continue working. When all team tasks complete, run /oh-my-claudecode:cancel to cleanly exit. If cancel fails, retry with /oh-my-claudecode:cancel --force.`;
            if (errorGuidance) {
              reason = errorGuidance + reason;
            }
            if (cadence) reason += await cadenceReasonLine(cadence.window, { trackingPath: subagentTrackingPath, data, sessionId });

            emit({
              decision: "block",
              reason,
            });
            return;
          }
        }
      }
    }

    // Priority 6.5: OMC Teams (tmux CLI workers — independent of native team state)
    if (
      omcTeams.state?.active &&
      !isStaleState(omcTeams.state) &&
      isStateForCurrentProject(omcTeams.state, directory, omcTeams.isGlobal)
    ) {
      const sessionMatches = hasValidSessionId
        ? omcTeams.state.session_id === sessionId
        : !omcTeams.state.session_id || omcTeams.state.session_id === sessionId;
      if (sessionMatches) {
        const phase = normalizeTeamPhase(omcTeams.state);
        if (phase) {
          const newCount = getSafeReinforcementCount(omcTeams.state.reinforcement_count) + 1;
          if (newCount <= 20) {
            const toolError = readLastToolError(toolErrorPath);
            const errorGuidance = getToolErrorRetryGuidance(toolError);

            omcTeams.state.reinforcement_count = newCount;
            omcTeams.state.last_checked_at = new Date().toISOString();
            writeJsonFile(omcTeams.path, omcTeams.state);

            let reason = `[OMC TEAMS - Phase: ${phase}] OMC Teams workers active. Continue working. When all workers complete, run /oh-my-claudecode:cancel to cleanly exit. If cancel fails, retry with /oh-my-claudecode:cancel --force.`;
            if (errorGuidance) {
              reason = errorGuidance + reason;
            }
            emit({ decision: "block", reason });
            return;
          }
        }
      }
    }


    // Task list reminder: a Stop while the main list has open tasks is blocked; see taskListStopReminder.
    if (hasValidSessionId) {
      const reminder = await taskListStopReminder(data, sessionId);
      if (reminder) {
        emit({ decision: "block", reason: reminder });
        return;
      }
    }

    // Finalize gate: a completion claim needs valid finalize receipts for HEAD (no-op unless OMC_FINALIZE=1).
    const endGate = settleEndGate(evaluateEndGates({ directory, omcRoot, sessionId: hasValidSessionId ? sessionId : "", data, reentry: false }));
    if (endGate?.decision === "block") {
      emit(settledBlockOutput(endGate));
      return;
    }
    // Opt-in advisor (OMC_ADVISOR=1): a blocker note of this session holds the Stop once (scripts/lib/advisor.mjs). With
    // OMC_ADVISOR_STOP=note it holds nothing: it is shown in the system message of this Stop, if the Stop is released, and
    // recorded as shown only after that output is emitted.
    const advisorStop = advisorEnabled() ? advisorStopMode() : null;
    if (advisorStop === "block") {
      const advisorBlock = takeAdvisorStopBlock(stateDir, sessionIdRaw);
      if (advisorBlock) {
        emit({ decision: "block", reason: advisorBlock });
        return;
      }
    }
    const advisorNote = advisorStop === "note" ? peekAdvisorStop(stateDir, sessionIdRaw) : null;

    // Research gate (OMC_RESEARCH_GATE=1): the last check, after every mode, so an open research run keeps the session
    // from ending. A Stop blocks once per turn: the re-entry of a continuation was released above. A block returns before
    // the child Ralph release below, as a mode block does. The module is loaded only with the switch on; a failed load releases the Stop.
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
      emit({ decision: "block", reason: researchGate.reason });
      return;
    }

    // A worker's open question is held here, before the idle notification below, so the Stop is not released without it.
    // The messages of this Stop's release go with the question, and only a block that goes out marks them shown.
    if (teamQuestion) {
      const heldMessage = [
        endGate?.systemMessage,
        researchGate?.decision === "release" ? researchGate.systemMessage : undefined,
        advisorNote?.text,
      ].filter(Boolean).join("\n");
      const held = withTeamQuestion(heldMessage ? { continue: true, systemMessage: heldMessage } : { continue: true });
      if (held.decision === "block") {
        emit(held);
        endGateShown(endGate);
        if (advisorNote) markAdvisorDelivered(stateDir, advisorNote.keys);
        return;
      }
    }

    // No blocking needed. A finalize release keeps its system message; the idle notification and the learner hint still go out.
    // OpenClaw wake for stop (non-blocking; loaded only when OMC_OPENCLAW=1, never awaited). The bridge rule runs in the
    // sender, so the idle cooldown below does not gate it.
    if (sessionId && process.env.OMC_OPENCLAW === '1') import('./lib/openclaw-wake.mjs').then((m) => m.wakeOpenClawForHook('stop', { sessionId, projectPath: directory, stateDir }), () => {});
    if (sessionId && !teamWorkerIdleNoticeOff() && shouldSendIdleNotification(stateDir)) {
      if (dispatchIdleNotificationInBackground(sessionId, directory, data.last_assistant_message)) {
        recordIdleNotificationSent(stateDir);
      }
    }
    // No mode blocked: a child Ralph that Jev released was what let this Stop through.
    writeChildRalphRelease();
    const output = await releaseOutput(directory, sessionId, hasValidSessionId);
    const systemMessage = [
      endGate?.systemMessage,
      researchGate?.decision === "release" ? researchGate.systemMessage : undefined,
      output.systemMessage,
      advisorNote?.text,
    ].filter(Boolean).join("\n");
    emit(systemMessage ? { ...output, systemMessage } : output);
    if (advisorNote) markAdvisorDelivered(stateDir, advisorNote.keys);
    endGateShown(endGate);
  } catch (error) {
    // On any error, allow stop rather than blocking forever
    if (stopInput) recordChannelStopRow();
    try {
      process.stderr.write(`[persistent-mode] Error: ${error?.message || error}\n`);
    } catch {
      // Ignore stderr errors - we just need to return valid JSON
    }
    writeSafeContinue();
  }
}

main().finally(async () => {
  clearTimeout(safetyTimeout);
  await reportHerdrStop();
});

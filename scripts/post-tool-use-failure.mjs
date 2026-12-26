#!/usr/bin/env node
import { Buffer } from 'node:buffer';
/* global process, setTimeout, clearTimeout */
// OMC Post-Tool-Use-Failure Hook (Node.js)
// Tracks tool failures for retry guidance in Stop hook
// Writes last-tool-error-state.json (session-scoped) or last-tool-error.json (legacy)
// with tool name, input preview, error, and retry count

import { existsSync, readFileSync, mkdirSync } from 'fs';
import { join, sep, resolve } from 'path';
import { readStdin } from './lib/stdin.mjs';
import { clearDeckEntry } from './lib/deck-events.mjs';
import { atomicWriteFileSync, withStateFileLockAtPathSync } from './lib/atomic-write.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook, resolveTddRulesRoot } from './lib/state-root.mjs';
import { recordTddFields, tddFieldsOfBash, tddFieldsOfTaskOutput, tddStateOn, tddTaskOutputFailed, tddTaskOutputStatus, tddTaskOutputTaskId, tddTaskOutputTerminal, tddTestNotRun, TDD_STATE_FILE, TDD_STATE_NAME, readTddRules, tddFieldsOfBashWrite } from './lib/tdd-guard.mjs';
// Repeated-failure series helpers: the series key, the call key that a successful call ends the series
// with (jev-failure-series.mjs), and the nudge and final thresholds.
import { callKey, errorSeriesKey, finalThreshold, nudgeThreshold, SERIES_WINDOW_MS } from './lib/jev-failure-signature.mjs';
import { blockedErrorHint } from './lib/page-recovery-hint.mjs';
// Opt-in computer use (OMC_COMPUTER=1): the note after a failed call of the qwen-cua-driver tools.
import { computerUseEnabled } from './lib/computer-use.mjs';
import { computerFailureNote } from './computer-observe.mjs';
import { documentReadNote } from './lib/document-read-hint.mjs';
import { reportStuckHint } from './lib/report-stuck-hint.mjs';
import { loadSecretLiterals, maskedCallData, withheldCallData } from './lib/secret-literals.mjs';
import { unwrapSecretProxy } from './lib/secret-substitute.mjs';

// ============================================================================
// Session ID resolution (mirrors src/lib/session-id.ts — inlined for .mjs)
// Precedence in hook context: payload wins over env var.
// ============================================================================

/**
 * Resolve the session id for hook context.
 * Payload session_id takes priority; falls back to OMC_SESSION_ID env var.
 *
 * @param {object|null} hookPayload - Parsed stdin payload (may be null)
 * @returns {string|undefined}
 */
function resolveHookSessionId(hookPayload) {
  const payloadId =
    hookPayload &&
    typeof hookPayload === 'object' &&
    typeof hookPayload.session_id === 'string' &&
    hookPayload.session_id.trim()
      ? hookPayload.session_id.trim()
      : undefined;

  const envId =
    process.env.OMC_SESSION_ID && process.env.OMC_SESSION_ID.trim()
      ? process.env.OMC_SESSION_ID.trim()
      : undefined;

  return payloadId ?? envId;
}

// ============================================================================
// Session ID validation (mirrors src/lib/worktree-paths.ts)
// ============================================================================

const SESSION_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

/**
 * Validate session id to prevent path traversal.
 * Returns the id if valid, undefined otherwise.
 *
 * @param {string|undefined} sessionId
 * @returns {string|undefined}
 */
function validateSessionId(sessionId) {
  if (!sessionId) return undefined;
  if (sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) return undefined;
  if (!SESSION_ID_REGEX.test(sessionId)) return undefined;
  return sessionId;
}

// Use the same process-identity-aware state lock as the cleanup hook.
// run.cjs gives 3s hooks a 2.5s inner budget; share a 1.8s monotonic deadline
// across acquisition and release, with bounded SQLite and process-probe waits.
const POST_TOOL_FAILURE_LOCK_ATTEMPTS = 50;
const POST_TOOL_FAILURE_SQLITE_TIMEOUT_MS = 600;
const POST_TOOL_FAILURE_PROCESS_PROBE_TIMEOUT_MS = 900;
const POST_TOOL_FAILURE_TOTAL_TIMEOUT_MS = 1800;

function withFileLockSync(filePath, fn) {
  const result = withStateFileLockAtPathSync(
    `${filePath}.lock`,
    fn,
    true,
    POST_TOOL_FAILURE_LOCK_ATTEMPTS,
    POST_TOOL_FAILURE_SQLITE_TIMEOUT_MS,
    POST_TOOL_FAILURE_PROCESS_PROBE_TIMEOUT_MS,
    POST_TOOL_FAILURE_TOTAL_TIMEOUT_MS,
  );
  return result.acquired || result.callbackRan;
}

// ============================================================================
// State path resolution (mirrors resolveSessionStatePaths logic)
// ============================================================================

/**
 * Resolve state file paths for a given omc root and optional session id.
 * Session-scoped: <omcRoot>/state/sessions/<sid>/last-tool-error-state.json
 * Legacy:         <omcRoot>/state/last-tool-error.json
 *
 * @param {string} omcRoot
 * @param {string|undefined} sessionId
 * @returns {{ statePath: string, stateDir: string }}
 */
function resolveErrorStatePaths(omcRoot, sessionId) {
  if (sessionId) {
    const sessionDir = join(omcRoot, 'state', 'sessions', sessionId);
    return {
      stateDir: sessionDir,
      statePath: join(sessionDir, 'last-tool-error-state.json'),
    };
  }
  const stateDir = join(omcRoot, 'state');
  return {
    stateDir,
    statePath: join(stateDir, 'last-tool-error.json'),
  };
}

// Constants
// Package gap of the one-attempt-per-model-response rule: two failures of one series within this
// window count as a single attempt when no stronger package key is available.
const PACKAGE_GAP_MS = 2000;
// Byte limit of the series state file (progressive string-field cuts keep the file under it).
const STATE_LIMIT_BYTES = 4096;
// Do not persist tool input or raw errors: either can contain credentials.
const GENERIC_ERROR_CLASS = 'Tool execution failed (details omitted for privacy).';
const OPTIONAL_STARTUP_READ_TOOL_NAMES = new Set([
  'mcp__omx_state__state_read',
  'mcp__omx_state__state_get_status',
  'mcp__omx_state__state_list_active',
  'mcp__omx_memory__notepad_read',
  'mcp__omx_memory__project_memory_read',
]);

function getToolInputCommand(toolInput) {
  if (typeof toolInput === 'string') {
    return toolInput;
  }
  if (!toolInput || typeof toolInput !== 'object') {
    return '';
  }

  const candidateKeys = ['command', 'cmd', 'bash_command', 'script', 'query'];
  for (const key of candidateKeys) {
    const value = toolInput[key];
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }

  return '';
}

function isPermissionDeniedScanLine(line) {
  return /^(?:find|grep|rg): .*permission denied$/i.test(line.trim());
}

function shouldSuppressFilesystemScanPermissionNoise(toolName, toolInput, error) {
  if (String(toolName || '').toLowerCase() !== 'bash') {
    return false;
  }

  const command = getToolInputCommand(toolInput).trim();
  if (!command) {
    return false;
  }

  const looksLikeBroadScan =
    /\bAGENTS\.md\b/i.test(command) ||
    /\b(?:find|grep|rg)\b[\s\S]*?(?:\.\.|\/)/i.test(command);
  if (!looksLikeBroadScan) {
    return false;
  }

  const lines = String(error || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const permissionLines = lines.filter(isPermissionDeniedScanLine);
  if (permissionLines.length === 0) {
    return false;
  }

  const nonNoiseLines = lines.filter((line) => {
    if (isPermissionDeniedScanLine(line)) return false;
    if (/^(?:command failed with exit code \d+:|exit code \d+)$/i.test(line)) return false;
    if (line === command) return false;
    return true;
  });

  return nonNoiseLines.length === 0;
}

// Validate that targetPath is contained within basePath (prevent path traversal)
function isPathContained(targetPath, basePath) {
  const normalizedTarget = resolve(targetPath);
  const normalizedBase = resolve(basePath);
  return normalizedTarget.startsWith(normalizedBase + sep) || normalizedTarget === normalizedBase;
}

// Initialize .omc directory if needed; returns the omc root (not state subdir)
async function initOmcDir(directory) {
  const cwd = process.cwd();
  // Validate directory is contained within cwd
  if (!isPathContained(directory, cwd)) {
    // Fallback to cwd if directory attempts traversal
    directory = cwd;
  }
  const omcDir = await resolveOmcStateRoot(directory);
  const stateDir = join(omcDir, 'state');

  if (!existsSync(omcDir)) {
    try { mkdirSync(omcDir, { recursive: true }); } catch {}
  }
  if (!existsSync(stateDir)) {
    try { mkdirSync(stateDir, { recursive: true }); } catch {}
  }

  return omcDir;
}

// Read existing error state
function readErrorState(statePath) {
  try {
    if (!existsSync(statePath)) return null;
    const content = readFileSync(statePath, 'utf-8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

// Repeated-failure series, keyed by (tool, error signature) instead of the bare tool name. A
// mutating command with a recognized target path keys the series by the path instead, so one file
// ground in a circle by different methods is one series. The package rule (one attempt per model
// response) is kept; the series window is SERIES_WINDOW_MS.
function countFailureSeries(existingState, seriesKey, currentTime, packageKey) {
  // The key already holds the tool name, and the stored `tool_name` may be cut by the state limit.
  const sameSeries = existingState
    && existingState.version === 2 // an old (pre-series) or broken state starts a fresh series
    && existingState.error_key === seriesKey
    && Number.isFinite(new Date(existingState.timestamp).getTime());
  if (!sameSeries || currentTime - new Date(existingState.timestamp).getTime() > SERIES_WINDOW_MS) {
    return { n: 1, newAttempt: true, newSeries: true };
  }
  const samePackage = packageKey
    ? (existingState.package_key === packageKey)
    : (currentTime - (existingState.package_ts || 0) < PACKAGE_GAP_MS);
  if (samePackage) return { n: existingState.retry_count || 1, newAttempt: false }; // one attempt per response: no counting
  return { n: (existingState.retry_count || 1) + 1, newAttempt: true };
}

// Steering texts of a series. The nudge fires once per series at the nudge threshold; at the
// final threshold the final state fires once per series.
function seriesNudgeText(toolName, n) {
  return `[OMC FAILURE SERIES] Tool "${toolName}" returned the same error signature ${n} times in this series. Do not repeat the same action: inspect the latest failure, name the cause, pick a materially different approach (a different tool or different input) and run the narrowest verifying step; if the same error returns after two failed methods, end the turn with a line \`BLOCKED: <reason, at least 20 characters>\`. Do not write a report about this notice: at most one short sentence and resume the task.`;
}

function seriesEndStateText(toolName, n) {
  return `[OMC FAILURE SERIES: FINAL] Tool "${toolName}" has failed ${n} times with the same signature: two different methods failed. Stop retrying the same approach: try a different command or check dependencies; if the remaining work cannot be performed, end the turn with a line \`BLOCKED: <reason, at least 20 characters>\`; further repeats of the same action change nothing.`;
}

// Cuts every string longer than `limit` in the latest call and in each series entry; the hash keys stay whole.
function cutStrings(state, limit) {
  const cut = (entry) => {
    const out = { ...entry };
    for (const k of Object.keys(out)) {
      if (typeof out[k] === 'string' && !k.endsWith('_key') && out[k].length > limit) out[k] = out[k].slice(0, limit);
    }
    return out;
  };
  const out = cut(state);
  if (Array.isArray(state.series)) out.series = state.series.map(cut);
  return out;
}

// Write the failure-series state (version 2) under a hard byte limit: when the JSON exceeds it,
// string fields are progressively cut until it fits. Fail-open like the base write.
function writeFailureSeriesState(stateDir, toolName, retryCount, statePath, additional = {}) {
  const resolvedPath = statePath || join(stateDir, 'last-tool-error.json');

  let errorState = {
    version: 2,
    tool_name: toolName,
    error: GENERIC_ERROR_CLASS,
    timestamp: new Date().toISOString(),
    retry_count: retryCount,
    ...additional,
  };

  try {
    let text = JSON.stringify(errorState, null, 2);
    if (Buffer.byteLength(text) > STATE_LIMIT_BYTES) {
      let trimmed = errorState;
      for (const limit of [1200, 800, 400, 200, 100, 50, 20, 8]) {
        trimmed = cutStrings(trimmed, limit);
        text = JSON.stringify(trimmed, null, 2);
        if (Buffer.byteLength(text) <= STATE_LIMIT_BYTES) break;
      }
      // Last resort: the oldest other series go one at a time (`series` is newest first); the latest call stays.
      while (Buffer.byteLength(text) > STATE_LIMIT_BYTES && Array.isArray(trimmed.series) && trimmed.series.length > 0) {
        trimmed = { ...trimmed, series: trimmed.series.slice(0, -1) };
        text = JSON.stringify(trimmed, null, 2);
      }
      errorState = trimmed;
    }
    atomicWriteFileSync(resolvedPath, text);
  } catch {}
}

// The state keeps the recent series: the latest call at the top level, the other series in `series` (newest first).
// At most SERIES_KEEP series in all, under SERIES_LIST_LIMIT_BYTES for the `series` list,
// so alternating failures of two commands each reach the threshold.
const SERIES_KEEP = 5;
const SERIES_LIST_LIMIT_BYTES = 4096;

// The stored series of an error key: the top level or an entry of `series`, or null.
function seriesOf(state, seriesKey) {
  const entries = [state, ...(Array.isArray(state?.series) ? state.series : [])];
  return entries.find((e) => e && e.error_key === seriesKey) ?? null;
}

// The `series` list written with this call: the other kept series by recency. The call's own series is the
// top level, so it is left out here; a stored entry with the same key is replaced by it.
function recentSeries(state, own) {
  const seen = new Set([own.error_key]);
  const others = [state, ...(Array.isArray(state?.series) ? state.series : [])]
    .filter((e) => e && typeof e === 'object' && typeof e.error_key === 'string')
    .sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
  const list = [];
  for (const e of others) {
    if (seen.has(e.error_key)) continue;
    seen.add(e.error_key);
    const entry = { ...e };
    delete entry.series;
    list.push(entry);
  }
  let kept = list.slice(0, SERIES_KEEP - 1);
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify(kept)) > SERIES_LIST_LIMIT_BYTES) kept = kept.slice(0, -1);
  return kept;
}

// Write error state to a pre-resolved statePath (session-scoped or legacy)
function writeErrorState(stateDir, toolName, retryCount, statePath) {
  const resolvedPath = statePath || join(stateDir, 'last-tool-error.json');

  const errorState = {
    tool_name: toolName,
    error: GENERIC_ERROR_CLASS,
    timestamp: new Date().toISOString(),
    retry_count: retryCount,
  };

  try {
    atomicWriteFileSync(resolvedPath, JSON.stringify(errorState, null, 2));
  } catch {}
}

function shouldSuppressOptionalStartupMethodNotFound(toolName, error) {
  if (!OPTIONAL_STARTUP_READ_TOOL_NAMES.has(toolName)) {
    return false;
  }

  return /\bmethod not found\b/i.test(String(error || ''));
}

// Opt-in agent pool (OMC_JEV_POOL=1, or a spend ceiling): releases the reservation of a failed Agent/Task call. The pool module
// and the spend policy are imported only when one of them is set, so with both unset this hook does no extra work. The pool is
// independent of the skip switches and of the early returns below, and fails open.
async function agentPoolEnabled() {
  if (String(process.env.OMC_JEV_POOL ?? '').trim() === '1') return true;
  // spendPolicy is null unless a ceiling variable is non-empty, so without one the module is not loaded.
  if (!String(process.env.OMC_SPEND_CEILING_TOKENS ?? '').trim() && !String(process.env.OMC_SPEND_CEILING_USD ?? '').trim()) return false;
  const { spendPolicy } = await import('./lib/spend-admission.mjs');
  return spendPolicy(process.env) !== null;
}

// Time cap of the agent pool step (ms). SubagentStart and PostToolUseFailure have the shortest
// manifest timeout of the hooks that run this step, 3 s. run.cjs stops a hook 1.5 s before its
// manifest timeout on Windows, and the rest of the hook runs after this step, so 1 s leaves about
// 0.5 s for it there.
const AGENT_POOL_STEP_LIMIT_MS = 1000;
let agentPoolStepTimedOut = false;

async function runAgentPool(data) {
  if (!(await agentPoolEnabled())) return;
  let timer;
  try {
    const step = import('./lib/jev-pool.mjs').then(({ handlePoolHookEvent }) => handlePoolHookEvent(data));
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => {
        agentPoolStepTimedOut = true;
        resolve();
      }, AGENT_POOL_STEP_LIMIT_MS);
    });
    await Promise.race([step, limit]);
  } catch { /* fail-open */ } finally {
    clearTimeout(timer);
  }
}

// A step past its cap can leave its handler holding timers or sockets, which would keep the process
// alive until run.cjs kills it and drops its output. Once stdout is flushed, exit with the exit code.
// A Bash tool failure reaches this hook for both a test command that ran and failed and a command that failed before
// execution (for example a spawn EACCES or a failed `cd` in the accepted `cd <dir> && <test>` form). Only the former
// belongs to the test lifecycle.
function isAcceptedCdPrefix(command) {
  return /^\s*cd\s+(?:"(?:\\.|[^"])*"|'[^']*'|(?:\\.|[^\s;&|])+)\s*&&/.test(String(command ?? ''));
}

function isCdSetupFailure(text) {
  return /(?:^|\n)\s*(?:[^\n:]{1,40}:\s*){0,3}cd:\s+[^\n]*(?:No such file|not found|can't cd|cannot access|permission denied|not a directory)/i.test(text);
}

function isBashTestExecutionFailure(failure, command = '') {
  const text = typeof failure === 'string' ? failure : failure && typeof failure === 'object' ? JSON.stringify(failure) : '';
  if (!text.trim()) return false;
  const hasTestFailure = /\b(?:Test Files|Tests?|Spec Files|Test Suites?|Suites?)\s*:?\s*\d+\s+failed\b/i.test(text)
    || /^\s*(?:FAIL|FAILED)\b/m.test(text);
  const hasExitFailure = /^(?:Error: )?Exit code [1-9]\d*\s*$/m.test(text)
    || /\bexit\s+(?:code|status)\s*[:=]?\s*[1-9]\d*\b/i.test(text);
  // Explicit test evidence wins even when assertion output mentions EACCES/ENOENT/permission denied.
  if (hasTestFailure) return true;
  // The runner found nothing to run (no package script, no test files): no test ran, so this is not a red run.
  if (tddTestNotRun(text)) return false;
  if (hasExitFailure) {
    if (isAcceptedCdPrefix(command) && isCdSetupFailure(text)) return false;
    // Shell exit 126/127 without a test failure summary is a launch error (not executable / not found).
    return !/^(?:Error: )?Exit code (?:126|127)\s*$/m.test(text);
  }
  return false;
}

function exitAfterAgentPoolTimeout() {
  if (!agentPoolStepTimedOut) return;
  process.stdout.write('', () => process.exit(process.exitCode ?? 0));
}

// The 1Password reads of this hook: its timeout in hooks.json is 3 seconds, shorter than the one of PostToolUse.
const OP_MASK_READ_BUDGET_MS = 1_500;

async function main() {
  // Skip guard: honor DISABLE_OMC and OMC_SKIP_HOOKS (see issues #838, #3253).
  // Token `post-tool-use-failure` is preferred; `post-tool-use` is accepted for
  // compatibility with the sibling PostToolUse hook (post-tool-verifier.mjs).
  const _skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map(s => s.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    _skipHooks.includes('post-tool-use-failure') ||
    _skipHooks.includes('post-tool-use')
  ) {
    if (await agentPoolEnabled()) {
      try { await runAgentPool(JSON.parse(await readStdin())); } catch { /* fail-open */ }
    }
    console.log(JSON.stringify({ continue: true }));
    return;
  }

  try {
    const input = await readStdin();
    const parsed = JSON.parse(input);
    // The stored secret literals (secret-mask.mjs, the same as the PostToolUse hook). A sink that writes or sends call text gets
    // maskedData; a sink that only matches a path, a command or the error reads data. When a value the command used cannot be read,
    // data carries the notice in place of its output and error, so no sink receives them.
    const { literals: secretLiterals, notice: secretNotice, withheld: secretWithheld } = loadSecretLiterals(parsed.tool_input || parsed.toolInput, OP_MASK_READ_BUDGET_MS);
    const data = secretWithheld ? withheldCallData(parsed, secretWithheld) : parsed;
    const maskedData = maskedCallData(data, secretLiterals);

    // A failed tool answers its own Stream Deck entry too; the failure output never reaches PostToolUse.
    clearDeckEntry(data?.session_id || data?.sessionId, { toolUseId: data?.tool_use_id || null, toolName: data?.tool_name || null, toolInput: data?.tool_input || null });

    // Recovery (OMC_RECOVER=1): a failed answer to a pending AskUserQuestion removes its saved copy.
    if (process.env.OMC_RECOVER === '1') {
      try {
        const { clearPendingAskForHook } = await import(new URL('./lib/session-recover.mjs', import.meta.url));
        await clearPendingAskForHook(data);
      } catch {
        // Recovery is advisory.
      }
    }

    await runAgentPool(maskedData);

    // Opt-in shell checks (OMC_SHELL_CHECKS=1): record known Bash/PowerShell error classes. Never affects the hook.
    if (process.env.OMC_SHELL_CHECKS === '1' && (data?.tool_name === 'Bash' || data?.tool_name === 'PowerShell')) {
      try {
        const { hasShellToolError, recordShellToolErrors } = await import('./lib/shell-checks.mjs');
        if (hasShellToolError(data)) {
          const stateRoot = await resolveOmcStateRoot(data.cwd || data.directory || process.cwd());
          recordShellToolErrors('post-tool-use-failure', maskedData, { logDir: join(stateRoot, 'state', 'shell-checks') });
        }
      } catch { /* best-effort */ }
    }

    // Opt-in tool error class (OMC_TOOL_ERROR_TRACE=1): one tool_error event in the session trace for each failed call,
    // interrupts included. The classifier and the flow tracer load only with the variable set. Never affects the hook.
    if (process.env.OMC_TOOL_ERROR_TRACE === '1' && data?.tool_name && typeof data?.error === 'string' && data.error) {
      try {
        const sessionId = resolveHookSessionId(data);
        if (sessionId) {
          const { classifyToolError, toolErrorExcerpt } = await import('./lib/tool-error-class.mjs');
          const { recordToolError } = await import('../dist/hooks/subagent-tracker/flow-tracer.js');
          const { error_class, shell_class } = classifyToolError(data.tool_name, data.error, { isInterrupt: data.is_interrupt === true });
          recordToolError(data.cwd || data.directory || process.cwd(), sessionId, data.tool_name, error_class, toolErrorExcerpt(maskedData.error), shell_class);
        }
      } catch { /* best-effort */ }
    }

    // Event trace (OMC_TRACE_EVENTS=1): one tool_end event with success false per failed call, interrupts included.
    // Without a session id nothing is recorded. The module loads only with the variable set; a failure there never changes the hook.
    const traceSessionId = data?.session_id || data?.sessionId;
    if (process.env.OMC_TRACE_EVENTS === '1' && traceSessionId && data?.tool_name) {
      try {
        const { recordToolEvent } = await import('../dist/hooks/subagent-tracker/session-replay.js');
        recordToolEvent(data.cwd || data.directory || process.cwd(), traceSessionId, data.agent_id || 'main', data.tool_name, 'tool_end', data.duration_ms, false);
      } catch { /* best-effort */ }
    }

    // Session journal (OMC_COMPACT_STATE=1): the error goes to the journal too, without Jev (see session-journal.mjs).
    if (process.env.OMC_COMPACT_STATE === '1' && !data?.is_interrupt) {
      try {
        (await import('./lib/session-journal.mjs')).recordToolEvent('failure', maskedData, await resolveOmcStateRoot(data.cwd || data.directory || process.cwd()));
      } catch { /* never breaks the hook */ }
    }

    // Official SDK fields (snake_case)
    const toolName = data.tool_name || '';
    const toolInput = data.tool_input;
    const error = data.error || '';
    // The TDD verdict and the failure signature read the real error in memory; the files get only the verdict and the hashes.
    const realError = parsed.error || '';
    const isInterrupt = data.is_interrupt || false;
    const directory = data.cwd || data.directory || process.cwd();

    // Opt-in TDD guard (OMC_TDD_GUARD): a failed Bash command still wrote the files it names, so a test file it wrote is a test edit as a Write
    // does (post-tool-verifier.mjs records the same for a successful call), and a failed test command is a red run. A background task keeps
    // its mapping until its TaskOutput result is recorded. A user interrupt is neither.
    if (!isInterrupt && (toolName === 'Bash' || toolName === 'TaskOutput') && tddStateOn(process.env)) {
      try {
        // Under `omc secret proxy ... -- bash -c '<command>'` (the secrets group runs a command with a marker through it) the writes and the test are the inner command's, as in post-tool-verifier.mjs.
        const command = unwrapSecretProxy(typeof toolInput?.command === 'string' ? toolInput.command : '');
        const edit = toolName === 'Bash' ? tddFieldsOfBashWrite(command, directory, readTddRules(await resolveTddRulesRoot(directory)).rules) : [];
        const fields = toolName === 'Bash' && isBashTestExecutionFailure(realError, command) ? tddFieldsOfBash(command, { failed: true, output: realError }) : [];
        if (edit.length > 0 || fields.length > 0) {
          const { writePath } = await resolveSessionStatePathsForHook(directory, TDD_STATE_NAME, data.session_id || data.sessionId || undefined, { fileName: TDD_STATE_FILE });
          // The edit is stamped before the run, as in post-tool-verifier.mjs: the order of the two is kept.
          recordTddFields(writePath, edit);
          recordTddFields(writePath, fields);
        } else if (toolName === 'TaskOutput') {
          const taskId = tddTaskOutputTaskId(data.tool_input, error);
          const status = tddTaskOutputStatus(error);
          // A failed poll (for example an unreadable output file) is not a failed test result: keep the mapping for a later poll.
          if (taskId && tddTaskOutputTerminal(status) && tddTaskOutputFailed(error, status)) {
            const { writePath } = await resolveSessionStatePathsForHook(directory, TDD_STATE_NAME, data.session_id || data.sessionId || undefined, { fileName: TDD_STATE_FILE });
            tddFieldsOfTaskOutput(writePath, taskId, { failed: true });
          }
        }
      } catch { /* never breaks the hook */ }
    }

    // Ignore user interrupts
    if (isInterrupt) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    // Skip if no tool name or error
    if (!toolName || !error) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    if (shouldSuppressOptionalStartupMethodNotFound(toolName, error)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    if (shouldSuppressFilesystemScanPermissionNoise(toolName, toolInput, error)) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    // Resolve session id: payload wins over env var (hook context)
    const rawSessionId = resolveHookSessionId(data);
    const sessionId = validateSessionId(rawSessionId);

    // Initialize .omc root directory
    const omcRoot = await initOmcDir(directory);

    // Resolve state paths (session-scoped or legacy)
    const { stateDir, statePath } = resolveErrorStatePaths(omcRoot, sessionId);

    // Ensure session state dir exists when session-scoped
    if (sessionId) {
      try { mkdirSync(stateDir, { recursive: true }); } catch {}
    }

    // Repeated-failure series (on unless OMC_JEV_FAILURE_SERIES=0): failures of the same tool call
    // signature are counted per session; at the nudge threshold the hook adds a nudge to the
    // guidance, at the final threshold it escalates once per series. With the switch at 0 the hook
    // counts nothing and keeps the base guidance.
    const failureSeriesEnabled = String(process.env.OMC_JEV_FAILURE_SERIES ?? '').trim() !== '0';

    // Hoist retryCount so it is accessible for guidance generation after the lock
    let retryCount = 1;
    let steeringText = null; // series steering text of this call (nudge or final state); null = base text
    let seriesFlags = { nudge: false, end: false };

    // Series key (tool, signature hash), or (tool, path hash) for a mutating command with a
    // recognized target path; computed only when the series is enabled.
    let signatureHash = '';
    let seriesKey = '';
    let pathHash = '';
    // The package key (one attempt per model response) is read from the transcript before the
    // state lock; it stays null while the series is off (the transcript is then not read), and
    // the time-gap fallback of countFailureSeries (PACKAGE_GAP_MS) applies when it is null.
    let packageKey = null;
    if (failureSeriesEnabled) {
      ({ hash: signatureHash, key: seriesKey, pathHash } = errorSeriesKey(toolName, maskedData.tool_input, parsed.error || ''));
      const { lastAssistantMessageId } = await import('./lib/jev-denial-counter.mjs');
      packageKey = lastAssistantMessageId(
        typeof data.transcript_path === 'string' && data.transcript_path ? data.transcript_path : undefined,
      );
    }

    // Read-compute-write under lock to prevent concurrent retryCount corruption
    const stateWriteCompleted = withFileLockSync(statePath, () => {
      if (!failureSeriesEnabled) {
        writeErrorState(stateDir, toolName, retryCount, statePath);
        return;
      }
      // Read existing state and count the series number
      const existingState = readErrorState(statePath);
      const prior = seriesOf(existingState, seriesKey); // this call's series among the recent ones
      const currentTime = Date.now();
      const series = countFailureSeries(prior, seriesKey, currentTime, packageKey);
      retryCount = series.n;
      // A fresh series starts with fresh flags; flags are latched per series (each fires once).
      const previous = (series.newSeries || !prior)
        ? { nudge: false, end: false }
        : { nudge: prior.nudge_sent === 1, end: prior.end_sent === 1 };
      if (series.newAttempt) { // a package member fires nothing (one attempt per model response)
        if (series.n >= finalThreshold() && !previous.end) { // final state fires once per series
          const stuckHint = reportStuckHint(); // a pointer to report_stuck, only with OMC_REPORT_STUCK=1
          steeringText = seriesEndStateText(toolName, series.n) + (stuckHint ? `\n${stuckHint}` : '');
          seriesFlags = { nudge: true, end: true };
        } else if (series.n >= nudgeThreshold() && !previous.nudge && !previous.end) { // nudge fires once per series
          steeringText = seriesNudgeText(toolName, series.n);
          seriesFlags = { nudge: true, end: false };
        } else {
          seriesFlags = previous;
        }
      } else {
        seriesFlags = previous;
      }

      // Write the failure-series state (version 2)
      const fields = {
        signature_hash: signatureHash,
        path_hash: pathHash,
        error_key: seriesKey,
        call_key: callKey(toolName, maskedData.tool_input),
        package_key: packageKey || null,
        package_ts: currentTime,
        nudge_sent: seriesFlags.nudge ? 1 : 0,
        end_sent: seriesFlags.end ? 1 : 0,
      };
      const own = { version: 2, tool_name: toolName, error: GENERIC_ERROR_CLASS, timestamp: new Date(currentTime).toISOString(), retry_count: retryCount, ...fields };
      const others = recentSeries(existingState, own);
      writeFailureSeriesState(stateDir, toolName, retryCount, statePath, others.length > 0 ? { ...fields, series: others } : fields); // no empty `series` list
    });
    if (!stateWriteCompleted) {
      console.error('[omc-tool-failure] state write skipped because the exclusive lock was unavailable');
    }

    // The series that ends here (final state) marks its call as stopped when the loop guard runs in stop mode
    // (OMC_LOOP_GUARD=stop or a stop entry in OMC_LOOP_GUARD_AGENTS, resolved in lib/loop-guard.mjs): the same call is
    // refused by PreToolUse. Fail-open.
    if (steeringText && seriesFlags.end
      && (String(process.env.OMC_LOOP_GUARD ?? '').trim() === 'stop' || String(process.env.OMC_LOOP_GUARD_AGENTS ?? '').trim())) {
      try {
        await (await import('./lib/loop-guard.mjs')).markLoopGuardStopped(data, directory);
      } catch { /* the guard never changes the failure output */ }
    }
    // Opt-in (OMC_PAGE_RECOVERY=1): a WebFetch error that names a block points at the recovery skill.
    const pageRecoveryHint = process.env.OMC_PAGE_RECOVERY === '1' ? blockedErrorHint(toolName, maskedData.tool_input, maskedData.error || '') : null;

    // Inject continuation guidance so the model analyzes the error instead of stopping.
    // Without this, PostToolUseFailure returns silently and the model may end its turn.
    // The PostToolUse hook (post-tool-verifier.mjs) provides similar guidance for
    // successful Bash calls with error patterns, but PostToolUseFailure is a separate
    // event that needs its own guidance injection.
    let guidance;
    if (steeringText) {
      // A fired nudge or final state replaces the base text (each fires once per series).
      guidance = steeringText;
    } else {
      guidance = `Tool "${toolName}" failed. Analyze the error, fix the issue, and continue working.`;
    }
    if (pageRecoveryHint) guidance = `${guidance} ${pageRecoveryHint}`;
    // An unreadable secret store: the output is not masked, and the model is told so here (the PostToolUse notice reaches it only later).
    if (secretNotice) guidance = `${guidance} ${secretNotice}`;
    // An error that could not be masked: its text is not shown here, so the model is told not to repeat it.
    if (secretWithheld) guidance = `${guidance} [REDACT] The error of this call could not be masked: do not repeat its text.`;

    const computerNote = computerUseEnabled() ? computerFailureNote(toolName, error) : '';
    if (computerNote) guidance = `${guidance} ${computerNote}`;

    // A failed Read of an Office file: the model is pointed at document_read (while the document group is on).
    const documentNote = documentReadNote(toolName, maskedData.tool_input);
    if (documentNote) guidance = `${guidance} ${documentNote}`;

    console.log(JSON.stringify({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PostToolUseFailure',
        additionalContext: guidance,
      },
    }));
  } catch (error) {
    // Never block on hook errors
    console.log(JSON.stringify({ continue: true }));
  }
}

main().then(exitAfterAgentPoolTimeout);

#!/usr/bin/env node
/* global process, setTimeout, clearTimeout */
// OMC Post-Tool-Use-Failure Hook (Node.js)
// Tracks tool failures for retry guidance in Stop hook
// Writes last-tool-error-state.json (session-scoped) or last-tool-error.json (legacy)
// with tool name, input preview, error, and retry count

import { existsSync, readFileSync, readdirSync, mkdirSync } from 'fs';
import { join, sep, resolve } from 'path';
import { readStdin } from './lib/stdin.mjs';
import { clearDeckEntry } from './lib/deck-events.mjs';
import { isBackgroundCall } from './lib/background-call.mjs';
import { atomicWriteFileSync, withStateFileLockAtPathSync } from './lib/atomic-write.mjs';
import { getGlobalOmcStatePath } from './lib/global-state-root.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook, resolveTddRulesRoot } from './lib/state-root.mjs';
import { recordTddFields, tddFieldsOfBash, tddFieldsOfTaskOutput, tddStateOn, tddTaskOutputFailed, tddTaskOutputStatus, tddTaskOutputTaskId, tddTaskOutputTerminal, tddTestNotRun, TDD_STATE_FILE, TDD_STATE_NAME, readTddRules, tddFieldsOfBashWrite } from './lib/tdd-guard.mjs';
// Repeated-failure series (counting, steering texts and the state): see lib/failure-series-state.mjs.
import { failureSeriesOn, GENERIC_ERROR_CLASS, recordFailureSeries } from './lib/failure-series-state.mjs';
import { blockedErrorHint } from './lib/page-recovery-hint.mjs';
// Opt-in computer use (OMC_COMPUTER=1): the note after a failed call of the qwen-cua-driver tools.
import { computerUseEnabled } from './lib/computer-use.mjs';
import { computerFailureNote } from './computer-observe.mjs';
import { documentReadNote } from './lib/document-read-hint.mjs';
import { reportStuckHint } from './lib/report-stuck-hint.mjs';
import { loadSecretLiterals, maskedCallData, withheldCallData } from './lib/secret-literals.mjs';
import { commandAsWritten } from './lib/secret-substitute.mjs';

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

// Opt-in background limit (permissions.maxBackgroundTasks, OMC_MAX_BACKGROUND_TASKS; scripts/lib/background-limit.mjs): the reservation of a failed
// background call is dropped, so the call holds no slot. Which calls count is decided by background-call.mjs. Fail-open.
async function releaseBackgroundLimitReservation(payload) {
  const toolName = payload.tool_name || payload.toolName || '';
  const toolInput = payload.tool_input || payload.toolInput || {};
  if (!isBackgroundCall(toolName, toolInput, payload) || typeof payload.session_id !== 'string' || typeof payload.tool_use_id !== 'string') return;
  try {
    const lib = await import('./lib/background-limit.mjs');
    lib.releaseBackgroundReservation({
      omcRoot: await resolveOmcStateRoot(payload.cwd || payload.directory || process.cwd()),
      sessionId: payload.session_id,
      toolUseId: payload.tool_use_id,
    });
  } catch { /* fail-open */ }
}

// Whether the check-queue directory holds a tool ticket file. Read before the queue module is loaded.
function hasToolTicketFile() {
  try {
    return readdirSync(getGlobalOmcStatePath('check-queue')).some((name) => name.startsWith('tool-'));
  } catch {
    return false;
  }
}

// The check-queue slot of a failed Bash or Monitor call ends with the call (scripts/lib/check-queue.mjs). The queue module loads only when a
// tool ticket file exists. Fail-open.
async function releaseCheckQueueTicket(payload) {
  const toolName = payload.tool_name || payload.toolName || '';
  if (!/^(bash|monitor)$/i.test(toolName) || typeof payload.session_id !== 'string' || typeof payload.tool_use_id !== 'string') return;
  if (!hasToolTicketFile()) return;
  try {
    const lib = await import('./lib/check-queue.mjs');
    lib.releaseToolTicket({ sessionId: payload.session_id, toolUseId: payload.tool_use_id });
  } catch { /* fail-open */ }
}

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
    await releaseBackgroundLimitReservation(parsed);
    await releaseCheckQueueTicket(parsed);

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

    // Open questions (OMC_NOTIFY_OUTBOX=1): a failed answer to an AskUserQuestion closes its note on the phone. Not part of the recovery switch.
    if (process.env.OMC_NOTIFY_OUTBOX === '1') {
      try {
        const sessionId = data?.session_id || data?.sessionId;
        if ((data?.tool_name || data?.toolName) === 'AskUserQuestion' && typeof sessionId === 'string' && sessionId) {
          const { settleAskFromHook } = await import(new URL('./lib/settle-ask.mjs', import.meta.url));
          settleAskFromHook(sessionId, 'closed');
        }
      } catch {
        // Advisory: a phone note never blocks the hook.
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
        // A command with secret markers runs under `omc secret proxy` or after its secret reads: commandAsWritten takes both off, so the writes and the test are the command the model wrote, as in post-tool-verifier.mjs.
        const command = commandAsWritten(typeof toolInput?.command === 'string' ? toolInput.command : '');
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

    // Repeated-failure series (on unless OMC_JEV_FAILURE_SERIES=0): see lib/failure-series-state.mjs. At the nudge
    // threshold the hook adds a nudge to the guidance, at the final threshold it escalates once per series. With the
    // switch at 0 the hook counts nothing and keeps the base guidance.
    const failureSeriesEnabled = failureSeriesOn();

    // Hoist retryCount so it is accessible for guidance generation after the lock
    let retryCount = 1;
    let steeringText = null; // series steering text of this call (nudge or final state); null = base text
    let seriesFinal = false; // the steering text is the final state of its series

    // The package key (one attempt per model response) is read from the transcript before the state lock; it stays
    // null while the series is off (the transcript is then not read), and the time-gap fallback applies when it is null.
    let packageKey = null;
    if (failureSeriesEnabled) {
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
      const series = recordFailureSeries(statePath, readErrorState(statePath), {
        toolName,
        toolInput: maskedData.tool_input,
        error: parsed.error || '',
        packageKey,
      });
      retryCount = series.retryCount;
      steeringText = series.steeringText;
      seriesFinal = series.final;
    });
    if (steeringText && seriesFinal) {
      const stuckHint = reportStuckHint(); // a pointer to report_stuck, only with OMC_REPORT_STUCK=1
      if (stuckHint) steeringText = `${steeringText}\n${stuckHint}`;
    }
    if (!stateWriteCompleted) {
      console.error('[omc-tool-failure] state write skipped because the exclusive lock was unavailable');
    }

    // The series that ends here (final state) marks its call as stopped when the loop guard runs in stop mode
    // (OMC_LOOP_GUARD=stop or a stop entry in OMC_LOOP_GUARD_AGENTS, resolved in lib/loop-guard.mjs): the same call is
    // refused by PreToolUse. Fail-open.
    if (steeringText && seriesFinal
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

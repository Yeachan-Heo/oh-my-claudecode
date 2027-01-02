/**
 * Entry points of the recall hook for scripts/memory-recall.mjs. The script loads this module from
 * dist/hooks/memory-recall-bridge.mjs (built by scripts/build-memory-recall-bridge.mjs). Every entry point returns
 * nothing on failure, and the prompt turn gives up after PROMPT_BUDGET_MS: a best-effort limit, not a guarantee,
 * since synchronous reads of the wiki cannot be interrupted. The hook must never block the prompt.
 */

import { preCompactText, postCompactClear, recordShownApproved, runRecall, type ShownPage } from './recall.js';
import { isNoRecallTurn, isUserPrompt, recallMode } from './gate.js';
import {
  cancelRecallWorker, deliverRecallAnswer, isRecallWorker, recallAsyncOn, recallHandlePath, recallWaitMs, runRecallWorker,
  startRecallWorker, waitForRecallWorker,
} from './async.js';
import { recallFailedLogPath } from './log.js';
import type { ModelRunner } from './selector.js';
import { externalSessionStartText } from './external.js';
import { captureRemoteEvent, refusedKeyNameNotice, remoteSpoolPath } from '../../lib/memory-provider/remote-ingest.js';
import { resolveMemoryUtilityRoot, resolveSessionMemoryRoot } from '../project-memory/root.js';
import { refreshIndex } from '../wiki/memory-index.js';
import { memoryEgress } from '../../lib/external-policy.js';
import { isRememberRequest, recordLibraryRequest, recordUserRequest } from '../../features/memory/confirmation.js';
import { noProjectOf } from '../../lib/memory-location.js';
import { composeMemoryContext, memoryScopeOf, type MemoryContext } from '../memory-context/index.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';

/** The internal budget of one prompt turn; the hook entry in hooks/hooks.json allows 8 s. */
export const PROMPT_BUDGET_MS = 4000;

export interface HookTarget {
  /** The payload's cwd: a directory inside the project, resolved to the project memory root. */
  cwd: string;
  sessionId: string;
}

/** The session memory root of a hook payload's directory, or null when OMC_MEMORY=1 refuses its location: the hook then does nothing. */
function hookMemoryRoot(cwd: string): string | null {
  const session = resolveSessionMemoryRoot(cwd);
  return session.ok ? session.root : null;
}

function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<T>(resolve => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([work.catch(() => fallback), limit]).finally(() => clearTimeout(timer));
}

/**
 * The text to inject for a prompt, or null. In a directory in no project (the home directory, under OMC_MEMORY=1) only the approved
 * library entries are injected.
 */
export async function recallForPrompt(target: HookTarget & { prompt: string }): Promise<string | null> {
  const deadline = Date.now() + PROMPT_BUDGET_MS;
  const scope = memoryScopeOf(target.cwd);
  if (scope === null) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROMPT_BUDGET_MS);
  try {
    const result = await within(
      runRecall({
        root: scope.root,
        cwd: target.cwd, utilityRoot: scope.root === null ? null : resolveMemoryUtilityRoot(target.cwd),
        sessionId: target.sessionId,
        prompt: target.prompt,
        deadline,
        signal: controller.signal,
      }),
      PROMPT_BUDGET_MS,
      null,
    );
    return result?.context ?? null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** The fast answer of the prompt hook: approved items only, the same result without a worker. Null when nothing is injected. */
export async function recallDeterministic(target: HookTarget & { prompt: string }): Promise<string | null> {
  const deadline = Date.now() + PROMPT_BUDGET_MS;
  const scope = memoryScopeOf(target.cwd);
  if (scope === null) return null;
  const result = await within(
    runRecall({
      root: scope.root,
      cwd: target.cwd, utilityRoot: scope.root === null ? null : resolveMemoryUtilityRoot(target.cwd),
      sessionId: target.sessionId,
      prompt: target.prompt,
      deterministic: true,
      deadline,
    }),
    PROMPT_BUDGET_MS,
    null,
  );
  return result?.context ?? null;
}

/** Whether the prompt hook runs in async delivery: OMC_MEMORY_RECALL_DELIVERY=async with the recall switch on. */
export { recallAsyncOn, recallWaitMs };

/** Whether the recall serves this prompt at all: the user's own words, and not the no-recall line. The same gates as runRecall. */
export function recallEligible(prompt: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return isUserPrompt(prompt) && !isNoRecallTurn(prompt, env);
}

/** True inside the background worker, where the hook answers nothing (no recursion). */
export function recallWorkerGuard(env: NodeJS.ProcessEnv = process.env): boolean {
  return isRecallWorker(env);
}

/** Starts the worker of a prompt and returns its run id; null when the memory location is refused, so no worker starts. */
export function recallAsyncStart(input: HookTarget & { prompt: string; workerScript: string; env: NodeJS.ProcessEnv }): string | null {
  const scope = memoryScopeOf(input.cwd);
  if (scope === null) return null;
  return startRecallWorker({
    cwd: input.cwd, root: scope.root, sessionId: input.sessionId, prompt: input.prompt,
    workerScript: input.workerScript, env: input.env,
  });
}

/** Waits for the worker of a prompt for waitMs; `ready` once it has settled. Delivery is recallAsyncDeliver. */
export async function recallAsyncWait(input: HookTarget & { runId: string | null; waitMs: number }): Promise<{ ready: boolean }> {
  const scope = memoryScopeOf(input.cwd);
  if (scope === null || input.runId === null) return { ready: false };
  return waitForRecallWorker({
    root: scope.root, sessionId: input.sessionId, runId: input.runId, waitMs: input.waitMs,
  });
}

/** Drops the worker and the items of the last prompt: for a prompt the recall does not serve. */
export function recallAsyncCancel(target: HookTarget): void {
  try {
    const scope = memoryScopeOf(target.cwd);
    if (scope !== null) cancelRecallWorker(scope.root, target.sessionId);
  } catch {
    // Fail-open: a handle that cannot be removed is settled or superseded by the next prompt.
  }
}

/** The worker body: settles the handle of one prompt with its items. */
export async function recallAsyncRun(input: HookTarget & {
  prompt: string;
  runId: string;
  runModel?: ModelRunner;
}): Promise<void> {
  try {
    const scope = memoryScopeOf(input.cwd);
    if (scope === null) return;
    await runRecallWorker({
      cwd: input.cwd,
      root: scope.root,
      sessionId: input.sessionId,
      prompt: input.prompt,
      runId: input.runId,
      runModel: input.runModel,
    });
  } catch {
    // A worker that fails leaves its handle unsettled; the hook already answered.
  }
}

/** The items of the session's worker that are due, unframed, delivered once. Called by the hook and at PostToolUse. */
export function recallAsyncDeliver(target: HookTarget): string | null {
  try {
    const scope = memoryScopeOf(target.cwd);
    return scope === null ? null : deliverRecallAnswer(scope.root, target.sessionId);
  } catch {
    return null;
  }
}

export { captureRemoteEvent, recallFailedLogPath, recallHandlePath, refusedKeyNameNotice, remoteSpoolPath };

/** The memory root the prompt hook reads for `cwd`, so a refresh rebuilds the index the hook uses; null when the location is refused. */
export function anchoredMemoryRoot(cwd: string): string | null {
  return hookMemoryRoot(cwd);
}

/**
 * Rebuilds the memory index of a project root, in the refresh child of scripts/lib/memory-refresh.mjs. Nothing for a refused (null)
 * root. With `cwd` the security switch of that directory applies to the build, as it does to a prompt; without it only the root's
 * switch does. Returns nothing on failure: the index in place keeps serving the hook.
 */
export async function refreshMemoryIndex(root: string | null, cwd?: string): Promise<void> {
  if (root === null) return;
  try {
    await refreshIndex(root, memoryEgress(cwd ?? root, root));
  } catch {
    // Fail-open: a failed rebuild leaves the previous index in use.
  }
}

/** The external memory context of a session start (claude-mem), framed as untrusted data; null when none, or when the budget ends first. The request itself ends at the budget too. */
export function sessionStartExternal(input: { cwd: string; env?: NodeJS.ProcessEnv; budgetMs: number }): Promise<string | null> {
  return within(externalSessionStartText(input.cwd, input.env ?? process.env, input.budgetMs), input.budgetMs, null);
}

/** The input of a session start: the payload's directory and session, and the SessionStart source (startup, resume, compact or clear). */
export interface SessionStartMemoryInput {
  cwd: string;
  sessionId: string;
  source?: string;
  env?: NodeJS.ProcessEnv;
}

export type SessionStartMemory = MemoryContext;

/**
 * The memory blocks of a session start (composeMemoryContext). The caller runs it in a child process with a time limit. Nothing is
 * recorded here: the caller calls commitSessionStartMemory once it has written the blocks out. A valid answer is always an object,
 * also one with no blocks. Null means the module failed, so the caller must not read it as an empty context.
 */
export async function sessionStartMemory(input: SessionStartMemoryInput): Promise<SessionStartMemory | null> {
  try {
    return await composeMemoryContext({ cwd: input.cwd, sessionId: input.sessionId, source: input.source, env: input.env });
  } catch {
    // Fail-open: the start goes on without memory, and the caller sees the failure as null.
    return null;
  }
}

/**
 * Records the pages a session start wrote out as shown, so the prompts of the session do not repeat them within the dedupe window.
 * Only with OMC_MEMORY=1. Fail-open: a state file that cannot be written leaves the dedupe as it was.
 */
export function commitSessionStartMemory(input: { cwd: string; sessionId: string; source?: string; shown: ShownPage[] }): void {
  if (!memorySwitch('memory', process.env)) return;
  try {
    const scope = memoryScopeOf(input.cwd);
    if (scope !== null) recordShownApproved(scope.root, input.sessionId, input.shown, input.source === 'compact');
  } catch {
    // Fail-open: a store that cannot be written leaves the dedupe as it was.
  }
}

/** The list of items injected in this session, for the summary before a compaction. Only with OMC_MEMORY_RECALL=on. */
export async function recallPreCompact(target: HookTarget): Promise<string> {
  if (recallMode() !== 'on') return '';
  try {
    const root = hookMemoryRoot(target.cwd);
    return root === null ? '' : await preCompactText(root, target.sessionId);
  } catch {
    return '';
  }
}

/** Clears the dedupe state after a compaction. */
export function recallPostCompact(target: HookTarget): void {
  try {
    const root = hookMemoryRoot(target.cwd);
    if (root !== null) postCompactClear(root, target.sessionId);
  } catch {
    // Fail-open: a state file that cannot be written leaves the dedupe as it was.
  }
}

/** The session id the hook gives a payload that has none (scripts/memory-recall.mjs): such a session gets no mark. */
const NO_SESSION_ID = 'unknown';

/**
 * Makes the remember-request mark of a prompt, or ends the session's mark when the prompt is not a request. Only with OMC_MEMORY=1:
 * the mark is the approval of the next save in this session, and the prompt text is not stored. A remember request in a directory in no
 * project (the home directory, a filesystem root, a folder outside git) makes the library mark, and that one mark approves a save to the
 * library or to the folder's own memory. A remember request in a project makes its project mark. Every other prompt ends the library mark
 * of the session. A directory whose location is refused makes no mark. Fail-open: a store that cannot be read grants no mark and the
 * prompt goes on.
 */
export function recordRememberRequest(target: HookTarget & { prompt: string }): void {
  if (!memorySwitch('memory', process.env) || target.sessionId === NO_SESSION_ID) return;
  try {
    // A plain prompt is not checked against the location, so it costs no git call.
    const noProject = isRememberRequest(target.prompt) ? noProjectOf(target.cwd) : null;
    // One turn holds one mark. A directory in no project makes only the library mark; anywhere else the library mark of the session ends.
    recordLibraryRequest(target.sessionId, noProject === null ? '' : target.prompt);
    if (noProject !== null) return;
    const root = hookMemoryRoot(target.cwd);
    if (root !== null) recordUserRequest(root, target.sessionId, target.prompt);
  } catch {
    // Fail-open: a store that cannot be read grants no mark.
  }
}

export { recallSaveReminder } from './save-reminder.js';

/**
 * Entry points of the recall hook for scripts/memory-recall.mjs. The script loads this module from
 * dist/hooks/memory-recall-bridge.mjs (built by scripts/build-memory-recall-bridge.mjs). Every entry point returns
 * nothing on failure, and the prompt turn gives up after PROMPT_BUDGET_MS: a best-effort limit, not a guarantee,
 * since synchronous reads of the wiki cannot be interrupted. The hook must never block the prompt.
 */

import { preCompactText, postCompactClear, runRecall } from './recall.js';
import { isNoRecallTurn, isUserPrompt, recallMode } from './gate.js';
import {
  cancelRecallWorker, deliverRecallAnswer, isRecallWorker, recallAsyncOn, recallHandlePath, recallWaitMs, runRecallWorker,
  startRecallWorker, waitForRecallWorker,
} from './async.js';
import { recallFailedLogPath } from './log.js';
import type { ModelRunner } from './selector.js';
import { externalSessionStartText } from './external.js';
import { captureRemoteEvent, refusedKeyNameNotice, remoteSpoolPath } from '../../lib/memory-provider/remote-ingest.js';
import { resolveAnchoredProjectMemoryRoot, resolveMemoryUtilityRoot } from '../project-memory/root.js';
import { refreshIndex } from '../wiki/memory-index.js';

/** The internal budget of one prompt turn; the hook entry in hooks/hooks.json allows 8 s. */
export const PROMPT_BUDGET_MS = 4000;

export interface HookTarget {
  /** The payload's cwd: a directory inside the project, resolved to the project memory root. */
  cwd: string;
  sessionId: string;
}

function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<T>(resolve => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([work.catch(() => fallback), limit]).finally(() => clearTimeout(timer));
}

/** The text to inject for a prompt, or null. */
export async function recallForPrompt(target: HookTarget & { prompt: string }): Promise<string | null> {
  const deadline = Date.now() + PROMPT_BUDGET_MS;
  const root = resolveAnchoredProjectMemoryRoot(target.cwd);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROMPT_BUDGET_MS);
  try {
    const result = await within(
      runRecall({
        root,
        utilityRoot: resolveMemoryUtilityRoot(root),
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
  const root = resolveAnchoredProjectMemoryRoot(target.cwd);
  const result = await within(
    runRecall({
      root,
      utilityRoot: resolveMemoryUtilityRoot(root),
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

/** Starts the worker of a prompt and returns its run id. */
export function recallAsyncStart(input: HookTarget & { prompt: string; workerScript: string; env: NodeJS.ProcessEnv }): string {
  return startRecallWorker({
    root: resolveAnchoredProjectMemoryRoot(input.cwd), sessionId: input.sessionId, prompt: input.prompt,
    workerScript: input.workerScript, env: input.env,
  });
}

/** Waits for the worker of a prompt for waitMs; `ready` once it has settled. Delivery is recallAsyncDeliver. */
export function recallAsyncWait(input: HookTarget & { runId: string; waitMs: number }) {
  return waitForRecallWorker({
    root: resolveAnchoredProjectMemoryRoot(input.cwd), sessionId: input.sessionId, runId: input.runId, waitMs: input.waitMs,
  });
}

/** Drops the worker and the items of the last prompt: for a prompt the recall does not serve. */
export function recallAsyncCancel(target: HookTarget): void {
  try {
    cancelRecallWorker(resolveAnchoredProjectMemoryRoot(target.cwd), target.sessionId);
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
    await runRecallWorker({
      root: resolveAnchoredProjectMemoryRoot(input.cwd),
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
    return deliverRecallAnswer(resolveAnchoredProjectMemoryRoot(target.cwd), target.sessionId);
  } catch {
    return null;
  }
}

export { captureRemoteEvent, recallFailedLogPath, recallHandlePath, refusedKeyNameNotice, remoteSpoolPath };

/** The memory root the prompt hook reads for `cwd`, so a refresh rebuilds the index the hook uses. */
export function anchoredMemoryRoot(cwd: string): string {
  return resolveAnchoredProjectMemoryRoot(cwd);
}

/** Rebuilds the memory index of a project root, in the refresh child of scripts/lib/memory-refresh.mjs. Returns nothing on failure: the index in place keeps serving the hook. */
export async function refreshMemoryIndex(root: string): Promise<void> {
  try {
    await refreshIndex(root);
  } catch {
    // Fail-open: a failed rebuild leaves the previous index in use.
  }
}

/** The external memory context of a session start (claude-mem), framed as untrusted data; null when none, or when the budget ends first. The request itself ends at the budget too. */
export function sessionStartExternal(input: { cwd: string; env?: NodeJS.ProcessEnv; budgetMs: number }): Promise<string | null> {
  return within(externalSessionStartText(input.cwd, input.env ?? process.env, input.budgetMs), input.budgetMs, null);
}

/** The list of items injected in this session, for the summary before a compaction. Only with OMC_MEMORY_RECALL=on. */
export function recallPreCompact(target: HookTarget): string {
  if (recallMode() !== 'on') return '';
  try {
    return preCompactText(resolveAnchoredProjectMemoryRoot(target.cwd), target.sessionId);
  } catch {
    return '';
  }
}

/** Clears the dedupe state after a compaction. */
export function recallPostCompact(target: HookTarget): void {
  try {
    postCompactClear(resolveAnchoredProjectMemoryRoot(target.cwd), target.sessionId);
  } catch {
    // Fail-open: a state file that cannot be written leaves the dedupe as it was.
  }
}

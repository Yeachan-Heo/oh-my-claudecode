/**
 * Entry points of the recall hook for scripts/memory-recall.mjs. The script loads this module from
 * dist/hooks/memory-recall-bridge.mjs (built by scripts/build-memory-recall-bridge.mjs). Every entry point returns
 * nothing on failure, and the prompt turn gives up after PROMPT_BUDGET_MS: a best-effort limit, not a guarantee,
 * since synchronous reads of the wiki cannot be interrupted. The hook must never block the prompt.
 */

import { preCompactText, postCompactClear, runRecall } from './recall.js';
import { recallMode } from './gate.js';
import {
  isRecallWorker, recallAsyncOn, recallHandlePath, recallWaitMs, runRecallWorker, startRecallWorker,
  takeRecallAnswer, waitForRecallWorker,
} from './async.js';
import { recallFailedLogPath } from './log.js';
import type { ModelRunner } from './selector.js';
import { externalSessionStartText } from './external.js';
import { captureRemoteEvent, remoteSpoolPath } from '../../lib/memory-provider/remote-ingest.js';
import { resolveProjectMemoryRoot } from '../project-memory/root.js';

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
  const root = resolveProjectMemoryRoot(target.cwd);
  const result = await within(
    runRecall({ root, sessionId: target.sessionId, prompt: target.prompt, deadline }),
    PROMPT_BUDGET_MS,
    null,
  );
  return result?.context ?? null;
}

/** The fast answer of the prompt hook: approved items only, the same result without a worker. Null when nothing is injected. */
export async function recallDeterministic(target: HookTarget & { prompt: string }): Promise<string | null> {
  const deadline = Date.now() + PROMPT_BUDGET_MS;
  const root = resolveProjectMemoryRoot(target.cwd);
  const result = await within(
    runRecall({ root, sessionId: target.sessionId, prompt: target.prompt, deterministic: true, deadline }),
    PROMPT_BUDGET_MS,
    null,
  );
  return result?.context ?? null;
}

/** Whether the prompt hook runs in async delivery: OMC_MEMORY_RECALL_DELIVERY=async with the recall switch on. */
export { recallAsyncOn, recallWaitMs };

/** True inside the background worker, where the hook answers nothing (no recursion). */
export function recallWorkerGuard(env: NodeJS.ProcessEnv = process.env): boolean {
  return isRecallWorker(env);
}

/** Starts the worker of a prompt and returns its run id. */
export function recallAsyncStart(input: HookTarget & { prompt: string; workerScript: string; env: NodeJS.ProcessEnv }): string {
  return startRecallWorker({
    root: resolveProjectMemoryRoot(input.cwd), sessionId: input.sessionId, prompt: input.prompt,
    workerScript: input.workerScript, env: input.env,
  });
}

/** Waits for the worker of a prompt for waitMs; `ready` with its framed text (or null) once it has settled. */
export function recallAsyncWait(input: HookTarget & { runId: string; waitMs: number }) {
  return waitForRecallWorker({
    root: resolveProjectMemoryRoot(input.cwd), sessionId: input.sessionId, runId: input.runId, waitMs: input.waitMs,
  });
}

/** The worker body: settles the handle of one prompt. `envelope` frames the text as untrusted data. */
export async function recallAsyncRun(input: HookTarget & {
  prompt: string;
  runId: string;
  envelope: (text: string) => string;
  runModel?: ModelRunner;
}): Promise<void> {
  try {
    await runRecallWorker({
      root: resolveProjectMemoryRoot(input.cwd),
      sessionId: input.sessionId,
      prompt: input.prompt,
      runId: input.runId,
      envelope: input.envelope,
      runModel: input.runModel,
    });
  } catch {
    // A worker that fails leaves its handle unsettled; the hook already answered.
  }
}

/** The answer of the session's worker, delivered once. Read at PostToolUse. */
export function recallAsyncTake(target: HookTarget): string | null {
  try {
    return takeRecallAnswer(resolveProjectMemoryRoot(target.cwd), target.sessionId);
  } catch {
    return null;
  }
}

export { captureRemoteEvent, recallFailedLogPath, recallHandlePath, remoteSpoolPath };

/** The external memory context of a session start (claude-mem), framed as untrusted data; null when none, or when the budget ends first. */
export function sessionStartExternal(input: { cwd: string; env?: NodeJS.ProcessEnv; budgetMs: number }): Promise<string | null> {
  return within(externalSessionStartText(input.cwd, input.env ?? process.env), input.budgetMs, null);
}

/** The list of items injected in this session, for the summary before a compaction. Only with OMC_MEMORY_RECALL=on. */
export function recallPreCompact(target: HookTarget): string {
  if (recallMode() !== 'on') return '';
  try {
    return preCompactText(resolveProjectMemoryRoot(target.cwd), target.sessionId);
  } catch {
    return '';
  }
}

/** Clears the dedupe state after a compaction. */
export function recallPostCompact(target: HookTarget): void {
  try {
    postCompactClear(resolveProjectMemoryRoot(target.cwd), target.sessionId);
  } catch {
    // Fail-open: a state file that cannot be written leaves the dedupe as it was.
  }
}

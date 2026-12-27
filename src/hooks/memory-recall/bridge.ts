/**
 * Entry points of the recall hook for scripts/memory-recall.mjs. The script loads this module from
 * dist/hooks/memory-recall-bridge.mjs (built by scripts/build-memory-recall-bridge.mjs). Every entry point returns
 * nothing on failure, and the prompt turn gives up after PROMPT_BUDGET_MS: a best-effort limit, not a guarantee,
 * since synchronous reads of the wiki cannot be interrupted. The hook must never block the prompt.
 */

import { preCompactText, postCompactClear, runRecall } from './recall.js';
import { recallMode } from './gate.js';
import { resolveAnchoredProjectMemoryRoot, resolveMemoryUtilityRoot } from '../project-memory/root.js';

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

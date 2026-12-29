/**
 * Entry points of the recall hook for scripts/memory-recall.mjs. The script loads this module from
 * dist/hooks/memory-recall-bridge.mjs (built by scripts/build-memory-recall-bridge.mjs). Every entry point returns
 * nothing on failure, and the prompt turn gives up after PROMPT_BUDGET_MS: a best-effort limit, not a guarantee,
 * since synchronous reads of the wiki cannot be interrupted. The hook must never block the prompt.
 */
import { recallAsyncOn, recallHandlePath, recallWaitMs } from './async.js';
import { recallFailedLogPath } from './log.js';
import type { ModelRunner } from './selector.js';
import { captureRemoteEvent, remoteSpoolPath } from '../../lib/memory-provider/remote-ingest.js';
/** The internal budget of one prompt turn; the hook entry in hooks/hooks.json allows 8 s. */
export declare const PROMPT_BUDGET_MS = 4000;
export interface HookTarget {
    /** The payload's cwd: a directory inside the project, resolved to the project memory root. */
    cwd: string;
    sessionId: string;
}
/** The text to inject for a prompt, or null. */
export declare function recallForPrompt(target: HookTarget & {
    prompt: string;
}): Promise<string | null>;
/** The fast answer of the prompt hook: approved items only, the same result without a worker. Null when nothing is injected. */
export declare function recallDeterministic(target: HookTarget & {
    prompt: string;
}): Promise<string | null>;
/** Whether the prompt hook runs in async delivery: OMC_MEMORY_RECALL_DELIVERY=async with the recall switch on. */
export { recallAsyncOn, recallWaitMs };
/** Whether the recall serves this prompt at all: the user's own words, and not the no-recall line. The same gates as runRecall. */
export declare function recallEligible(prompt: string, env?: NodeJS.ProcessEnv): boolean;
/** True inside the background worker, where the hook answers nothing (no recursion). */
export declare function recallWorkerGuard(env?: NodeJS.ProcessEnv): boolean;
/** Starts the worker of a prompt and returns its run id. */
export declare function recallAsyncStart(input: HookTarget & {
    prompt: string;
    workerScript: string;
    env: NodeJS.ProcessEnv;
}): string;
/** Waits for the worker of a prompt for waitMs; `ready` once it has settled. Delivery is recallAsyncDeliver. */
export declare function recallAsyncWait(input: HookTarget & {
    runId: string;
    waitMs: number;
}): Promise<{
    ready: true;
} | {
    ready: false;
}>;
/** Drops the worker and the items of the last prompt: for a prompt the recall does not serve. */
export declare function recallAsyncCancel(target: HookTarget): void;
/** The worker body: settles the handle of one prompt with its items. */
export declare function recallAsyncRun(input: HookTarget & {
    prompt: string;
    runId: string;
    runModel?: ModelRunner;
}): Promise<void>;
/** The items of the session's worker that are due, unframed, delivered once. Called by the hook and at PostToolUse. */
export declare function recallAsyncDeliver(target: HookTarget): string | null;
export { captureRemoteEvent, recallFailedLogPath, recallHandlePath, remoteSpoolPath };
/** The external memory context of a session start (claude-mem), framed as untrusted data; null when none, or when the budget ends first. */
export declare function sessionStartExternal(input: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    budgetMs: number;
}): Promise<string | null>;
/** The list of items injected in this session, for the summary before a compaction. Only with OMC_MEMORY_RECALL=on. */
export declare function recallPreCompact(target: HookTarget): string;
/** Clears the dedupe state after a compaction. */
export declare function recallPostCompact(target: HookTarget): void;

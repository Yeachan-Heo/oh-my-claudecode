/**
 * Background delivery of the recall hook (OMC_MEMORY_RECALL_DELIVERY=async, with OMC_MEMORY_RECALL=on).
 *
 * The prompt hook always runs the synchronous part (recall.ts, deterministic: reminders about changed or removed items,
 * the external source, the turn counter and the approved items), and starts one detached worker per prompt. The worker
 * selects the items of the prompt and settles the session's handle with them. The hook delivers those items when the
 * worker settles within OMC_RECALL_WAIT_MS, and otherwise the next PostToolUse of the main thread delivers them. An item
 * counts as injected only when it is delivered, and an item that was injected within the dedupe window is never delivered
 * again. The worker does not run the wiki search, the judge, the reranker or the hints: async delivery has none of them.
 * A new prompt stops the worker of the previous prompt, but only when the process still has the start identity recorded
 * in the handle: a PID that was reused by another process is never signalled.
 */
import { type ModelRunner } from './selector.js';
/** One item the worker selected: delivered later, never before the synchronous part has settled. */
export interface RecallItem {
    id: string;
    sha256: string;
    preview: string;
    text: string;
}
/** The handle of one session: the last prompt's worker and, once it has settled, the items it selected. */
export interface RecallHandle {
    runId: string;
    pid: number | null;
    procStart: string | null;
    startedAt: string;
    settledAt: string | null;
    items: RecallItem[];
}
/** OMC_MEMORY_RECALL_DELIVERY: async only when set to async; anything else is sync. */
export declare function recallDeliveryAsync(env?: NodeJS.ProcessEnv): boolean;
/** OMC_RECALL_WORKER=1 marks the worker process: it never starts another worker. */
export declare function isRecallWorker(env?: NodeJS.ProcessEnv): boolean;
/** Whether the prompt hook starts the worker: async delivery with the recall switch on, and not inside a worker. */
export declare function recallAsyncOn(env?: NodeJS.ProcessEnv): boolean;
/** OMC_RECALL_WAIT_MS: how long the prompt hook waits for its worker, in milliseconds (0 to 5000, default 100). */
export declare function recallWaitMs(env?: NodeJS.ProcessEnv): number;
/** The handle file of a session: <state>/state/recall/<session>.json. The name is hashed, so any session id is safe. */
export declare function recallHandlePath(root: string, sessionId: string): string;
/**
 * Starts the worker of a prompt and returns its run id. The worker of the previous prompt is stopped first, and the
 * previous handle's claim is dropped. The worker reads the prompt from its stdin.
 */
export declare function startRecallWorker(input: {
    root: string;
    sessionId: string;
    prompt: string;
    workerScript: string;
    env: NodeJS.ProcessEnv;
}): string;
/**
 * Ends the session's recall without a new prompt worker: the worker of the last prompt is stopped and its items are
 * dropped. Used for a prompt that the recall does not serve, so that an earlier answer is not delivered in its turn.
 */
export declare function cancelRecallWorker(root: string, sessionId: string): void;
/**
 * Waits up to waitMs for the worker of runId. Ready when the worker has settled (with its items, possibly none). Not
 * ready when the time is up or another prompt has taken the handle. Waiting marks nothing: delivery does that.
 */
export declare function waitForRecallWorker(input: {
    root: string;
    sessionId: string;
    runId: string;
    waitMs: number;
}): Promise<{
    ready: true;
} | {
    ready: false;
}>;
/**
 * The items of the session's worker that are due now, unframed, or null. Called after the synchronous part of the prompt
 * (the hook) and at PostToolUse. An item that was injected within the dedupe window is left out. The items that remain
 * are recorded as injected here, the only moment an item of the worker counts as injected.
 */
export declare function deliverRecallAnswer(root: string, sessionId: string): string | null;
/**
 * The worker process: selects the items of one prompt and settles the handle with them. Records nothing as injected
 * (delivery does that), writes nothing when another prompt has taken the handle, and records a recall_failed row when
 * the model selector cannot answer.
 */
export declare function runRecallWorker(input: {
    root: string;
    sessionId: string;
    prompt: string;
    runId: string;
    /** The model of OMC_MEMORY_SELECTOR=model; without it the model selector cannot answer. */
    runModel?: ModelRunner;
    now?: number;
}): Promise<void>;
/** Records a worker failure in the recall log. The caller settles the handle without items. */
export declare function recordRecallFailed(root: string, sessionId: string, reason: string, now?: number): void;

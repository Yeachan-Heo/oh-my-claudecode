/**
 * One recall turn: gate, approved candidates, reminders about changed items, dedupe, a search of the wiki index for
 * the rest (judged, reranked, or shown as pointers), and the text to inject. The on mode injects and records the
 * injected items, then offers the optional hint. The shadow mode returns before anything is recorded: its row shows
 * what the on mode would inject, but it does not simulate dedupe, reminders, the judge breaker or hints.
 * The hook script frames the returned text as untrusted data and writes it out.
 */
import { type RecallMode } from './gate.js';
import { type RecallState } from './state.js';
export interface RecallInput {
    /** Project root: the directory whose .omc/ holds the wiki and the session state. */
    root: string;
    /** Memory utility root (resolveMemoryUtilityRoot): where the utility observations and their effects are. */
    utilityRoot: string;
    sessionId: string;
    prompt: string;
    env?: NodeJS.ProcessEnv;
    now?: number;
    /**
     * The synchronous part of the async hook, which runs on every prompt beside the worker: approved items, reminders and
     * the external source only. No wiki search, judge, reranker or hint, so it finishes at once.
     */
    deterministic?: boolean;
    /**
     * Epoch ms after which the caller has given up. No judge call starts after it, and a result computed after it
     * is not recorded: the caller did not inject it, so the dedupe state must not say it did.
     */
    deadline?: number;
    /** Cancels requests that outlive the caller's budget, such as embedding calls. */
    signal?: AbortSignal;
}
export interface RecallResult {
    mode: RecallMode;
    /** Text for additionalContext, unframed; null when nothing is injected. */
    context: string | null;
}
/** Approved items with at least this many shared words are injected. */
export declare const MIN_HIT = 1;
export declare const MAX_ITEMS = 3;
/** The ids that memory utility attenuated (OMC_MEMORY_UTILITY=1): left out of automatic recall, never deleted. */
export declare function attenuatedIds(root: string, env?: NodeJS.ProcessEnv): Set<string>;
export declare function dedupedRecently(state: RecallState, id: string): boolean;
/**
 * Run one recall turn for a prompt. Off unless OMC_MEMORY_RECALL is on or shadow. Never throws for a missing
 * wiki or project memory; callers add their own time budget and fail-open handling.
 */
export declare function runRecall(input: RecallInput): Promise<RecallResult>;
/** The list of items injected in this session, for the summary before a compaction. Empty when none. */
export declare function preCompactText(root: string, sessionId: string): string;
/** After a compaction the injected text may be gone from the context: the next turn may inject it again. */
export declare function postCompactClear(root: string, sessionId: string): void;

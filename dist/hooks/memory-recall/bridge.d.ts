/**
 * Entry points of the recall hook for scripts/memory-recall.mjs. The script loads this module from
 * dist/hooks/memory-recall-bridge.mjs (built by scripts/build-memory-recall-bridge.mjs). Every entry point returns
 * nothing on failure, and the prompt turn gives up after PROMPT_BUDGET_MS: a best-effort limit, not a guarantee,
 * since synchronous reads of the wiki cannot be interrupted. The hook must never block the prompt.
 */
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
/** The list of items injected in this session, for the summary before a compaction. Only with OMC_MEMORY_RECALL=on. */
export declare function recallPreCompact(target: HookTarget): string;
/** Clears the dedupe state after a compaction. */
export declare function recallPostCompact(target: HookTarget): void;

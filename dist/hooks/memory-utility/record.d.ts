/**
 * Recording of memory utility observations (OMC_MEMORY_UTILITY=1): the recall tools' results and the project's test or
 * lint command after a recall (PostToolUse), the owner's correction of an injected item (UserPromptSubmit) and the
 * owner's verdict (memory_feedback). A row holds memory ids, a label and an evidence tier; no text is stored.
 */
export type FeedbackVerdict = 'helpful' | 'harmful' | 'outdated';
/** What a Bash run tells the observations: it passed, it failed, or it has no verdict yet (interrupted, or in the background). */
export type BashOutcome = 'passed' | 'failed' | 'inconclusive';
export interface PostToolEvent {
    sessionId: string;
    toolName: string;
    toolInput: unknown;
    /** The tool output as text; a structured output as its JSON. */
    responseText: string;
    /** Bash only; other tools pass 'inconclusive'. */
    bashOutcome: BashOutcome;
}
/**
 * One PostToolUse event. The project's test or lint command that fails, then passes after a recall, gives one `set`
 * observation: helpful, from deterministic_effect. A run with no verdict (interrupted, or in the background) is neither.
 * `root` is the memory utility root, where the observations go; `recallRoot` is resolveAnchoredProjectMemoryRoot(cwd),
 * where the recall state and the project memory are read.
 */
export declare function recordPostTool(root: string, recallRoot: string, event: PostToolEvent): Promise<void>;
/**
 * A user prompt that corrects an item injected in this session and names it: one harmful owner_correction on that
 * item. An item the judge or the reranker chose counts as injected too. A correction that names no injected item
 * records nothing.
 */
export declare function recordOwnerCorrection(root: string, recallRoot: string, input: {
    sessionId: string;
    prompt: string;
}): void;
/** The owner's verdict on one memory item, from memory_feedback. `outdated` counts as harmful. */
export declare function recordFeedback(root: string, feedback: {
    id: string;
    verdict: FeedbackVerdict;
}): void;

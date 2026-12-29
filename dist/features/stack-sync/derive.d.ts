/**
 * Lifecycle of a dependent layer in a PR stack. Pure functions: the caller gathers the evidence
 * (GitHub PR state, git merge-base) and this module only classifies it.
 *
 * Only a layer still in progress (child PR OPEN) can ask for an action. Every other case reports
 * `unknown` or a non-actionable state, so a closed or missing layer never produces a sync prompt.
 */
export type StackLifecycleState = 'upstream-merged-retarget' | 'upstream-updated-stale' | 'upstream-blocked' | 'up-to-date' | 'unknown';
export interface StackChildLayer {
    state: string;
    headRefName: string;
    baseRefName?: string;
    headRefOid: string;
}
export interface StackParentLayer {
    state: string;
    headRefName: string;
    /** The branch the parent PR targets. A merged parent's changes are on it. */
    baseRefName: string;
    headRefOid: string;
}
export interface StackLayerEvidence {
    child: StackChildLayer;
    /** Parent PR found by the child's base branch; null when there is no such PR. */
    parent: StackParentLayer | null;
    /** Commit the child was built on, from git merge-base of the two heads; null when unavailable. */
    mergeBaseOid: string | null;
    blockers: string[];
}
export interface StackLifecycle {
    state: StackLifecycleState;
    actionable: boolean;
    blockers: string[];
}
/** Strip control characters and cap the length. Used for every ref and title shown or embedded. */
export declare function sanitizeStackText(value: string): string;
export declare function deriveStackLifecycle(evidence: StackLayerEvidence): StackLifecycle;
export interface StackSyncPromptInput {
    headRefName: string;
    baseRefName: string;
    parentHeadRefName: string;
    title: string;
    state: StackLifecycleState;
}
/**
 * Structured sync prompt for a dependent layer. Gives no authority to force-push, merge, or message anyone:
 * the human approves it before a layer receives it.
 */
export declare function buildStackSyncPrompt(input: StackSyncPromptInput): string;

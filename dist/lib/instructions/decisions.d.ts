/**
 * Reviewer decisions: the rule ids a person declined. Kept in the omc state of this machine (.omc/, or OMC_STATE_DIR
 * when it is set), one file per repository, so they outlive a worktree. plan and propose never offer a declined rule.
 */
export interface InstructionsDecisions {
    /** Every declined rule id: the removed ones and the ones a closed PR declined. */
    declined: string[];
    /** The ids declined because a person removed their line from the branch. */
    removed: string[];
}
/**
 * The decisions file of the repository at `root`. A workspace keeps several repositories under one .omc, and the
 * declines of each come from its own branch and PRs, so the file name carries a hash of the repository path.
 */
export declare function decisionsPath(root: string): string;
export declare function readInstructionsDecisions(root: string): InstructionsDecisions;
export declare function writeInstructionsDecisions(root: string, decisions: InstructionsDecisions): void;
/**
 * The removed ids after a review of the branch. `botIds` are the rules the bot last wrote and `tipIds` the rules on
 * the branch now: a rule whose line a person removed is declined, and it stops being declined once its line is back
 * on the branch.
 */
export declare function updateRemoved(removed: readonly string[], botIds: readonly string[], tipIds: readonly string[]): string[];
/** Declined ids plus `ids`. */
export declare function addDeclined(declined: readonly string[], ids: readonly string[]): string[];

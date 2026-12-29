/**
 * Review plan for `omc review plan`: splits a change into review units of about 300 changed lines, leaves out the files
 * that cannot hold reviewable content, computes the wrapper signal that gates the 1e angle, and, when asked, says whether
 * the change is too large for one reader and how many extra passes its units would take.
 *
 * The unit split follows the triage template of zeroshot (MIT, native_v2_templates/code_review/triage.md): a unit keeps an
 * implementation with its test, and the rest is grouped by directory. The wrapper vocabulary and the substring match
 * follow packages/cli/src/commands/review/lib/diff-plan.ts of qwen-code (Apache-2.0).
 */
export declare const UNIT_LINE_TARGET = 300;
export declare const DEFAULT_MAX_UNITS = 6;
/**
 * `unreadable`: a directory (a nested repository), a file that cannot be read, or an untracked file over the read limit.
 * `omc-state`: a path with a `.omc` segment, except the skills under `.omc/skills`.
 */
export type ExclusionReason = 'lockfile' | 'binary' | 'generated' | 'vendored' | 'unreadable' | 'omc-state';
/**
 * One changed file with the facts the plan needs. `added` and `removed` count lines; `addedLines` is the added text.
 * `unreadable` is set when the file has no text that the plan can read.
 */
export interface ChangedFile {
    path: string;
    added: number;
    removed: number;
    binary: boolean;
    generated: boolean;
    addedLines: string[];
    unreadable?: boolean;
}
export interface ReviewUnit {
    name: string;
    files: string[];
    changedLines: number;
}
export interface ExcludedFile {
    path: string;
    reason: ExclusionReason;
}
export interface ReviewPlan {
    head: string;
    units: ReviewUnit[];
    excluded: ExcludedFile[];
    /** Included files that no unit holds. Empty by construction; a check that the split lost nothing. */
    uncovered: string[];
    /** True when a reviewed file's path or added line matches the wrapper vocabulary. */
    wrapperSignal: boolean;
    /** Set only when the suggestion is asked for: true when the change is too large for one reader. */
    suggestUnits?: boolean;
    /** Set only when the suggestion is asked for: the passes that unit mode adds (units × 2), 0 when not suggested. */
    extraPasses?: number;
}
export declare function exclusionReason(file: ChangedFile): ExclusionReason | undefined;
/**
 * Pure planner: decides exclusions, units and the wrapper signal from the facts of each changed file. With `suggestUnits`,
 * it also says whether the included files are too many or too many lines for one reader, and adds the extra passes.
 */
export declare function planReview(head: string, files: ChangedFile[], maxUnits?: number, suggestUnits?: boolean): ReviewPlan;
export interface ReadReviewPlanOptions {
    cwd: string;
    /**
     * Revision that the change starts from: the change is the diff from its merge-base with HEAD, working tree included.
     * `HEAD` reviews the uncommitted change, untracked files included.
     */
    base: string;
    maxUnits: number;
    /** Adds the unit suggestion to the plan (see `planReview`). Off by default. */
    suggestUnits?: boolean;
}
/** A base that starts with a dash would be read by git as an option, so it is refused before any git call. */
export declare function validateBase(base: string): void;
/** Reads the change against `base` in the repository at `cwd` and plans its review. */
export declare function readReviewPlan(options: ReadReviewPlanOptions): ReviewPlan;

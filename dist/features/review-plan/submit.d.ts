/**
 * `omc review submit`: publishes the saved review of a pull request and dismisses the account's own superseded
 * CHANGES_REQUESTED reviews. The event is the more cautious of the verdict of the round that recorded the review and the verdict of the findings
 * that round publishes while the rounds are on, and the verdict stored in the review artifact otherwise (REQUEST CHANGES, then
 * COMMENT, then APPROVE); never a flag of the caller. A deferred finding is not published, so it does not make the event
 * REQUEST CHANGES once a round is recorded.
 *
 * The dismissal rules, the ledger marker and the dismissal message follow docs/design/review-auto-dismiss-stale-changes-requested.md
 * of qwen-code (Apache-2.0). The plan must be for the pull request head, and the review is posted on that head: a plan for
 * another head, or a review that names another head, is refused before anything is posted. A review of the account that already holds the same report on the same
 * head is reused, so a repeated submission posts nothing twice. Dismissals run only when the posted event is COMMENT and the
 * plan covers every file of the pull request. Any open thread of the account blocks them. A failed read or dismissal is a
 * warning and a counter; it never undoes the posted review.
 */
export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
export interface GhResult {
    status: number | null;
    stdout: string;
    stderr: string;
}
/** Runs gh with the given arguments; `input` is written to its stdin. Injectable for tests. */
export type GhRunner = (args: string[], input?: string) => GhResult;
export declare const defaultGhRunner: GhRunner;
export interface SubmitOptions {
    /** owner/name of the repository that holds the pull request. */
    repo: string;
    pr: number;
    /** Absolute path of the saved review, `.omc/reviews/<review-id>.json`. */
    artifactFile: string;
    /** Absolute path of the plan written by `omc review plan --out`. */
    planFile: string;
    /** Project directory: the Markdown report must lie under it. Defaults to the working directory. */
    cwd?: string;
    /**
     * Review round of this submission; a stale review is dismissed only when its round is below this one. Omitted: one above
     * the highest round in the account's own reviews of the pull request.
     */
    round?: number;
    dryRun: boolean;
    gh?: GhRunner;
    warn?: (message: string) => void;
}
export interface SubmitResult {
    /** True when this call posted the review. */
    posted: boolean;
    /**
     * True when the account already holds this review on the head, so nothing was posted and `reviewId` is that review's id.
     */
    reused: boolean;
    dryRun: boolean;
    event: ReviewEvent;
    /** `proven` when the plan covers every file of the pull request and leaves no file uncovered. */
    coverage: 'proven' | 'unproven';
    reviewId?: number;
    staleReviewsDismissed: number;
    staleReviewDismissalFailures: number;
    /** Review ids that a full submission would dismiss. Filled only in dry-run. */
    plannedDismissals: number[];
    /** First lines of the review body that a full submission would post. Filled only in dry-run. */
    bodyPreview?: string[];
}
/**
 * Publishes the saved review and, when the event is COMMENT and the plan proves coverage, dismisses the superseded
 * reviews. Refused unless OMC_ENABLE_REVIEW_SUBMIT=1, and nothing is called before that check. Refused as well when the
 * plan is not for the pull request head, or when the review does not name that head, before anything is posted.
 */
export declare function submitReview(options: SubmitOptions): SubmitResult;

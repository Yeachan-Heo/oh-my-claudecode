/**
 * omc review: reads the review files that the report_findings tool saves under .omc/reviews/.
 *   show <file|id>                   verdict, counts, findings with file:line, outcomes
 *   save-artifact <file|id> <report> attaches the path of a Markdown report to the saved review
 *   plan [--base REF] [--max-units N] [--json] [--out FILE] splits the change into review units (read-only, reads git)
 *   submit <pr> --repo o/r --artifact <review-id|file> --plan <file> [--round N] [--dry-run] publishes the saved review
 *                                                    (needs OMC_ENABLE_REVIEW_SUBMIT=1) and dismisses superseded reviews
 *   rounds record|status|classify                    numbers the review rounds of a pull request and classifies a diff (needs OMC_REVIEW_ROUNDS=1)
 * Exit code 0 when done; 1 when the review or the report cannot be used, or the usage is wrong; 2 when submit posted the
 * review but could not dismiss a superseded one.
 */
/** The help text. The rounds commands are listed only while OMC_REVIEW_ROUNDS=1 is set; without it they are not mentioned. */
export declare function reviewHelp(): string;
export declare function reviewCommand(args: string[], cwd?: string): Promise<void>;

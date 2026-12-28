/**
 * `omc pr-precheck <pr> [--repo owner/repo] [--json]`: the authority-surface assessment of a pull request, read through gh.
 * Exit codes: 0 allow_triage, 3 manual_required, 2 the precheck could not run.
 */
export interface PrPrecheckOptions {
    pr: string;
    repo?: string;
    json?: boolean;
}
export declare function prPrecheckCommand(options: PrPrecheckOptions): Promise<number>;

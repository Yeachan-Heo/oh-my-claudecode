/**
 * `omc crash`: lists, shows and reports the crash journal written by scripts/lib/crash-log.cjs (OMC_CRASH_LOG=1).
 * Rows are grouped by their signature. crash-index.json next to the journal records the issue address of each reported
 * signature. The reader and the writers share one directory, crashLogDir(), so a row written by a hook process is read here.
 */
import { type CrashRule } from '../../../scripts/lib/crash-sanitize.mjs';
export interface CrashRow {
    ts: string;
    component: string;
    hook: string;
    kind: string;
    exit_code: number | null;
    version: string;
    node: string;
    platform: string;
    signature: string;
    message: string;
}
export interface CrashGroup {
    signature: string;
    count: number;
    first: string;
    last: string;
    hook: string;
    kind: string;
    message: string;
    reported: boolean;
    issue_url?: string;
}
export type CrashReportResult = {
    status: 'unknown-signature';
    exitCode: 1;
} | {
    status: 'refused';
    reason: string;
    exitCode: 1;
} | {
    status: 'preview';
    text: string;
    sha256: string;
    exitCode: 0;
} | {
    status: 'wrong-confirm';
    exitCode: 1;
} | {
    status: 'existing';
    url: string;
    exitCode: 0;
} | {
    status: 'reported';
    url: string;
    exitCode: 0;
} | {
    status: 'manual';
    text: string;
    exitCode: 2;
} | {
    status: 'failed';
    text: string;
    error: string;
    exitCode: 1;
};
/** Groups every row of the journal by signature, newest group first. */
export declare function listCrashGroups(env?: NodeJS.ProcessEnv): CrashGroup[];
/** Every row of one signature, oldest first. Empty when the signature is unknown. */
export declare function showCrash(signature: string, env?: NodeJS.ProcessEnv): CrashRow[];
export declare function crashListCommand(options: {
    json?: boolean;
}): void;
export declare function crashShowCommand(signature: string, options: {
    json?: boolean;
}): number;
/**
 * Builds the report of one signature after sanitizing it. Without `confirm` it only returns the text and its sha256; the
 * confirmation is the first 12 characters of that sha256, so it is tied to the exact text. Then it checks for an
 * existing issue with the signature and creates one with `gh`. Without gh or a login the text is returned for manual
 * pasting, with exit code 2.
 */
export declare function crashReportCommand(signature: string, options: {
    confirm?: string;
    rules?: readonly CrashRule[];
    env?: NodeJS.ProcessEnv;
}): CrashReportResult;
/** Prints a report result for the terminal and returns its exit code. */
export declare function printCrashReport(result: CrashReportResult): number;

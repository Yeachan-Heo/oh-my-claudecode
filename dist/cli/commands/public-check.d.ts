/**
 * `omc public-check`: private text in the content a repository publishes.
 *
 * Scans the tracked files (default), the added lines of the staged diff (--staged), the added lines of the diff
 * against a revision (--range), every file under a directory (--root) or one file (--file). The rules and the line scan
 * come from scripts/lib/public-boundary.mjs, the same rules the PreToolUse guard applies. A tracked file under
 * .omc/state/ is reported by its path. --accept-rules takes the current rules into the snapshot of every session
 * (the lock, OMC_PUBLIC_BOUNDARY_LOCK=1). Exit codes: 0 clean, 1 findings, 2 error.
 */
export interface PublicCheckOptions {
    cwd?: string;
    tracked?: boolean;
    staged?: boolean;
    range?: string;
    root?: string;
    file?: string;
    json?: boolean;
}
export interface PublicCheckFinding {
    file: string;
    line: number;
    category: string;
    reason: string;
}
/** Runs the check and prints the result. Returns the exit code: 0 clean, 1 findings, 2 error. */
export declare function publicCheckCommand(options: PublicCheckOptions): number;
/**
 * `omc public-check --accept-rules`: takes the current rules into the snapshot of every session of the project, so the
 * sessions go on after a deliberate change of the rules. It runs only from a terminal (stdin and stdout are TTYs), with or without the
 * lock. A TTY test is not an identity check: under the lock the session is kept from it by the Bash hook, which refuses a command that
 * contains accept-rules (lib/public-boundary.mjs), not by this function. The rules must load first. Returns the exit code.
 */
export declare function acceptPublicBoundaryRulesCommand(options?: {
    cwd?: string;
}): Promise<number>;

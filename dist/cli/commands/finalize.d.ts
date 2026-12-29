export interface FinalizeCommand {
    name: string;
    run: string;
    lane?: string;
    timeoutSec?: number;
}
export interface FinalizeReceipt {
    name: string;
    lane: string | null;
    head: string | null;
    exitCode: number | null;
    timedOut: boolean;
    changed: "head" | "tree" | null;
    runSha256: string;
    at: string;
}
export interface FinalizeInitOptions {
    cwd: string;
    yes?: boolean;
    out?: (line: string) => void;
}
/** Proposes finalize commands from package.json. Writes `.claude/omc.jsonc` only with `yes` (the owner's confirmation). */
export declare function finalizeInit({ cwd, yes, out }: FinalizeInitOptions): number;
export interface FinalizeVerdict {
    verdict: "COMPLETE" | "BLOCKED" | "OWNER_CONFIRMATION_REQUIRED" | "NOT_CONFIGURED";
    reasons: string[];
    missing: string[];
}
export interface FinalizeCheckOptions {
    cwd: string;
    lanes?: string[];
    json?: boolean;
    out?: (line: string) => void;
}
/** Prints the verdict for HEAD. Exit code 0 only for COMPLETE. An unreadable project config is BLOCKED, with its parse error. */
export declare function finalizeCheck({ cwd, lanes, json, out }: FinalizeCheckOptions): number;
export interface FinalizeRequireOptions {
    json?: boolean;
    cwd: string;
    session?: string;
    out?: (line: string) => void;
}
/** Arms the finalize gate for one session. The session defaults to CLAUDE_CODE_SESSION_ID. */
export declare function finalizeRequire({ cwd, session, json, out }: FinalizeRequireOptions): number;
export interface FinalizeRecordReviewOptions {
    cwd: string;
    verdict: string;
    evidence: string;
    out?: (line: string) => void;
}
/** Records a review verdict for HEAD, set by hand. Only APPROVE passes the review condition of the gate. */
export declare function finalizeRecordReview({ cwd, verdict, evidence, out }: FinalizeRecordReviewOptions): number;
/** A signed CI evidence record for HEAD, with the bundle it signs and the public key that verifies it. */
export interface CiEvidenceInput {
    signedPath: string;
    bundlePath?: string;
    publicKeyPath?: string;
}
export interface FinalizeRunOptions {
    cwd: string;
    out?: (line: string) => void;
    ciEvidence?: CiEvidenceInput;
}
/**
 * Runs every configured finalize command and writes its receipt. Exit code 0 only when every command passed. The run needs
 * a commit and a clean working tree: a receipt names the commit, so the commands must have seen exactly that commit. A command
 * that moves HEAD or dirties the working tree fails the run at once; the commands after it do not run.
 * With verified CI evidence for HEAD, a command whose name is a job of that CI run gets its receipt from the run and is not
 * run again.
 */
export declare function finalizeRun({ cwd, out, ciEvidence }: FinalizeRunOptions): Promise<number>;

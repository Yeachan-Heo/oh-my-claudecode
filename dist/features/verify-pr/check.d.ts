export declare const VERDICT_WORDS: readonly ["merge-ready", "findings", "blocked", "inconclusive"];
export type RoundVerdict = (typeof VERDICT_WORDS)[number];
/** The nonce scan reads the first line of each log, so its cost is the number of files; a set above this is refused. */
export declare const NONCE_SCAN_MAX_FILES = 10000;
export interface CheckOptions {
    contextPath: string;
    /** SHA-256 hex of the context file as recorded by prepare. */
    contextSha256: string;
}
export interface CheckResult {
    code: 0 | 1;
    lines: string[];
}
export declare function sha256Hex(text: string | Buffer): string;
/** Canonical JSON text: object keys sorted, no whitespace. Used for digests that must not depend on key order. */
export declare function canonical(value: unknown): string;
/** Runs every rule against one round and returns the exit code and the report lines. */
export declare function checkRound(roundDir: string, options: CheckOptions): CheckResult;

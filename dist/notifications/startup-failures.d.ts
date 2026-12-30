/**
 * Startup failures of the reply listener. A platform that refuses its credentials at start is
 * recorded, the others keep running (partial), and the daemon exits 1 only when every configured
 * platform failed. Reasons are redacted and capped, so the state file stays small and secret-free.
 */
export declare const MAX_STARTUP_FAILURES = 64;
/** feishu and x never record a failure: they only keep the daemon up when the other platforms fail. */
export type StartupPlatform = "telegram" | "discord" | "slack" | "feishu" | "x";
export interface StartupFailure {
    platform: StartupPlatform;
    reason: string;
}
/** "ok": nothing failed. "partial": some configured platforms failed. "all-failed": none is left. */
export type StartupVerdict = "ok" | "partial" | "all-failed";
/** Returns the failures with one more entry, redacted and cut to 512 code points; at most 64 entries are kept. */
export declare function recordStartupFailure(failures: readonly StartupFailure[], platform: StartupPlatform, reason: string): StartupFailure[];
/** Failures of platforms that are not configured do not count. */
export declare function startupVerdict(configured: readonly StartupPlatform[], failures: readonly StartupFailure[]): StartupVerdict;

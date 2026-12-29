/**
 * Atomic hard-link lock with positive-death-only stale owner/reclaimer takeover.
 * `probeTimeoutMs` bounds every process-start read this lock makes. An unreadable identity is unknown: an unreadable own
 * identity throws before the lock file is touched, and an unreadable owner identity is never positive proof of death, so the
 * lock is neither taken over nor released.
 */
export declare function withProcessIdentityFileLock<T>(lockPath: string, fn: () => Promise<T> | T, timeoutMs?: number, probeTimeoutMs?: number): Promise<T>;
/** Non-waiting variant for short synchronous projection repairs. */
export declare function withProcessIdentityFileLockSync<T>(lockPath: string, fn: () => T): T;

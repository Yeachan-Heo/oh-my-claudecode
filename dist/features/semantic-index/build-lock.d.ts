/**
 * The build lock of a project's semantic index. One build per index runs at a time: the SessionStart child and
 * `omc index build` both take the lock first. The lock file holds the pid of its owner and the owner touches it every
 * minute while the build runs, so a lock nobody has touched for STALE_MS has no live owner, whatever its pid says.
 */
/** The SessionStart build stops at this deadline (scripts/session-start.mjs). */
export declare const SEMANTIC_INDEX_BUILD_DEADLINE_MS: number;
/** Takes the build lock of the index at `dbPath`, or returns null while a live build holds it. */
export declare function takeBuildLock(dbPath: string): (() => void) | null;
/** Whether a build of the index at `dbPath` holds the lock now. */
export declare function isBuildRunning(dbPath: string): boolean;

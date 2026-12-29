/**
 * Removes stale state files from `stateDir` (the `.omc/state` directory) and returns how many it removed.
 * `modeStateFiles` names the mode state files, which may be removed without a session when inactive.
 */
export declare function sweepStaleSessionState(stateDir: string, modeStateFiles: ReadonlySet<string>, now?: number): number;
/**
 * Removes `checkpoints/checkpoint-*.json` files in `stateDir` that are older than ORPHAN_AGE_MS and name a session
 * that is gone. A symlinked checkpoints directory is skipped, and so is any symlinked entry.
 * Returns how many files it removed.
 */
export declare function sweepStaleCheckpoints(stateDir: string, now?: number): number;

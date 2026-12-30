/**
 * Locations of the coordinator state under the global OMC state root (the same root the hook scripts use,
 * scripts/lib/global-state-root.mjs). The event, answer and permission files are named by scripts/lib/coordinator-events.mjs,
 * the one place that knows their layout.
 */
export declare function coordinatorStateDir(): string;
export declare function registryPath(): string;
export declare function registryLockPath(): string;
export declare function settingsDir(): string;
export declare function backupsDir(): string;

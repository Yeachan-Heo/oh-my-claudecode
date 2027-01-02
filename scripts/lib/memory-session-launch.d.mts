/** Types of memory-session-launch.mjs (the TypeScript sources and tests import it). */

/**
 * The time of the newest regular snapshot of `checkout` (its identity, as checkoutIdentityOf names it) taken in the project `projectId` (as
 * getProjectIdentifier names it) under `memoryOmc`, in epoch milliseconds, or null when there is none. A snapshot without a checkout field is the
 * checkout's own when OMC_MEMORY is off in `env`; under OMC_MEMORY=1 it is `.`. `here` is the digest of this clone's common git directory, or
 * undefined outside git. A snapshot of another project, or of another clone sharing the folder, does not count.
 */
export function newestSnapshotTime(
  memoryOmc: string,
  checkout: string,
  projectId: string,
  here: string | undefined,
  env?: NodeJS.ProcessEnv,
): number | null;

export interface SessionLaunchOptions {
  env?: NodeJS.ProcessEnv;
  spawn?: (command: string, args: string[], options: Record<string, unknown>) => { on(event: string, listener: () => void): unknown; unref(): unknown };
}

/**
 * Starts a snapshot when OMC_MEMORY_BACKUP=1 and the newest is at least one interval old (or none exists). `memoryOmc` null (a refused
 * memory location) starts none.
 */
export function startMemoryBackupInBackground(
  options: SessionLaunchOptions & { projectRoot: string; memoryOmc: string | null; now?: number },
): boolean;

/** Starts the import of the watch roots when OMC_MEMORY_WATCH_IMPORT=1 and OMC_MEMORY_WATCH_ROOTS is set. */
export function startWatchRootsInBackground(options: SessionLaunchOptions & { directory: string }): boolean;

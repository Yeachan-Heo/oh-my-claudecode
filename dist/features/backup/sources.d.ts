import type { BackupFile, BackupLocations, CollectOptions } from './types.js';
/**
 * Reads a file whose bytes are the same before and after the read. A file that changes during the
 * read is read again; after three tries the read fails rather than archive a mixed state.
 */
export declare function readStableFile(path: string): {
    data: Buffer;
    mode: number;
};
/** Lock files, rollback leftovers, atomic-write temporaries, the mutation-lock database, and logs unless requested. */
export declare function isExcluded(name: string, relPath: string, includeLogs: boolean): boolean;
/** Replaces every secret value in a parsed configuration document, at any depth. */
export declare function maskSecrets(value: unknown): unknown;
/**
 * The files of a backup, in a fixed order: the state root (paths relative to it), then the
 * configuration files under `omc-config/`. A location that does not exist is skipped.
 */
export declare function collectBackupFiles(locations: BackupLocations, options: CollectOptions): BackupFile[];

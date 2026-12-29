/**
 * Symlink-robust entry comparison: two URLs are the same entry when they are identical or when their realpaths match.
 * A symlinked entry (e.g. ~/.local/bin/omc -> bridge/cli.cjs) yields a different URL than the module's own, but points at
 * the same real file, so the entry must still run instead of exiting silently. Exported for tests.
 */
export declare function isSameEntryRealpath(entryUrl: string | undefined, moduleUrl: string): boolean;

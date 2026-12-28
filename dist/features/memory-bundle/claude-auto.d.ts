/** A watched file larger than this is skipped. */
export declare const WATCH_MAX_BYTES: number;
export interface ImportCounts {
    seen: number;
    written: number;
    unchanged: number;
    skipped: number;
    /** The files that would be stored by this run (dry run only). */
    wouldWrite: number;
}
/** The projects directory of the Claude configuration. */
export declare function claudeProjectsDir(): string;
/** The `autoMemoryDirectory` setting of the Claude configuration, or null. */
export declare function autoMemoryDirectorySetting(): string | null;
/** The auto memory directory of a project: under its encoded name in the projects directory. */
export declare function autoMemoryDirOf(projectRoot: string): string;
/**
 * Checks a source directory: its real path must lie in the projects directory or be the `autoMemoryDirectory`. A link that leads out
 * is refused.
 */
export declare function checkAutoMemorySource(source: string): string;
export interface ClaudeAutoOptions {
    projectRoot: string;
    source?: string;
    all?: boolean;
    dryRun?: boolean;
}
/**
 * Imports the Claude auto memory files as reference pages tagged `imported` and `claude-auto`. A file whose normalised text was
 * imported before is skipped. A dry run reports what would be stored and writes nothing.
 */
export declare function importClaudeAutoMemory(options: ClaudeAutoOptions): ImportCounts & {
    ignoredIndex: boolean;
    refusedSources: string[];
};
/** The watch roots of OMC_MEMORY_WATCH_ROOTS: absolute directories separated by commas, the format of the memory bridge and of docs/HOOKS.md. */
export declare function watchRootsFromEnv(env: NodeJS.ProcessEnv): string[];
export interface WatchImportOptions {
    projectRoot: string;
    roots: string[];
    dryRun?: boolean;
}
/**
 * Imports the Markdown files of the watch roots, read only. Hidden names, links and files over 64 KiB are skipped. A changed file is
 * stored again as a new version of its page; a removed file leaves its page in place.
 */
export declare function importWatchRoots(options: WatchImportOptions): ImportCounts & {
    skippedRules: number;
};

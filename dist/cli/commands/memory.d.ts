/**
 * `omc memory` subcommands for the memory index. Each command takes the
 * project root and a logger, so tests can call it without a process.
 */
interface LoggerLike {
    log: (message?: unknown) => void;
    error: (message?: unknown) => void;
}
/** `omc memory status`: the switch, the index file, the document counts and the vector state. */
export declare function memoryStatusCommand(root: string, logger?: LoggerLike): Promise<number>;
/** `omc memory index [--force]`: build or refresh the index, print the counts. */
export declare function memoryIndexCommand(root: string, options: {
    force?: boolean;
}, logger?: LoggerLike): Promise<number>;
/** `omc memory reset`: delete the index file and its temporary copies. The wiki pages and the notes stay. */
export declare function memoryResetCommand(root: string, logger?: LoggerLike): Promise<number>;
/**
 * `omc memory search <query> [--kind ...] [--limit n] [--json]`: keyword and, when
 * configured, vector search over the chosen kinds. The results carry the kind of each hit.
 */
export declare function memorySearchCommand(root: string, query: string, options: {
    kinds?: string[];
    limit?: number;
    json?: boolean;
}, logger?: LoggerLike): Promise<number>;
/**
 * `omc memory forget --session <id> [--dry-run]`: delete the wiki pages whose
 * sources are all this session. A page that another session also contributed to stays.
 */
export declare function memoryForgetCommand(root: string, options: {
    session: string;
    dryRun?: boolean;
}, logger?: LoggerLike): Promise<number>;
/**
 * `omc memory history <slug> [--as-of <time>] [--known-as-of <time>]`: the stored versions of a page;
 * with a time, the verdict and coverage of the version that answers it. Needs OMC_WIKI_HISTORY=1.
 */
export declare function memoryHistoryCommand(root: string, slug: string, options: {
    asOf?: string;
    knownAsOf?: string;
}, logger?: LoggerLike): Promise<number>;
/**
 * `omc memory report`: the wiki lint, with the claim checks, written to .omc/wiki/reports/lint.md; prints the path.
 * Needs OMC_WIKI_CLAIMS=1.
 */
export declare function memoryReportCommand(root: string, logger?: LoggerLike): Promise<number>;
/** `omc memory diagnose`: whether the index can run, and why not. Never prints an embedding key. */
export declare function memoryDiagnoseCommand(root: string, logger?: LoggerLike): Promise<number>;
export {};

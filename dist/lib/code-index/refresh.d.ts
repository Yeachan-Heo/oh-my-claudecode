/**
 * Brings the code index up to date with the repository before a query. A file is parsed again when its mtime or size
 * changed since the last refresh; the parsing runs in the tool worker in batches, so a large repository is parsed off the
 * MCP server thread, and a batch that finishes is stored before the next one starts.
 */
import { openCodeIndex as openStore } from './store.js';
/** Time limit of one parse batch in the worker, in milliseconds. */
export declare const PARSE_TIMEOUT_MS = 30000;
export { openStore as openCodeIndex };
/**
 * Updates the index of the repository at root. Returns how many files were parsed again and how many were removed.
 * Throws when root is not a git repository, when it lists more than maxFiles names, when a parse batch fails, or when
 * signal aborts; the rows of earlier batches stay stored. An abort starts no further batch and stops a running one.
 */
export declare function refreshCodeIndex(root: string, maxFiles?: number, signal?: AbortSignal): Promise<{
    parsed: number;
    removed: number;
}>;

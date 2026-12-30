/**
 * Brings the code index up to date with the repository before a query. A file is parsed again when its mtime or size
 * changed since the last refresh. The parsing runs in a child process of the tool worker bundle, in batches of files: the
 * native parser keeps the memory of each file it parsed until its process ends, so a batch ends its process and that memory
 * goes with it.
 *
 * A batch whose child dies without a reply, or runs past its time limit, is split in halves until the file that stops the
 * child is alone. That file gets a second attempt with the full time limit, and only a second failure skips it: it is
 * recorded as skipped and stays out of the index until its content changes. Any other failure (the child cannot start, it
 * replies with an error, the bundle is broken) ends the refresh with that error. Before the first file of an extension is
 * skipped, the child must parse a fixed fragment of that extension; if it cannot, the refresh ends with an error.
 *
 * Refreshes of one repository run one after another in this process, each with its own file listing and its own signal.
 */
import { openCodeIndex as openStore } from './store.js';
/** Time limit of one parse child, in milliseconds. */
export declare const PARSE_TIMEOUT_MS = 30000;
export { openStore as openCodeIndex };
export interface RefreshOptions {
    /** Time limit of one parse child, in milliseconds. Tests lower it; the default is PARSE_TIMEOUT_MS. */
    parseTimeoutMs?: number;
}
export interface RefreshResult {
    parsed: number;
    removed: number;
    skipped: string[];
}
/**
 * Updates the index of the repository at root. Returns how many files were parsed again, how many were removed, and the
 * paths of every file skipped because its parse child dies: the ones skipped now and the ones still skipped, whose content
 * did not change. Throws when root is not a git repository, when it lists more than maxFiles names, when a parse child
 * fails in a way that is not a file's fault, or when signal aborts. Results are stored as each part of a batch succeeds, so
 * an abort keeps them.
 *
 * Refreshes of one repository run one after another. A call waits for the earlier ones, then lists the files and parses
 * with its own signal; an earlier failure or abort does not affect it. A call that aborts while it waits ends at once and
 * starts no refresh. An abort of a running refresh stops its child, and the next one in the queue starts after that.
 */
export declare function refreshCodeIndex(root: string, maxFiles?: number, signal?: AbortSignal, options?: RefreshOptions): Promise<RefreshResult>;

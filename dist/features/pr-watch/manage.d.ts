/** Adding and removing watches by PR URL or number; the CLI and tests call these. */
import { type GhRunner } from './gh.js';
import { type PrWatchRecord } from './store.js';
export interface WatchBinding {
    readonly cwd: string;
    readonly sessionId?: string;
    readonly role?: string;
}
/** Watches a PR for the directory (and session) it is bound to. A bare number is resolved in that directory. */
export declare function addPrWatch(ref: string, binding: WatchBinding, runner?: GhRunner, root?: string): Promise<PrWatchRecord>;
/** Stops watching a PR. Returns false when it was not watched. */
export declare function removePrWatch(ref: string, cwd: string, runner?: GhRunner, root?: string): Promise<boolean>;

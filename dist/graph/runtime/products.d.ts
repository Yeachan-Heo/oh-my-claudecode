/**
 * Product facts for `when` conditions, read from the run's committed journal.
 *
 * A node's product is its last committed `succeeded`, `approved` or `answered`
 * transition, excluding the transitions that a `when` condition wrote as skips.
 * The read is synchronous, so it sees every record the runner has already appended.
 */
import type { RunDirHandle } from "./run-dir.js";
import type { ProductLookup } from "../when.js";
/**
 * Lookup over the journal as it is on disk now. A journal that cannot be read or
 * parsed gives `unavailable` for every fact; a run with no journal yet gives 0.
 */
export declare function journalProductLookup(runDir: RunDirHandle): ProductLookup;

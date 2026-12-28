/**
 * The mem index behind the mem tools: the prior transcripts of one project, indexed into the `mem-v2` FTS store, and, with
 * OMC_OBSERVATIONS=1, the observations and summaries of the project's events database. A row is read back by a 10-character id: the first 10 hex digits of the SHA-1 of `<kind>:<reference>:<position>`. The kind names the project
 * (a hash of its root), so projects that share one index file never see each other's rows: the id, the state key and every
 * read carry it. Observation and summary rows have the kinds `observation` and `summary`: they come from the events database
 * under the project's own OMC state root, and the ids the session start index shows name them. Only transcript rows whose
 * working directory (`cwd`) lies inside the project's roots are indexed. Secrets are masked
 * before a row is stored.
 */
import { type FtsStore } from '../../../scripts/lib/fts-store.mjs';
export interface MemHit {
    id: string;
    kind: string;
    created: number;
    session: string | null;
    /** The first 80 characters of the row, with whitespace compacted. */
    title: string;
}
export interface MemEntry {
    id: string;
    kind: string;
    created: number;
    session: string | null;
    text: string;
}
/**
 * The project root a mem tool works on: the git root of a directory it is bound to, or the directory itself when it lies
 * outside git. Without a directory the tools use the host's project, which the caller resolves.
 */
export declare function memProjectRoot(directory: string): string;
/** The `mem-v2` index under the OMC state root of a project. Null when the FTS engine is unavailable. */
export declare function openMemStore(projectRoot: string): FtsStore | null;
/**
 * Indexes the transcripts of a project and, with OMC_OBSERVATIONS=1, its observations and summaries. A file whose size and
 * modification time (and those of its -wal file) did not change since the last pass is skipped; any other file has its rows
 * replaced, so rows that no longer belong to the project are removed. Returns the number of rows that were added or changed
 * (0 when the index is off).
 */
export declare function indexMemSources(store: FtsStore | null, projectRoot: string): number;
/** The first 80 characters of a row, with whitespace compacted. */
export declare function titleOf(text: string): string;
export interface MemSearchOptions {
    query: string;
    /** `observation` or `summary`; default the project's transcripts. */
    kind?: 'observation' | 'summary';
    /** Keep rows created at or after this time, in milliseconds. */
    since?: number;
    /** 1..20, default 10. */
    limit?: number;
}
/**
 * The rows of the project that match the query, best first, one per row id. An observation or summary row counts only when its
 * session belongs to the project. The filter runs on the pool that search returns: at most SEARCH_CANDIDATES (50) best sources
 * across both tables. Rows of other projects in that pool take no slot of the result, but they can push this project's own rows
 * out of the pool, so the result may hold fewer than `limit` rows.
 */
export declare function searchMem(store: FtsStore | null, projectRoot: string, options: MemSearchOptions): MemHit[];
/**
 * An observation or summary row has no project of its own. It belongs to the project whose transcripts hold its session: the
 * sources of that session include a transcript row of this project.
 */
export declare function ownsSession(store: FtsStore, projectRoot: string, session: string | null): boolean;
/**
 * The row of the project with this id and up to `before` and `after` rows of the same reference around it, in time order.
 * Null for an unknown id and for a row of another project.
 */
export declare function timelineMem(store: FtsStore | null, projectRoot: string, id: string, options?: {
    before?: number;
    after?: number;
}): MemEntry[] | null;
/** The whole row of the project with this id, or null (also for a row of another project). */
export declare function getMem(store: FtsStore | null, projectRoot: string, id: string): MemEntry | null;

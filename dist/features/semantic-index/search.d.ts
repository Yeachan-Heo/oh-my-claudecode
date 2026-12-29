/**
 * Semantic search over the index: embeds the query with the index's model and ranks the stored chunks by cosine
 * similarity. Returns a state instead of throwing when the feature is off or the index is empty. A provider that cannot
 * be reached is an error, so the caller can report it.
 */
import { type EmbedOptions } from './embedder.js';
import { type AutoBuildError } from './store.js';
export declare const SEARCH_SNIPPET_CHARS = 800;
export interface SemanticHit {
    /** Posix path relative to the project root. */
    path: string;
    /** 1-based, inclusive. */
    startLine: number;
    endLine: number;
    /** Cosine similarity, from -1 to 1. */
    score: number;
    snippet: string;
}
export type SemanticSearchResult = {
    state: 'disabled';
} | {
    state: 'empty';
    autoBuildError: AutoBuildError | null;
} | {
    state: 'ok';
    hits: SemanticHit[];
};
export interface SearchOptions {
    /** The project root; the index is read from its OMC state directory unless dbPath is given. */
    root: string;
    dbPath?: string;
    /** Maximum number of hits, 10 by default. */
    limit?: number;
    /** Only files whose path starts with this prefix. */
    path?: string;
    env?: NodeJS.ProcessEnv;
    embed?: EmbedOptions;
}
export declare function searchSemantic(query: string, options: SearchOptions): Promise<SemanticSearchResult>;
/**
 * The prefix a path option selects, as a posix path relative to the project root. Backslashes count as separators, an
 * absolute path inside the root becomes relative to it, and `.` or an empty path selects every file.
 */
export declare function pathPrefix(path: string | undefined, root: string): string | undefined;

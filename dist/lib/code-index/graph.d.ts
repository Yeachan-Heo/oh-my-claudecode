/**
 * Queries over the code index: lexical search with the enclosing definition of a line. Each result says how it was found:
 * `name-match` when a definition name matches a word of the request, `text` when only the text of a window or a signature
 * does.
 */
import type { Database } from 'better-sqlite3';
import { type SemanticSearchResult } from '../../features/semantic-index/search.js';
export type Epistemic = 'name-match' | 'text';
export interface CodeItem {
    path: string;
    line: number;
    endLine: number;
    kind: 'def' | 'text';
    name: string | null;
    parent: string | null;
    signature: string | null;
    score: number;
    epistemic: Epistemic;
    sources: Array<'lexical' | 'semantic'>;
}
/** Semantic hits below this cosine similarity are not results. */
export declare const SEMANTIC_MIN_SCORE = 0.4;
export declare const SEMANTIC_OFF_MESSAGE = "The semantic index is off. Set OMC_SEMANTIC_INDEX=1 and restart the MCP server.";
/**
 * Definitions and text windows whose words match the request, best first. An empty request, or one with only stop
 * words, finds nothing.
 */
export declare function lexicalSearch(db: Database, query: string, options: {
    limit: number;
    defsOnly?: boolean;
    path?: string;
}): CodeItem[];
/** The innermost definition at file:line, or else the text window that contains the line. Null when neither exists. */
export declare function enclosingAt(db: Database, file: string, line: number): CodeItem | null;
export type SearchMode = 'lexical' | 'semantic' | 'hybrid';
export interface CodeSearchInput {
    query: string;
    mode: SearchMode;
    limit: number;
    path?: string;
}
export interface CodeSearchDeps {
    /** The semantic search; the default reads the semantic index. Tests pass a fake here. */
    searchSemantic?: (query: string, options: {
        root: string;
        limit?: number;
        path?: string;
    }) => Promise<SemanticSearchResult>;
}
export interface CodeSearchAnswer {
    op: 'code_search';
    scope: {
        query: string;
        mode: SearchMode;
        path: string | null;
    };
    data: CodeItem[];
    notice?: string;
}
/**
 * Results of a request in one of three modes. lexical: the words of the request. semantic: the chunks the semantic index
 * ranks above 0.4, each reported as the definition that covers it. hybrid: both lists fused by reciprocal rank fusion; a
 * disabled semantic index leaves the lexical results, with a notice. Throws in semantic mode when the index is off.
 */
export declare function searchCode(root: string, db: Database, input: CodeSearchInput, deps?: CodeSearchDeps): Promise<CodeSearchAnswer>;
/** A path as the index stores it: no leading `./`, forward slashes. */
export declare function relativePath(path: string): string;
/** A path given to a tool, absolute or relative to root, as the index stores it. */
export declare function indexPath(root: string, path: string): string;

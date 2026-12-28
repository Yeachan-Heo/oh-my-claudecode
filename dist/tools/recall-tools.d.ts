/**
 * recall_search: one query over the context stores. Each scope is read in parallel (notepad, project memory, wiki, shared
 * memory, the output index and session history), gets 3 s to answer, and keeps the keyword hits that contain at least half of the
 * query words, counted over the whole text; the output index and session history keep what their own search matched.
 * Hits are de-duplicated by their normalized text; project scopes come before session history, and output hits below 0.5 after it. A scope that fails
 * or runs late is named in scope_errors and the other scopes still answer.
 * Registered only when OMC_RECALL_SEARCH=1 is set when the server starts: in the standalone registry (tool-registry.ts), in the
 * in-process server (omc-tools-server.ts) and in the public aggregate `allCustomTools` (index.ts).
 * With OMC_MEMORY_INDEX=1 the notepad, project-memory and wiki scopes are answered by the memory index.
 */
import { z } from 'zod';
export declare const RECALL_SCOPES: readonly ["notepad", "project-memory", "wiki", "shared-memory", "outputs", "sessions"];
export type RecallScope = (typeof RECALL_SCOPES)[number];
/** An async scope that has not answered within this time is left out and named in scope_errors; a synchronous read is not cut off. */
export declare const RECALL_SCOPE_TIMEOUT_MS = 3000;
export interface RecallHit {
    scope: RecallScope;
    /** Where the hit is: a page id, a notepad line, a session id, a memory key or an output sha. */
    ref: string;
    text: string;
    /** The whole text the query words are counted in, when `text` is only an excerpt of it. Defaults to `text`. */
    countText?: string;
    /** Set by a reader whose store decided the match (output index, session history): the hit is kept, with this score. */
    storeScore?: number;
}
export interface RankedRecallHit extends RecallHit {
    /** Share of the query words the hit contains: at least 0.5 for a keyword hit; for a store-matched hit, the literal share. */
    score: number;
}
export interface RecallContext {
    /** The project root, validated. */
    root: string;
    workingDirectory?: string;
    query: string;
    limit: number;
}
export type RecallReader = (ctx: RecallContext) => Promise<RecallHit[]>;
export interface RecallArgs {
    query: string;
    scopes?: RecallScope[];
    limit?: number;
    workingDirectory?: string;
}
export interface RecallOptions {
    /** Replaces the reader of a scope; the others keep the stores. Used by tests. */
    readers?: Partial<Record<RecallScope, RecallReader>>;
}
export interface RecallResult {
    hits: RankedRecallHit[];
    scopeErrors: RecallScope[];
}
type Reply = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
/**
 * Searches the chosen scopes in parallel and merges the answers: a keyword hit needs at least half of the query words, project
 * scopes come first, and a text found twice keeps its first (highest-ranked) hit.
 * Throws when the query has no words.
 */
export declare function recallSearch(args: RecallArgs, options?: RecallOptions): Promise<RecallResult>;
/** The reply text: one block per hit with its scope, ref and score, then scope_errors when a scope failed. */
export declare function formatRecall(query: string, result: RecallResult): string;
/** The tool's reply for already-validated arguments: a hit list, or an error reply when the query has no words. */
export declare function recallSearchReply(args: RecallArgs, options?: RecallOptions): Promise<Reply>;
/** The recall tools, registered only with OMC_RECALL_SEARCH=1. */
export declare const recallTools: {
    name: string;
    description: string;
    schema: {
        query: z.ZodString;
        scopes: z.ZodOptional<z.ZodArray<z.ZodEnum<["notepad", "project-memory", "wiki", "shared-memory", "outputs", "sessions"]>, "many">>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<Reply>;
}[];
export {};

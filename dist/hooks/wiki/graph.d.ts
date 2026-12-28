/**
 * Wiki Graph
 *
 * Queries over the typed relations of live wiki pages (graph mode). Queries read the pages only; export also
 * writes the whole graph to a file in the wiki directory.
 * The graph is built from the pages on every query; there is no separate store.
 * A relation whose evidence quote is gone from its page is hidden unless includeStale is set.
 */
export type WikiGraphOp = 'neighbors' | 'backlinks' | 'traverse' | 'path' | 'timeline' | 'communities' | 'export';
export type WikiGraphFormat = 'json' | 'graphml' | 'jsonld';
export interface WikiGraphQuery {
    op: WikiGraphOp;
    /** Page for neighbors and backlinks (title or filename) */
    node?: string;
    /** Start page for traverse and path */
    from?: string;
    /** End page for path */
    to?: string;
    /** Hops for traverse: 1 or 2 */
    hops?: number;
    /** Timeline: only relations with since on or after this date */
    since?: string;
    /** Export format */
    format?: WikiGraphFormat;
    /** Keep relations whose evidence is no longer in the page */
    includeStale?: boolean;
}
export interface GraphEdge {
    from: string;
    to: string;
    rel: string;
    source: string;
    evidence: string;
    since?: string;
}
/** Live relations of a wiki root: the edges a graph query sees by default. */
export declare function liveRelations(root: string): GraphEdge[];
/** Run one graph query on a wiki root. Throws with the reason when the query cannot run. */
export declare function runWikiGraph(root: string, query: WikiGraphQuery): string;
export declare function edgeLine(edge: GraphEdge): string;

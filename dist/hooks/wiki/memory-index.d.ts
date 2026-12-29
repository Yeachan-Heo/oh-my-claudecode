/**
 * Memory index: a derived SQLite FTS5 database per project over wiki
 * pages, project memory notes and directives, and the notepad. With
 * OMC_EMBED_URL set, it also keeps one vector per text. An off-record session (docs/JEV.md) uses keyword search only:
 * it sends no text to the embedding provider.
 *
 * The index is read only when OMC_MEMORY_INDEX=1. It is rebuilt when the source
 * files change (name, size and mtime of each file), into a temporary file that
 * then replaces the old one. Vectors are filled on every open, so a missing vector
 * is retried, not only at a rebuild. Nothing runs in the background, and reads
 * never write to log.md.
 */
import { type FtsDatabase } from '../../lib/fts-store.js';
/** Bump when the table layout changes; a stored index with another version is rebuilt. */
export declare const MEMORY_INDEX_SCHEMA_VERSION = 7;
export type MemoryKind = 'wiki' | 'note' | 'directive' | 'notepad';
export type MemoryMatchMode = 'any' | 'all' | 'phrase';
export type MemoryOrigin = 'stated' | 'unknown' | 'inferred' | 'imported' | 'tool';
/** `project` is this repository's memory; `global` is the read-only library shared by all projects. */
export type MemoryScope = 'project' | 'global';
export interface MemoryDoc {
    /** Row key, unique within the index. */
    key: string;
    /** Public id: `wiki:<slug>`, `global:<slug>`, `note:<timestamp>`, `directive:<timestamp>` or `notepad:main`; a repeated timestamp adds `:<index>`. */
    id: string;
    kind: MemoryKind;
    scope: MemoryScope;
    title: string;
    aliases: string[];
    tags: string[];
    content: string;
    category: string | null;
    confidence: string | null;
    origin: MemoryOrigin;
    sha256: string;
    path: string;
    /** First line of the content in the file, or of the entry for a note or directive. */
    lineStart: number;
    /** Last line of a note or directive entry in the project memory file; null when the content lines map onto the file from lineStart. */
    lineEnd: number | null;
    updatedAt: number;
    /** Epoch milliseconds after which a directive no longer applies; null when it never expires. */
    expiresAt: number | null;
}
/** A window of the content around the first hit, at most 500 characters. */
export interface MemoryPreview {
    text: string;
    truncated: boolean;
    fullLength: number;
}
/** Where a hit is: the file, its lines, the snippet from the hit and the file's sha256. */
export interface MemoryCitation {
    path: string;
    line_start: number;
    line_end: number;
    /** Character offset of the snippet in the page content. */
    offset: number;
    snippet: string;
    sha256: string;
}
export interface MemoryWikiMatch {
    doc: MemoryDoc;
    score: number;
    preview: MemoryPreview;
    citation: MemoryCitation;
}
export interface MemoryWikiOptions {
    mode?: MemoryMatchMode;
    tags?: string[];
    category?: string;
    /** Kinds to search; wiki pages only when omitted. */
    kinds?: MemoryKind[];
    /** Scopes to search; read from OMC_MEMORY_SCOPE when omitted. */
    scopes?: MemoryScope[];
    /** Cancels index builds, vector filling and query embedding when the caller gives up. */
    signal?: AbortSignal;
    limit: number;
    /**
     * Masks the page text before the preview window and the citation are cut out of it, so a secret that the cut would
     * split is masked whole. Without it the stored text is used as it is.
     */
    mask?: (text: string) => string;
}
export interface MemoryWikiSearch {
    matches: MemoryWikiMatch[];
    /** Documents that pass the search filter (kinds, scopes, category, tags, expiry) before the keyword match. */
    searched: number;
    /** True when the endpoint or the model no longer matches the stored vectors; run `omc memory index --force`. */
    vectorPaused: boolean;
}
/** Vector state of the index, for `omc memory status`. */
export interface MemoryVectorState {
    /**
     * `off` when OMC_EMBED_URL is unset; `unavailable` when the index file cannot be opened (no better-sqlite3 or
     * FTS5); otherwise `ok`, `paused` (model or dimension differs) or `empty` (no index yet).
     */
    state: 'off' | 'ok' | 'paused' | 'empty' | 'unavailable';
    model: string | null;
    configuredModel: string | null;
}
export declare function memoryVectorState(root: string): MemoryVectorState;
/**
 * Whether better-sqlite3 loads and the FTS5 extension is compiled in, with the
 * reason when not. Opens a probe file under the index directory and removes it;
 * the directory is removed too when the probe created it and nothing else is in it.
 */
export declare function memoryIndexProbe(root: string): {
    ok: true;
} | {
    ok: false;
    reason: string;
};
/** True when the switch OMC_MEMORY_INDEX=1 is set. */
export declare function memoryIndexEnabled(): boolean;
/**
 * Scopes searched, from OMC_MEMORY_SCOPE: `project` (default), `global`, or
 * `project-tagged` (the project plus the global library). An unknown value warns
 * once and falls back to `project`.
 */
export declare function memoryScopes(): MemoryScope[];
/** The read-only global library: `$OMC_HOME/global-memory/wiki`, or `~/.omc/global-memory/wiki` without OMC_HOME. */
export declare function globalWikiDir(): string;
/** Path of the derived database for a project root. */
export declare function memoryIndexPath(root: string): string;
/**
 * Fold text for indexing and matching: lowercase, diacritics removed, `ł` mapped to `l`.
 * Combining marks are dropped.
 */
export declare function foldText(text: string): string;
/** Search tokens of raw text, in order. The index and the queries both use these tokens. */
export declare function tokensOf(text: string): string[];
/**
 * Public id of a note or directive entry: `<kind>:<timestamp>`; a later entry with the same timestamp gets `:<index>`.
 */
export declare function publicMemoryItemId(seenIds: Set<string>, kind: 'note' | 'directive', timestamp: number, index: number): string;
/** Every document the index holds for a project root. */
export declare function collectMemoryDocs(root: string): Promise<MemoryDoc[]>;
/** Weight of an origin: the default, or the OMC_MEMORY_WEIGHT_<ORIGIN> value when it is a finite number >= 0. */
export declare function originWeight(origin: MemoryOrigin): number;
/** Freshness in (0, 1]: 1 when updated now, 0.5 after one half-life. */
export declare function freshness(updatedAt: number, now: number): number;
/** Similarity of two token sets by the Jaccard index. */
export declare function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number;
/** Cosine similarity of two vectors; 0 when either is the zero vector. */
export declare function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number;
/**
 * Open the index for a root, rebuilding it first when the sources changed or
 * `force` is set, and fill any vectors still missing. Throws FtsUnavailableError
 * when better-sqlite3 or FTS5 is missing.
 */
export declare function openMemoryIndex(root: string, options?: {
    force?: boolean;
    signal?: AbortSignal;
}): Promise<FtsDatabase>;
/** FTS MATCH expression for folded query tokens. Tokens are letters and digits, so quoting is safe. */
export declare function matchExpression(tokens: string[], mode: MemoryMatchMode): string | null;
interface RankCandidate {
    doc: MemoryDoc;
    relevance: number;
    tokens: Set<string>;
    vector?: Float32Array;
}
/**
 * Order candidates by relevance x freshness x origin weight. With MMR on, the
 * next pick maximises lambda x score - (1 - lambda) x the largest similarity
 * to the picks so far, so a near-copy of a picked page yields to a different one.
 */
export declare function rankMatches(candidates: RankCandidate[], options: {
    limit: number;
    now: number;
    mmr: boolean;
    tokens: readonly string[];
    mask?: (text: string) => string;
    /** Multiplier of a document's score (memory utility, OMC_MEMORY_UTILITY=1); 1 when omitted. */
    factorOf?: (doc: MemoryDoc) => number;
}): MemoryWikiMatch[];
/** The live document with this public id (`wiki:<slug>`, `note:<timestamp>`, `directive:<timestamp>`, `notepad:main`; a second note or directive with the same timestamp ends in `:<index>`), or null. An expired directive is not live. */
export declare function findMemoryDoc(root: string, id: string): Promise<MemoryDoc | null>;
/**
 * Search wiki pages through the index. Returns null when the index cannot be
 * used (no SQLite engine with FTS5); the caller then keeps the
 * keyword search, and the one-line warning is printed once per process.
 * With OMC_EMBED_URL set, BM25 and cosine rankings are fused by reciprocal rank.
 */
export declare function searchMemoryWiki(root: string, queryText: string, options: MemoryWikiOptions): Promise<MemoryWikiSearch | null>;
export {};

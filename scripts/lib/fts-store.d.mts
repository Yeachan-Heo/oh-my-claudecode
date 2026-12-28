/** Types of fts-store.mjs (the TypeScript sources import it). */

/** An open index. Opaque: use it only through the functions below. */
export interface FtsStore {
  readonly name: string;
  readonly file: string;
}

/** A kind prefix that a search may keep. */
export type FtsSourceKind = 'tool:' | 'run:' | 'doc:';

export interface OpenStoreOptions {
  /** The OMC state root (resolveOmcStateRoot); the index lives under `<stateRoot>/state/fts`. */
  stateRoot: string;
  /** Days a source is kept, a positive integer; null keeps every source. */
  retentionDays?: number | null;
}

export interface AddEntry {
  /** Unique key of the source. A second add with the same key keeps the stored text and chunks and refreshes the source's created time. */
  sourceKey: string;
  /** `tool:<name>`, `run:<name>` or `doc:<name>`. */
  kind: string;
  session?: string | null;
  agent?: string | null;
  tool?: string | null;
  text: string;
}

export interface AddResult {
  /** The 12-character sha256 prefix of the text. */
  sha: string;
  /** False when the sourceKey was already stored. */
  added: boolean;
}

export interface SearchOptions {
  /** 1..50, default 8. */
  limit?: number;
  /** Keep only sources of this kind prefix. */
  source?: FtsSourceKind | null;
  /** Keep only sources of this exact kind (the kind of an upsert). */
  kind?: string | null;
  /** Keep only sources created at or after this time, in milliseconds. */
  since?: number | null;
  /** `rank` (fused rank, default) or `recent` (newest source first). */
  sort?: 'rank' | 'recent';
  /** Keep only sources with one of these sha prefixes (null keeps all; an empty list keeps none). */
  shas?: string[] | null;
  /** One hit per source, the source's best chunk; the limit counts sources. Default false. */
  perSource?: boolean;
}

export interface SearchHit {
  sha: string;
  kind: string;
  /** The row key of an upsert row; null for a source of add. */
  key: string | null;
  session: string | null;
  agent: string | null;
  tool: string | null;
  /** Milliseconds since the epoch. */
  created: number;
  /** Chunk index inside its source. */
  ord: number;
  text: string;
}

export interface FetchOptions {
  /** A character offset (UTF-16 code units), or a 0-based line index when `pattern` is set. Default 0. */
  offset?: number;
  /** Characters returned at most. Default 3000. */
  limit?: number;
  /** A JavaScript regular expression; the matching lines are returned instead of a slice. */
  pattern?: string | null;
  /** Lines kept before and after each match. Default 0. */
  context_lines?: number;
}

export interface RowInput {
  /** 1 to 64 letters, digits, `_` or `-`; unique within the index. */
  key: string;
  /** Orders the rows of one reference; a non-negative integer. */
  pos: number;
  text: string;
  /** Row time in milliseconds. */
  created: number;
  session?: string | null;
  agent?: string | null;
  tool?: string | null;
}

export interface UpsertResult {
  /** New rows and rows whose text changed. */
  added: number;
  /** Rows of the reference that are no longer given. */
  removed: number;
}

export interface Row {
  key: string;
  kind: string;
  ref: string;
  pos: number;
  sha: string;
  session: string | null;
  agent: string | null;
  tool: string | null;
  created: number;
  text: string;
}

export interface FetchResult {
  sha: string;
  kind: string;
  text: string;
  /** The offset that was read from. */
  offset: number;
  /** Where to continue; null when the source is read to its end. */
  next_offset: number | null;
  /** Lines in the whole source. */
  total_lines: number;
}

/**
 * The text that says why the index is off, or null. Null when openStore works. It is off only when no SQLite engine (better-sqlite3,
 * or node:sqlite where built in) has FTS5; the text names the better-sqlite3 fix.
 */
export function ftsStoreUnavailableReason(): string | null;

/**
 * Opens (and creates) the index `name`. Returns null when the index is unavailable. Throws a TypeError for a bad name or
 * retention, and an Error for a schema newer than this code. A damaged file is renamed to `*.corrupt-<ts>` and replaced.
 */
export function openStore(name: string, options: OpenStoreOptions): FtsStore | null;

/** Closes the connection. The store must not be used afterwards. */
export function closeStore(store: FtsStore | null): void;

/**
 * Stores and indexes one source. Returns null when the store is null or a damaged index was just replaced. Throws a TypeError
 * for a bad `kind`, `sourceKey` or `text`.
 */
export function add(store: FtsStore | null, entry: AddEntry): AddResult | null;

/**
 * Stores one source under its key in place of the one already stored under it: a changed text is indexed again, the same text
 * keeps its chunks and takes a new `created` time. `added` is false for the same text. Returns null when the store is null or a
 * damaged index was just replaced. Throws a TypeError for a bad `kind`, `sourceKey` or `text`.
 */
export function replaceSource(store: FtsStore | null, entry: AddEntry): AddResult | null;

/** Chunks matching the query, best first; [] for an empty query, a null store or a damaged index. */
export function search(store: FtsStore | null, query: string, options?: SearchOptions): SearchHit[];

/** The newest sources of one session that the main agent stored (a subagent's are left out; null matches sources stored without one), newest first; [] for a null store. */
export function listSources(
  store: FtsStore | null,
  options?: { session?: string | null; limit?: number },
): { sha: string; kind: string; tool: string | null; created: number; bytes: number }[];

/** Whether the store holds a source of this kind for this session; false for a null store. */
export function hasSource(
  store: FtsStore | null,
  options: { session?: string | null; kind: string },
): boolean;

/**
 * Reads a stored source by its sha prefix. Returns null for an unknown sha, a null store or a damaged index. Throws a TypeError
 * for a malformed sha or option, and a SyntaxError for an invalid `pattern`.
 */
export function fetch(store: FtsStore | null, sha: string, options?: FetchOptions): FetchResult | null;

/**
 * Replaces the rows of one reference under `kind`: new and changed rows are indexed, rows no longer given are removed. Returns
 * null when the store is null or a damaged index was just replaced. Throws a TypeError for a bad kind, ref or row.
 */
export function upsert(store: FtsStore | null, kind: string, ref: string, rows: RowInput[]): UpsertResult | null;

/** The row with this key, or null for an unknown key, a null store or a damaged index. Throws a TypeError for a bad key. */
export function getRow(store: FtsStore | null, key: string): Row | null;

/**
 * The row with this key with up to `before` rows before and `after` rows after it (same kind and reference, position order),
 * or null for an unknown key, a null store or a damaged index.
 */
export function neighbors(store: FtsStore | null, key: string, options?: { before?: number; after?: number }): Row[] | null;

/** The string stored under `key` by setMeta, or null. */
export function getMeta(store: FtsStore | null, key: string): string | null;

/** Stores a string under `key`, overwriting it. A null store does nothing. */
export function setMeta(store: FtsStore | null, key: string, value: string): void;

/**
 * Deletes the sources older than each index's retention under `<stateRoot>/state/fts`. Returns the number removed; 0 when the
 * index is off or has no files.
 */
export function pruneFtsStores(stateRoot: string, now?: number): number;

/**
 * Total bytes of the documents of one kind (`doc:<label>`), the `[path]` line not counted; 0 when there are none. Null for a null
 * store or a damaged index. Throws a TypeError for a kind that does not start with tool:, run: or doc:.
 */
export function kindBytes(store: FtsStore | null, kind: string): number | null;

/** The texts of the documents of one kind, oldest first, each without its `[path]` line; [] for none, null for a null store or a damaged index. */
export function kindTexts(store: FtsStore | null, kind: string): string[] | null;

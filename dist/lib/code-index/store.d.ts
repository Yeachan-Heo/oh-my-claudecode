/**
 * The SQLite store of the code index, at <omcRoot>/state/code-index/index.sqlite. Definitions and text windows are rows of
 * `chunks`, searched through the FTS5 table `chunks_fts`; references and Markdown backtick names have their own tables.
 * The SQLite engine (better-sqlite3, or node:sqlite as the fallback) is loaded when the store opens, so a missing native
 * binding fails the code tools only.
 */
import type { Database } from 'better-sqlite3';
import type { ParsedFile } from './parse.js';
/**
 * The index file of a project: <omcRoot>/state/code-index/index.sqlite. Same rule as semanticIndexDbPath: a root whose state
 * directory is its own <root>/.omc keeps index.sqlite directly; any other root sharing a state directory (a workspace
 * marker, a submodule, a centralized state dir) keeps its file in a subdirectory named by a hash of its real path, so a
 * refresh of one root never removes the rows of another.
 */
export declare function codeIndexDbPath(root: string): string;
/** Opens the index of a project, creating the file and the schema. The caller closes it. */
export declare function openCodeIndex(root: string): Database;
export interface FileState {
    mtimeMs: number;
    size: number;
    sha256: string;
}
export declare function fileStates(db: Database): Map<string, FileState>;
/** The files whose parse child died, with the state they had when they were skipped. */
export declare function skippedFileStates(db: Database): Map<string, FileState>;
/**
 * Stores parsed files. A file whose sha256 did not change only gets its stat; a changed file replaces its rows.
 * Each batch is one transaction, so a failed batch leaves the previous rows in place.
 */
export declare function applyParsed(db: Database, files: ParsedFile[]): void;
/** A file whose parse child died, with the content it had: the content decides when it is parsed again. */
export interface SkippedFile {
    path: string;
    sha256: string;
    mtimeMs: number;
    size: number;
}
/** Drops the rows of files that are gone from the repository or from the index scope, skipped ones included. */
export declare function removeFiles(db: Database, paths: string[]): void;
/**
 * Records files whose parse child died. Their rows are dropped, so a changed file does not keep answering with its old
 * definitions, and each is stored as skipped with the content it had.
 */
export declare function markSkipped(db: Database, files: SkippedFile[]): void;
/** Stores the stat of skipped files whose content did not change, so they are not stat-ed as changed again. */
export declare function touchSkipped(db: Database, files: SkippedFile[]): void;
/** A definition or a text window. name, signature and parent are null for a window. */
export interface ChunkRow {
    id: number;
    path: string;
    kind: 'def' | 'text';
    startLine: number;
    endLine: number;
    name: string | null;
    signature: string | null;
    parent: string | null;
    body: string;
}
/** FTS5 match over the bodies of the chunks, best matches first. `match` is an FTS5 expression. */
/** The best chunks that match; with a pathPrefix, only chunks whose path starts with it, before the limit applies. */
export declare function searchChunks(db: Database, match: string, limit: number, pathPrefix?: string | null): ChunkRow[];
export declare function defsNamed(db: Database, name: string): ChunkRow[];
export declare function defsInFile(db: Database, path: string): ChunkRow[];
/** The innermost definition whose lines contain `line`, or null. */
export declare function enclosingDef(db: Database, path: string, line: number): ChunkRow | null;
/** The text window that contains `line`, or null. */
export declare function windowAt(db: Database, path: string, line: number): ChunkRow | null;
export interface RefRow {
    path: string;
    line: number;
    name: string;
}
export declare function refsNamed(db: Database, name: string): RefRow[];
export declare function refsInRange(db: Database, path: string, fromLine: number, toLine: number): RefRow[];
export declare function docRefsNamed(db: Database, name: string): RefRow[];
/** The words of a request that a lookup uses: lower case, at least three letters, no stop words. */
export declare function searchTerms(query: string): string[];
/**
 * Name split at camel case and underscores, lower case: retryUpload -> "retry upload", HTTPServer -> "http server",
 * parseJSONResponse -> "parse json response".
 */
export declare function nameWords(name: string): string;

/**
 * The SQLite store of the semantic index, at <omcRoot>/state/semantic-index/index.db. A vector is a Float32 BLOB normalised
 * at write time, so a score is a dot product. The SQLite engine (better-sqlite3, or node:sqlite as the fallback) is loaded when a
 * store opens, not at import, so a missing native binding fails only the semantic index and not the server that imports this module.
 */
import type { Database } from 'better-sqlite3';
export interface StoredMeta {
    model: string;
    dim: number | null;
    lastRunAt: string;
}
export interface StoredChunk {
    startLine: number;
    endLine: number;
    text: string;
    vector: number[];
}
export interface VectorRow {
    id: number;
    path: string;
    startLine: number;
    endLine: number;
    vector: Float32Array;
}
/**
 * The index file of a project: <omcRoot>/state/semantic-index/index.db. A root whose state directory is its own
 * <root>/.omc keeps index.db directly. Any other root (several repositories under one workspace marker, a submodule
 * that resolves to its superproject, a centralized state directory) keeps its file in a subdirectory named by a hash of
 * the root's real path, so a build of one root never prunes the rows of another and every spelling of one path gets
 * the same file. A centralized state directory is already per project, so the hash only adds one level there.
 */
export declare function semanticIndexDbPath(root: string): string;
/** Why the last automatic (SessionStart) build failed. `at` is an ISO time. */
export interface AutoBuildError {
    at: string;
    message: string;
}
/** Records a failed automatic build next to the index. The next build that succeeds clears the record. */
export declare function writeAutoBuildError(dbPath: string, error: unknown, apiKey?: string | undefined): void;
export declare function clearAutoBuildError(dbPath: string): void;
/** The record of the last failed automatic build, or null. A record that cannot be read counts as none. */
export declare function readAutoBuildError(dbPath: string): AutoBuildError | null;
/** Opens the store, creating the file and the schema when they do not exist. The caller closes it. */
export declare function openStore(dbPath: string): Database;
/** Opens an existing store for reading. Returns null when there is no index file, so reading never creates one. */
export declare function openExistingStore(dbPath: string): Database | null;
/** The vector scaled to unit length, as Float32 (a zero vector stays zero). */
export declare function normalizeVector(vector: number[]): Float32Array;
export declare function decodeVector(bytes: Buffer): Float32Array;
export declare function readMeta(db: Database): StoredMeta | null;
export declare function writeMeta(db: Database, meta: StoredMeta): void;
export declare function indexedFileHashes(db: Database): Map<string, string>;
/** Replaces the chunks of one file and records its hash, in one transaction. */
export declare function replaceFile(db: Database, file: {
    path: string;
    sha256: string;
    mtimeMs: number;
    chunks: StoredChunk[];
}): void;
/** Removes the files and their chunks, in one transaction. */
export declare function deleteFiles(db: Database, paths: string[]): void;
export declare function countRows(db: Database): {
    files: number;
    chunks: number;
};
/** Every chunk's location and vector, without its text: the search scores these and then reads the text of the hits. */
export declare function loadVectorRows(db: Database): VectorRow[];
/**
 * The text of the chunk a search read, or null when a build replaced it since. SQLite can give a deleted chunk's id to a
 * new one, so the id alone is not enough: the row must still have the file, the line range and the vector that were read.
 */
export declare function chunkText(db: Database, chunk: VectorRow): string | null;
/** The paths of the indexed files, sorted. Empty when there is no index. */
export declare function indexedPaths(dbPath: string): string[];
/** The stored chunks without their vectors, in file order. Empty when there is no index. */
export declare function readIndexedChunks(dbPath: string): Array<{
    path: string;
    startLine: number;
    endLine: number;
    text: string;
}>;

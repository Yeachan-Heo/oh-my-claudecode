/**
 * Builds, reports on and clears the semantic index of one project. A build embeds only the files whose SHA-256 changed,
 * writes each file in its own transaction (so an interrupted build keeps the files it finished), and removes the rows of
 * the files that are gone. The model and the vector size are fixed by the first build: a change needs `omc index clear`.
 */
import type { SemanticConfig } from './config.js';
import { type EmbedOptions } from './embedder.js';
export interface BuildOptions {
    root: string;
    dbPath: string;
    config: SemanticConfig;
    embed?: EmbedOptions;
}
export interface BuildResult {
    /** Files in the index after the build. */
    files: number;
    /** Chunks in the index after the build. */
    chunks: number;
    /** Chunks embedded by this build. */
    embedded: number;
    /** Files removed from the index by this build. */
    removed: number;
}
export interface IndexStatus {
    indexed: boolean;
    files: number;
    chunks: number;
    model: string | null;
    dim: number | null;
    lastRunAt: string | null;
}
export declare function buildIndex(options: BuildOptions): Promise<BuildResult>;
/** The version of the masking applied to a file before it is chunked; it is part of the stored hash. */
export declare const MASK_VERSION = 2;
/**
 * The hash that decides whether a file is indexed again. The masking version is part of it, so a file indexed before a change of the
 * masking rules (its text in the index may hold a secret that the current rules mask) is indexed again on the next build.
 */
export declare function contentHash(text: string): string;
export declare function indexStatus(dbPath: string): IndexStatus;
/** Deletes the index file, its WAL files and the record of a failed automatic build. */
export declare function clearIndex(dbPath: string): void;

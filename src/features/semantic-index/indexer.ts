/**
 * Builds, reports on and clears the semantic index of one project. A build embeds only the files whose SHA-256 changed,
 * writes each file in its own transaction (so an interrupted build keeps the files it finished), and removes the rows of
 * the files that are gone. The model and the vector size are fixed by the first build: a change needs `omc index clear`.
 */

import { createHash } from 'crypto';
import { existsSync, rmSync } from 'fs';
import { logSwallowedError } from '../../lib/swallowed-error.js';
import type { SemanticConfig } from './config.js';
import { chunkSource, type Chunk } from './chunker.js';
import { embedTexts, maskText, type EmbedOptions } from './embedder.js';
import { listIndexableFiles, readIndexableText } from './walker.js';
import {
  clearAutoBuildError,
  countRows,
  deleteFiles,
  indexedFileHashes,
  openStore,
  readMeta,
  replaceFile,
  writeMeta,
} from './store.js';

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

const CLEAR_ADVICE = 'run omc index clear first';

export async function buildIndex(options: BuildOptions): Promise<BuildResult> {
  const { root, dbPath, config, embed } = options;
  const db = openStore(dbPath);
  try {
    const meta = readMeta(db);
    if (meta !== null && meta.model !== config.model) {
      throw new Error(`the index was built with model ${meta.model}, not ${config.model}: ${CLEAR_ADVICE}`);
    }
    const stored = indexedFileHashes(db);
    const present = new Set<string>();
    let dim = meta?.dim ?? null;
    let embedded = 0;
    // Files that are gone or now excluded leave the index before any file is embedded, so a failing embedding cannot keep them.
    const files = listIndexableFiles(root);
    const listed = new Set(files.map((file) => file.path));
    const vanished = [...stored.keys()].filter((path) => !listed.has(path));
    deleteFiles(db, vanished);

    for (const file of files) {
      const text = readIndexableText(file.absolute);
      if (text === null) continue;
      const sha256 = contentHash(text);
      if (stored.get(file.path) === sha256) {
        present.add(file.path);
        continue;
      }
      // Secrets are masked on the whole file before it is cut, so a secret cannot be split across two chunks.
      let chunks: Chunk[];
      try {
        chunks = await chunkSource(file.path, maskText(text));
      } catch (error) {
        // Only the provider and the model stop the build; a file the chunker cannot read is left out.
        logSwallowedError(`semantic index: skipped ${file.path}`, error);
        continue;
      }
      const vectors = chunks.length === 0 ? [] : await embedTexts(config, chunks.map((chunk) => chunk.text), embed);
      if (vectors.length > 0) {
        if (dim === null) {
          dim = vectors[0].length;
        } else if (vectors[0].length !== dim) {
          throw new Error(
            `the index holds vectors of ${dim} values, the model returned ${vectors[0].length}: ${CLEAR_ADVICE}`,
          );
        }
      }
      replaceFile(db, {
        path: file.path,
        sha256,
        mtimeMs: file.mtimeMs,
        chunks: chunks.map((chunk, i) => ({ ...chunk, vector: vectors[i] })),
      });
      // Recorded per file, so a build that stops midway still knows the model its vectors came from.
      if (dim !== null) writeMeta(db, { model: config.model, dim, lastRunAt: new Date().toISOString() });
      present.add(file.path);
      embedded += chunks.length;
    }

    // Listed files that are binary, or that the chunker cannot read, leave the index here.
    const unreadable = [...stored.keys()].filter((path) => listed.has(path) && !present.has(path));
    deleteFiles(db, unreadable);
    const removed = vanished.length + unreadable.length;
    if (dim !== null || meta !== null) {
      writeMeta(db, { model: config.model, dim, lastRunAt: new Date().toISOString() });
    }
    const counts = countRows(db);
    return { files: counts.files, chunks: counts.chunks, embedded, removed };
  } finally {
    db.close();
  }
}

/** The version of the masking applied to a file before it is chunked; it is part of the stored hash. */
export const MASK_VERSION = 2;

/**
 * The hash that decides whether a file is indexed again. The masking version is part of it, so a file indexed before a change of the
 * masking rules (its text in the index may hold a secret that the current rules mask) is indexed again on the next build.
 */
export function contentHash(text: string): string {
  return createHash('sha256').update(`mask-v${MASK_VERSION}\n`).update(text).digest('hex');
}

export function indexStatus(dbPath: string): IndexStatus {
  const empty: IndexStatus = { indexed: false, files: 0, chunks: 0, model: null, dim: null, lastRunAt: null };
  if (!existsSync(dbPath)) return empty;
  const db = openStore(dbPath);
  try {
    const counts = countRows(db);
    const meta = readMeta(db);
    return {
      indexed: counts.files > 0,
      files: counts.files,
      chunks: counts.chunks,
      model: meta?.model ?? null,
      dim: meta?.dim ?? null,
      lastRunAt: meta?.lastRunAt ?? null,
    };
  } finally {
    db.close();
  }
}

/** Deletes the index file, its WAL files and the record of a failed automatic build. */
export function clearIndex(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
  clearAutoBuildError(dbPath);
}

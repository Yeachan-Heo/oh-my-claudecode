/**
 * Brings the code index up to date with the repository before a query. A file is parsed again when its mtime or size
 * changed since the last refresh. The parsing runs in a child process of the tool worker bundle, in batches of files: the
 * native parser keeps the memory of each file it parsed until its process ends, so a batch ends its process and that memory
 * goes with it. A batch whose child dies is split in halves until the file that stops the child is alone; that file is
 * recorded as skipped and stays out of the index until its content changes (its mtime or size changed and its SHA-256
 * differs from the one recorded).
 */

import type { Database } from 'better-sqlite3';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { listCodeFiles, type ListedFile } from './files.js';
import { parseFileBatch, type ParsedFile } from './parse.js';
import {
  applyParsed,
  fileStates,
  markSkipped,
  openCodeIndex as openStore,
  removeFiles,
  skippedFileStates,
  touchSkipped,
  type SkippedFile,
} from './store.js';
import { runInChildProcess, toolWorkerScriptPath } from '../../tools/run-in-worker.js';

/** Files per parse batch, that is per child process. */
const PARSE_BATCH_FILES = 50;
/** Time limit of one parse batch in its child process, in milliseconds. */
export const PARSE_TIMEOUT_MS = 30_000;

export { openStore as openCodeIndex };

async function parseBatch(root: string, paths: string[], signal?: AbortSignal): Promise<ParsedFile[]> {
  let workerBuilt = true;
  try {
    toolWorkerScriptPath();
  } catch {
    workerBuilt = false;
  }
  if (workerBuilt) {
    return (await runInChildProcess('code-index-parse', { root, paths }, PARSE_TIMEOUT_MS, signal)) as ParsedFile[];
  }
  return parseFileBatch(root, paths);
}

interface ParseOutcome {
  parsed: ParsedFile[];
  skipped: string[];
}

/**
 * Parses a batch. When its child fails, the batch is split in halves and each half is parsed again, down to one file: a
 * file that fails alone is skipped. A failure is not an error of the refresh; an abort is, and it is rethrown.
 */
async function parseIsolated(root: string, paths: string[], signal?: AbortSignal): Promise<ParseOutcome> {
  try {
    return { parsed: await parseBatch(root, paths, signal), skipped: [] };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (paths.length === 1) return { parsed: [], skipped: paths };
    const half = Math.ceil(paths.length / 2);
    const first = await parseIsolated(root, paths.slice(0, half), signal);
    const second = await parseIsolated(root, paths.slice(half), signal);
    return { parsed: [...first.parsed, ...second.parsed], skipped: [...first.skipped, ...second.skipped] };
  }
}

/** SHA-256 of a file's bytes, or '' when they cannot be read: '' matches no recorded hash, so the file is parsed again. */
function contentSha256(root: string, path: string): string {
  try {
    return createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
  } catch {
    return '';
  }
}

/**
 * Updates the index of the repository at root. Returns how many files were parsed again, how many were removed, and the
 * paths of every file skipped because its parse child dies: the ones skipped now and the ones still skipped, whose content
 * did not change. Throws when root is not a git repository, when it lists more than maxFiles names, or when signal aborts;
 * the rows of earlier batches stay stored. An abort starts no further batch and stops a running one.
 */
export async function refreshCodeIndex(
  root: string,
  maxFiles?: number,
  signal?: AbortSignal,
): Promise<{ parsed: number; removed: number; skipped: string[] }> {
  const db: Database = openStore(root);
  try {
    const listed = listCodeFiles(root, maxFiles);
    const states = fileStates(db);
    const skippedStates = skippedFileStates(db);
    const listedPaths = new Set(listed.map((file) => file.path));
    const removed = [...new Set([...states.keys(), ...skippedStates.keys()])].filter((path) => !listedPaths.has(path));
    removeFiles(db, removed);

    const stale: ListedFile[] = [];
    const stillSkipped: string[] = [];
    const touched: SkippedFile[] = [];
    for (const file of listed) {
      const state = states.get(file.path);
      if (state !== undefined) {
        if (state.mtimeMs !== file.mtimeMs || state.size !== file.size) stale.push(file);
        continue;
      }
      const skipped = skippedStates.get(file.path);
      if (skipped === undefined) {
        stale.push(file);
        continue;
      }
      if (skipped.mtimeMs === file.mtimeMs && skipped.size === file.size) {
        stillSkipped.push(file.path);
        continue;
      }
      // The stat changed: as for any file, the content decides whether it is parsed again.
      const sha256 = contentSha256(root, file.path);
      if (sha256 !== skipped.sha256) {
        stale.push(file);
        continue;
      }
      touched.push({ path: file.path, sha256, mtimeMs: file.mtimeMs, size: file.size });
      stillSkipped.push(file.path);
    }
    touchSkipped(db, touched);

    const byPath = new Map(listed.map((file) => [file.path, file]));
    const newlySkipped: string[] = [];
    for (let start = 0; start < stale.length; start += PARSE_BATCH_FILES) {
      if (signal?.aborted) throw new Error('Code index refresh was aborted before the next parse batch');
      const batch = stale.slice(start, start + PARSE_BATCH_FILES).map((file) => file.path);
      const outcome = await parseIsolated(root, batch, signal);
      applyParsed(db, outcome.parsed);
      markSkipped(
        db,
        outcome.skipped.map((path) => {
          const file = byPath.get(path)!;
          return { path, sha256: contentSha256(root, path), mtimeMs: file.mtimeMs, size: file.size };
        }),
      );
      newlySkipped.push(...outcome.skipped);
    }
    return {
      parsed: stale.length - newlySkipped.length,
      removed: removed.length,
      skipped: [...stillSkipped, ...newlySkipped].sort(),
    };
  } finally {
    db.close();
  }
}

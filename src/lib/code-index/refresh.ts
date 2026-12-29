/**
 * Brings the code index up to date with the repository before a query. A file is parsed again when its mtime or size
 * changed since the last refresh. The parsing runs in a child process of the tool worker bundle, in batches of files: the
 * native parser keeps the memory of each file it parsed until its process ends, so a batch ends its process and that memory
 * goes with it. A batch whose child dies is split in halves until the file that stops the child is alone; that file is left
 * out of the index and named in the result.
 */

import type { Database } from 'better-sqlite3';
import { listCodeFiles } from './files.js';
import { parseFileBatch, type ParsedFile } from './parse.js';
import { applyParsed, fileStates, openCodeIndex as openStore, removeFiles } from './store.js';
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

/**
 * Updates the index of the repository at root. Returns how many files were parsed again, how many were removed, and the
 * paths of the files that were skipped because they stop their parse child. Throws when root is not a git repository, when
 * it lists more than maxFiles names, or when signal aborts; the rows of earlier batches stay stored. An abort starts no
 * further batch and stops a running one.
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
    const listedPaths = new Set(listed.map((file) => file.path));
    const removed = [...states.keys()].filter((path) => !listedPaths.has(path));
    removeFiles(db, removed);

    const stale = listed.filter((file) => {
      const state = states.get(file.path);
      return state === undefined || state.mtimeMs !== file.mtimeMs || state.size !== file.size;
    });
    const skipped: string[] = [];
    for (let start = 0; start < stale.length; start += PARSE_BATCH_FILES) {
      if (signal?.aborted) throw new Error('Code index refresh was aborted before the next parse batch');
      const batch = stale.slice(start, start + PARSE_BATCH_FILES).map((file) => file.path);
      const outcome = await parseIsolated(root, batch, signal);
      applyParsed(db, outcome.parsed);
      skipped.push(...outcome.skipped);
    }
    return { parsed: stale.length - skipped.length, removed: removed.length, skipped };
  } finally {
    db.close();
  }
}

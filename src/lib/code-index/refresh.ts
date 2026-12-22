/**
 * Brings the code index up to date with the repository before a query. A file is parsed again when its mtime or size
 * changed since the last refresh; the parsing runs in the tool worker in batches, so a large repository is parsed off the
 * MCP server thread, and a batch that finishes is stored before the next one starts.
 */

import type { Database } from 'better-sqlite3';
import { listCodeFiles } from './files.js';
import { parseFileBatch, type ParsedFile } from './parse.js';
import { applyParsed, fileStates, openCodeIndex as openStore, removeFiles } from './store.js';
import { runInWorker, toolWorkerScriptPath } from '../../tools/run-in-worker.js';

const PARSE_BATCH_FILES = 200;
/** Time limit of one parse batch in the worker, in milliseconds. */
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
    return (await runInWorker('code-index-parse', { root, paths }, PARSE_TIMEOUT_MS, signal)) as ParsedFile[];
  }
  return parseFileBatch(root, paths);
}

/** Files per parse batch when the caller gives a deadline (signal). */
const DEADLINE_PARSE_BATCH_FILES = 50;

/**
 * Updates the index of the repository at root. Returns how many files were parsed again and how many were removed.
 * Throws when root is not a git repository, when it lists more than maxFiles names, when a parse batch fails, or when
 * signal aborts; the rows of earlier batches stay stored. An abort starts no further batch and stops a running one.
 */
export async function refreshCodeIndex(
  root: string,
  maxFiles?: number,
  signal?: AbortSignal,
): Promise<{ parsed: number; removed: number }> {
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
    // A call with a deadline parses smaller batches: a batch cut at the deadline is lost, so a 200-file batch that cannot
    // finish in time would leave the index unchanged on every call.
    const batchFiles = signal === undefined ? PARSE_BATCH_FILES : DEADLINE_PARSE_BATCH_FILES;
    for (let start = 0; start < stale.length; start += batchFiles) {
      if (signal?.aborted) throw new Error('Code index refresh was aborted before the next parse batch');
      const batch = stale.slice(start, start + batchFiles).map((file) => file.path);
      applyParsed(db, await parseBatch(root, batch, signal));
    }
    return { parsed: stale.length, removed: removed.length };
  } finally {
    db.close();
  }
}

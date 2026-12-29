/**
 * Brings the code index up to date with the repository before a query. A file is parsed again when its mtime or size
 * changed since the last refresh. The parsing runs in a child process of the tool worker bundle, in batches of files: the
 * native parser keeps the memory of each file it parsed until its process ends, so a batch ends its process and that memory
 * goes with it.
 *
 * A batch whose child dies without a reply, or runs past its time limit, is split in halves until the file that stops the
 * child is alone. Only that file is recorded as skipped, and it stays out of the index until its content changes. Any other
 * failure (the child cannot start, it replies with an error, the bundle is broken) ends the refresh with that error. Before
 * the first file of a refresh is skipped, an empty batch must get a reply: if the child cannot answer even that, the
 * failure is not the file's fault and nothing is skipped.
 */

import type { Database } from 'better-sqlite3';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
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
import {
  ChildCrashedError,
  runInChildProcess,
  toolWorkerScriptPath,
  ToolTaskTimeoutError,
} from '../../tools/run-in-worker.js';

/** Files per parse batch, that is per child process. */
const PARSE_BATCH_FILES = 50;
/** Time limit of one parse batch in its child process, in milliseconds. */
export const PARSE_TIMEOUT_MS = 30_000;
/**
 * Smallest time limit of a part of a batch that ran past its limit. A part gets its share of the limit of the batch, in
 * proportion to its files, but never less than this, so a slow machine still gets time to parse one file.
 */
const PARSE_TIMEOUT_MIN_MS = 5_000;

export { openStore as openCodeIndex };

interface RefreshResult {
  parsed: number;
  removed: number;
  skipped: string[];
}

async function parseBatch(root: string, paths: string[], timeoutMs: number, signal?: AbortSignal): Promise<ParsedFile[]> {
  let workerBuilt = true;
  try {
    toolWorkerScriptPath();
  } catch {
    workerBuilt = false;
  }
  if (workerBuilt) {
    return (await runInChildProcess('code-index-parse', { root, paths }, timeoutMs, signal)) as ParsedFile[];
  }
  return parseFileBatch(root, paths);
}

/** SHA-256 of a file's bytes, or '' when they cannot be read: '' matches no recorded hash, so the file is parsed again. */
function contentSha256(root: string, path: string): string {
  try {
    return createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
  } catch {
    return '';
  }
}

/** The failures that a file can cause: the child died on its batch, or it ran past its time limit. */
function isParserFailure(error: unknown): boolean {
  return error instanceof ChildCrashedError || error instanceof ToolTaskTimeoutError;
}

/** The time limit of a part of a batch that timed out: its share of the batch's limit, not less than the minimum. */
function shareOf(timeoutMs: number, files: number, batchFiles: number): number {
  return Math.max(PARSE_TIMEOUT_MIN_MS, Math.ceil((timeoutMs * files) / batchFiles));
}

/** The state of one refresh: where its results go, and what it has skipped so far. */
interface Run {
  root: string;
  db: Database;
  signal: AbortSignal | undefined;
  listed: Map<string, ListedFile>;
  probed: boolean;
  parsed: number;
  skipped: string[];
}

function store(run: Run, parsed: ParsedFile[]): void {
  applyParsed(run.db, parsed);
  run.parsed += parsed.length;
}

/**
 * Checks that the child answers an empty batch before the first file is skipped. A failure here is a broken child, not a
 * crash of a file, so it propagates and nothing is recorded as skipped.
 */
async function ensureProbe(run: Run): Promise<void> {
  if (run.probed) return;
  try {
    await parseBatch(run.root, [], PARSE_TIMEOUT_MS, run.signal);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`The parse child does not answer an empty batch, so no file is skipped: ${reason}`, { cause: error });
  }
  run.probed = true;
}

/**
 * Parses a batch and stores each part as soon as it succeeds. When the child fails on a batch of more than one file, the
 * batch is split in halves, and each half is parsed again with its share of the time limit after a timeout.
 */
async function parseIsolated(run: Run, paths: string[], timeoutMs: number): Promise<void> {
  if (paths.length === 1) return parseLeaf(run, paths[0], timeoutMs);
  try {
    store(run, await parseBatch(run.root, paths, timeoutMs, run.signal));
  } catch (error) {
    if (!isParserFailure(error)) throw error;
    const half = Math.ceil(paths.length / 2);
    const first = paths.slice(0, half);
    const second = paths.slice(half);
    const timedOut = error instanceof ToolTaskTimeoutError;
    await parseIsolated(run, first, timedOut ? shareOf(timeoutMs, first.length, paths.length) : timeoutMs);
    await parseIsolated(run, second, timedOut ? shareOf(timeoutMs, second.length, paths.length) : timeoutMs);
  }
}

/**
 * Parses one file alone. Its content is hashed before its child starts, so the hash is the content the child was given. If
 * the content changed while the child ran, the file is not skipped: the next refresh parses it again.
 */
async function parseLeaf(run: Run, path: string, timeoutMs: number): Promise<void> {
  const before = contentSha256(run.root, path);
  try {
    store(run, await parseBatch(run.root, [path], timeoutMs, run.signal));
  } catch (error) {
    if (!isParserFailure(error)) throw error;
    if (contentSha256(run.root, path) !== before) return;
    await ensureProbe(run);
    const file = run.listed.get(path)!;
    const skipped: SkippedFile = { path, sha256: before, mtimeMs: file.mtimeMs, size: file.size };
    markSkipped(run.db, [skipped]);
    run.skipped.push(path);
  }
}

async function runRefresh(root: string, maxFiles: number | undefined, signal: AbortSignal | undefined): Promise<RefreshResult> {
  const db: Database = openStore(root);
  try {
    const listed = listCodeFiles(root, maxFiles);
    const states = fileStates(db);
    const skippedStates = skippedFileStates(db);
    const listedPaths = new Set(listed.map((file) => file.path));
    const removed = [...new Set([...states.keys(), ...skippedStates.keys()])].filter((path) => !listedPaths.has(path));
    removeFiles(db, removed);

    const stale: string[] = [];
    const stillSkipped: string[] = [];
    const touched: SkippedFile[] = [];
    for (const file of listed) {
      const state = states.get(file.path);
      if (state !== undefined) {
        if (state.mtimeMs !== file.mtimeMs || state.size !== file.size) stale.push(file.path);
        continue;
      }
      const skipped = skippedStates.get(file.path);
      if (skipped === undefined) {
        stale.push(file.path);
        continue;
      }
      if (skipped.mtimeMs === file.mtimeMs && skipped.size === file.size) {
        stillSkipped.push(file.path);
        continue;
      }
      // The stat changed: as for any file, the content decides whether it is parsed again.
      const sha256 = contentSha256(root, file.path);
      if (sha256 !== skipped.sha256) {
        stale.push(file.path);
        continue;
      }
      touched.push({ path: file.path, sha256, mtimeMs: file.mtimeMs, size: file.size });
      stillSkipped.push(file.path);
    }
    touchSkipped(db, touched);

    const run: Run = {
      root,
      db,
      signal,
      listed: new Map(listed.map((file) => [file.path, file])),
      probed: false,
      parsed: 0,
      skipped: [],
    };
    for (let start = 0; start < stale.length; start += PARSE_BATCH_FILES) {
      if (signal?.aborted) throw new Error('Code index refresh was aborted before the next parse batch');
      await parseIsolated(run, stale.slice(start, start + PARSE_BATCH_FILES), PARSE_TIMEOUT_MS);
    }
    return {
      parsed: run.parsed,
      removed: removed.length,
      skipped: [...stillSkipped, ...run.skipped].sort(),
    };
  } finally {
    db.close();
  }
}

/**
 * One refresh of a repository and its maxFiles limit, shared by the callers that ask for it at the same time in this
 * process. It runs while at least one caller waits; the last caller to abort stops it.
 */
interface Flight {
  key: string;
  controller: AbortController;
  waiters: number;
  promise: Promise<RefreshResult>;
}

const flights = new Map<string, Flight>();

/**
 * Updates the index of the repository at root. Returns how many files were parsed again, how many were removed, and the
 * paths of every file skipped because its parse child dies: the ones skipped now and the ones still skipped, whose content
 * did not change. Throws when root is not a git repository, when it lists more than maxFiles names, when a parse child
 * fails in a way that is not a file's fault, or when signal aborts. Results are stored as each part of a batch succeeds, so
 * an abort keeps them. An abort starts no further batch and stops a running one, unless another caller still waits for it.
 */
export async function refreshCodeIndex(
  root: string,
  maxFiles?: number,
  signal?: AbortSignal,
): Promise<RefreshResult> {
  if (signal?.aborted) throw new Error('Code index refresh was aborted');
  const key = `${resolve(root)}\0${maxFiles ?? ''}`;
  let flight = flights.get(key);
  if (flight === undefined) {
    const controller = new AbortController();
    const created: Flight = {
      key,
      controller,
      waiters: 0,
      promise: runRefresh(root, maxFiles, controller.signal).finally(() => {
        if (flights.get(key) === created) flights.delete(key);
      }),
    };
    flights.set(key, created);
    flight = created;
  }
  return waitForFlight(flight, signal);
}

function waitForFlight(flight: Flight, signal: AbortSignal | undefined): Promise<RefreshResult> {
  flight.waiters += 1;
  return new Promise<RefreshResult>((resolve, reject) => {
    const onAbort = (): void => {
      flight.waiters -= 1;
      if (flight.waiters === 0) {
        flight.controller.abort();
        if (flights.get(flight.key) === flight) flights.delete(flight.key);
      }
      reject(new Error('Code index refresh was aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    flight.promise.then(
      (value) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

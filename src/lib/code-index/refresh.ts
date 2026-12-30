/**
 * Brings the code index up to date with the repository before a query. A file is parsed again when its mtime or size
 * changed since the last refresh. The parsing runs in a child process of the tool worker bundle, in batches of files: the
 * native parser keeps the memory of each file it parsed until its process ends, so a batch ends its process and that memory
 * goes with it.
 *
 * A batch whose child dies without a reply, or runs past its time limit, is split in halves until the file that stops the
 * child is alone. That file gets a second attempt with the full time limit, and only a second failure skips it: it is
 * recorded as skipped and stays out of the index until its content changes. Any other failure (the child cannot start, it
 * replies with an error, the bundle is broken) ends the refresh with that error. Before the first file of an extension is
 * skipped, the child must parse a fixed fragment of that extension; if it cannot, the refresh ends with an error.
 *
 * Refreshes of one repository run one after another in this process, each with its own file listing and its own signal.
 */

import type { Database } from 'better-sqlite3';
import { createHash } from 'crypto';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { extname, join, resolve } from 'path';
import { listCodeFiles, type ListedFile } from './files.js';
import { parseFileBatch, probeFile, type ParsedFile } from './parse.js';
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
import { ChildCrashedError, runInChildProcess, toolWorkerScriptPath, ToolTaskTimeoutError } from '../../tools/run-in-worker.js';

/** Files per parse batch, that is per child process. */
const PARSE_BATCH_FILES = 50;
/** Time limit of one parse child, in milliseconds. */
export const PARSE_TIMEOUT_MS = 30_000;
/**
 * Smallest time limit of a part of a batch that ran past its limit. A part gets its share of the limit of the batch, in
 * proportion to its files, but never less than this (or the batch limit, when that is smaller).
 */
const PARSE_TIMEOUT_MIN_MS = 5_000;

export { openStore as openCodeIndex };

export interface RefreshOptions {
  /** Time limit of one parse child, in milliseconds. Tests lower it; the default is PARSE_TIMEOUT_MS. */
  parseTimeoutMs?: number;
}

export interface RefreshResult {
  parsed: number;
  removed: number;
  skipped: string[];
}

/** What a parse child is asked for: a batch of files of root, or the probe fragment of one extension. */
interface ParseRequest {
  root: string;
  paths: string[];
  probe?: string;
}

function abortError(): Error {
  return new Error('Code index refresh was aborted');
}

/** Runs one request in a parse child, or in this process when the tool worker bundle is missing. */
async function runParse(request: ParseRequest, timeoutMs: number, signal: AbortSignal | undefined): Promise<ParsedFile[]> {
  let workerBuilt = true;
  try {
    toolWorkerScriptPath();
  } catch {
    workerBuilt = false;
  }
  if (!workerBuilt) {
    if (request.probe !== undefined) {
      await probeFile(request.root, request.probe);
      return [];
    }
    return parseFileBatch(request.root, request.paths);
  }
  return (await runInChildProcess('code-index-parse', request, timeoutMs, signal)) as ParsedFile[];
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
function isParserFailure(error: unknown): error is ChildCrashedError | ToolTaskTimeoutError {
  return error instanceof ChildCrashedError || error instanceof ToolTaskTimeoutError;
}

/** The time limit of a part of a batch that timed out: its share of the batch's limit, not less than the minimum. */
function shareOf(timeoutMs: number, files: number, batchFiles: number): number {
  return Math.max(Math.min(PARSE_TIMEOUT_MIN_MS, timeoutMs), Math.ceil((timeoutMs * files) / batchFiles));
}

/** The state of one refresh: where its results go, and what it has skipped so far. */
interface Run {
  root: string;
  db: Database;
  signal: AbortSignal | undefined;
  timeoutMs: number;
  listed: Map<string, ListedFile>;
  probed: Set<string>;
  parsed: number;
  skipped: string[];
}

function store(run: Run, parsed: ParsedFile[]): void {
  applyParsed(run.db, parsed);
  run.parsed += parsed.length;
}

/**
 * One child run. Resolves to its result, or to the parser failure it ended with (the error is returned, not thrown). Any
 * other error, including an abort, is thrown.
 */
async function attempt(run: Run, request: ParseRequest, timeoutMs: number): Promise<ParsedFile[] | ChildCrashedError | ToolTaskTimeoutError> {
  try {
    return await runParse(request, timeoutMs, run.signal);
  } catch (error) {
    if (isParserFailure(error)) return error;
    throw error;
  }
}

/**
 * Checks that the child parses the fixed fragment of the extension before a file of that extension is skipped. Once per
 * extension and refresh. A failure is not the file's fault, so it ends the refresh and nothing is skipped.
 */
async function ensureProbe(run: Run, extension: string): Promise<void> {
  if (run.probed.has(extension)) return;
  const dir = mkdtempSync(join(tmpdir(), 'omc-code-index-probe-'));
  try {
    await runParse({ root: dir, paths: [], probe: extension }, run.timeoutMs, run.signal);
  } catch (error) {
    if (run.signal?.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The parse child cannot parse a fragment of a ${extension || 'plain'} file, so no file is skipped: ${reason}`,
      { cause: error },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  run.probed.add(extension);
}

/**
 * Parses a batch and stores it when the child answers. When it fails with a parser failure, the batch is split in halves,
 * and each half is parsed again; after a timeout the halves get shares of the time limit.
 */
async function parseIsolated(run: Run, paths: string[], timeoutMs: number): Promise<void> {
  if (paths.length === 1) return parseLeaf(run, paths[0], timeoutMs);
  const result = await attempt(run, { root: run.root, paths }, timeoutMs);
  if (!(result instanceof Error)) {
    store(run, result);
    return;
  }
  const half = Math.ceil(paths.length / 2);
  const first = paths.slice(0, half);
  const second = paths.slice(half);
  const timedOut = result instanceof ToolTaskTimeoutError;
  await parseIsolated(run, first, timedOut ? shareOf(timeoutMs, first.length, paths.length) : timeoutMs);
  await parseIsolated(run, second, timedOut ? shareOf(timeoutMs, second.length, paths.length) : timeoutMs);
}

/**
 * Parses one file alone. Its content is hashed before its child starts. A file whose content changed while its child ran
 * is neither stored nor skipped: the next refresh parses it again. A second failure, with the full time limit, skips it.
 */
async function parseLeaf(run: Run, path: string, timeoutMs: number): Promise<void> {
  const before = contentSha256(run.root, path);
  const request = { root: run.root, paths: [path] };
  const first = await attempt(run, request, timeoutMs);
  if (!(first instanceof Error)) {
    store(run, first);
    return;
  }
  if (contentSha256(run.root, path) !== before) return;
  const second = await attempt(run, request, run.timeoutMs);
  if (!(second instanceof Error)) {
    store(run, second);
    return;
  }
  if (contentSha256(run.root, path) !== before) return;
  await ensureProbe(run, extname(path).toLowerCase());
  const file = run.listed.get(path)!;
  markSkipped(run.db, [{ path, sha256: before, mtimeMs: file.mtimeMs, size: file.size }]);
  run.skipped.push(path);
}

async function runRefresh(
  root: string,
  maxFiles: number | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<RefreshResult> {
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
      timeoutMs,
      listed: new Map(listed.map((file) => [file.path, file])),
      probed: new Set(),
      parsed: 0,
      skipped: [],
    };
    for (let start = 0; start < stale.length; start += PARSE_BATCH_FILES) {
      if (signal?.aborted) throw abortError();
      await parseIsolated(run, stale.slice(start, start + PARSE_BATCH_FILES), timeoutMs);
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

/** The refresh of each repository that is running or waiting in this process: the next one starts when it settles. */
const queues = new Map<string, Promise<void>>();

/**
 * Rejects with the abort as soon as signal aborts; the work itself is left to its own signal.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Updates the index of the repository at root. Returns how many files were parsed again, how many were removed, and the
 * paths of every file skipped because its parse child dies: the ones skipped now and the ones still skipped, whose content
 * did not change. Throws when root is not a git repository, when it lists more than maxFiles names, when a parse child
 * fails in a way that is not a file's fault, or when signal aborts. Results are stored as each part of a batch succeeds, so
 * an abort keeps them.
 *
 * Refreshes of one repository run one after another. A call waits for the earlier ones, then lists the files and parses
 * with its own signal; an earlier failure or abort does not affect it. A call that aborts while it waits ends at once and
 * starts no refresh. An abort of a running refresh stops its child, and the next one in the queue starts after that.
 */
export async function refreshCodeIndex(
  root: string,
  maxFiles?: number,
  signal?: AbortSignal,
  options: RefreshOptions = {},
): Promise<RefreshResult> {
  const key = resolve(root);
  const timeoutMs = options.parseTimeoutMs ?? PARSE_TIMEOUT_MS;
  const previous = queues.get(key) ?? Promise.resolve();
  const turn = previous.then(() => {
    if (signal?.aborted) throw abortError();
    return runRefresh(root, maxFiles, signal, timeoutMs);
  });
  const done = turn.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, done);
  void done.then(() => {
    if (queues.get(key) === done) queues.delete(key);
  });
  return untilAborted(turn, signal);
}

/**
 * Entry of the tool worker (bridge/tool-worker.cjs, built by scripts/build-tool-worker.mjs). It runs one task from the
 * table below with the payload it is given, and returns the result (or the error message). Started as a worker thread it
 * takes the request from workerData and posts the reply to the thread that started it. Started as a child process
 * (runInChildProcess) it reads the request as JSON from stdin and writes the reply as JSON to stdout, then exits.
 * Tasks are internal: no tool handler exposes them by name.
 */
import { writeFileSync } from 'fs';
import { isMainThread, parentPort, workerData, Worker } from 'worker_threads';
import { gunzipSync, inflateRawSync } from 'zlib';
import type { DocumentPageRequest } from '../document/read-page.js';
import { hardenWindowsExeSearch } from '../../utils/windows-search.js';
import type { SqliteEngine, SqliteOperation } from './sqlite-task.js';
import type { JqTaskPayload } from './jq-task.js';

hardenWindowsExeSearch();

type Task = (payload: unknown) => unknown;

const TASKS: Record<string, Task> = {
  echo: (payload) => payload,
  // jq run (jq_query and omc jq): the result is jq's stdout, stderr and exit code, returned as a promise.
  jq: async (payload) => (await import('./jq-task.js')).runJqTask(payload as JqTaskPayload),
  // Inflates raw deflate data, or gzip data when payload.gzip is set. Output longer than payload.maxOutputLength is
  // reported as overLimit instead of an error, so the caller can name its own limit.
  inflate: (payload) => {
    const { data, gzip, maxOutputLength } = payload as { data: Uint8Array; gzip: boolean; maxOutputLength: number };
    try {
      return { data: gzip ? gunzipSync(data, { maxOutputLength }) : inflateRawSync(data, { maxOutputLength }) };
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') return { overLimit: true };
      throw error;
    }
  },
  // Spins for payload.ms milliseconds: lets the time limit of runInWorker and runInChildProcess be checked. With
  // payload.pidFile it first writes its process id there, so a test can see whether the process still exists.
  busy: (payload) => {
    const { ms, pidFile } = payload as { ms: unknown; pidFile?: string };
    if (pidFile !== undefined) writeFileSync(pidFile, String(process.pid));
    const end = Date.now() + Number(ms);
    while (Date.now() < end) {
      // spin
    }
    return null;
  },
  // Renders Mermaid text with beautiful-mermaid. The package is imported here, so the bundle loads it on the first render.
  mermaid: async (payload) => {
    const { mermaid, options } = payload as { mermaid: string; options: Record<string, unknown> };
    const { renderMermaidASCII } = await import('beautiful-mermaid');
    return renderMermaidASCII(mermaid, options);
  },
  // Reads one page of a document file (see document/read-page.ts). Resolves to the page text.
  document: async (payload) => (await import('../document/read-page.js')).readDocumentPage(payload as DocumentPageRequest),
  // Parses a batch of code index files, or with `probe` the fixed fragment of that extension, written into root (src/lib/code-index/parse.ts).
  // Imported on the first batch, so the bundle loads it lazily.
  'code-index-parse': async (payload) => {
    const { root, paths, probe } = payload as { root: string; paths: string[]; probe?: string };
    const { parseFileBatch, probeFile } = await import('../../lib/code-index/parse.js');
    if (probe !== undefined) {
      await probeFile(root, probe);
      return [];
    }
    return parseFileBatch(root, paths);
  },
};

// Only the child process runs the sqlite task. A worker thread cannot be stopped while native SQLite code runs, so a query
// that never ends would keep the thread.
if (isMainThread) {
  TASKS.sqlite = (payload) => {
    const { operation, engines } = payload as { operation: SqliteOperation; engines?: SqliteEngine[] };
    return import('./sqlite-task.js').then((m) => m.runSqliteOperation(operation, engines));
  };
}

type Reply = { ok: true; value: unknown } | { ok: false; error: string };

interface Request {
  task: string;
  payload: unknown;
  /** Child process only: the time limit of the run, in ms. */
  deadlineMs?: number;
}

async function readRequest(): Promise<Request> {
  if (!isMainThread) return workerData as Request;
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return JSON.parse(text) as Request;
}

/**
 * A watchdog on its own thread ends this process at the deadline. The main thread cannot do it: it may be stuck in a
 * synchronous native call, which blocks its timers. A separate thread still runs, and SIGKILL reaches the process.
 */
function startWatchdog(deadlineMs: number): void {
  const grace = 1000;
  new Worker(`setTimeout(() => process.kill(process.pid, 'SIGKILL'), ${Math.floor(deadlineMs) + grace});`, {
    eval: true,
  });
}

/** A child process exits after its reply is written, so the parent sees the end of the run at once. */
function reply(message: Reply): void {
  if (isMainThread) process.stdout.write(JSON.stringify(message), () => process.exit(0));
  else parentPort?.postMessage(message);
}

// A task may return a promise: the reply waits until it settles.
readRequest()
  .then(({ task, payload, deadlineMs }) => {
    if (isMainThread && typeof deadlineMs === 'number' && deadlineMs > 0) startWatchdog(deadlineMs);
    if (!Object.prototype.hasOwnProperty.call(TASKS, task)) {
      throw new Error(`Unknown tool task: ${task}`);
    }
    return TASKS[task](payload);
  })
  .then(
    (value) => reply({ ok: true, value }),
    (error) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );

/**
 * Entry of the tool worker (bridge/tool-worker.cjs, built by scripts/build-tool-worker.mjs). It runs one task from the
 * table below with the payload it is given, and returns the result (or the error message). Started as a worker thread it
 * takes the request from workerData and posts the reply to the thread that started it. Started as a child process
 * (runInChildProcess) it reads the request as JSON from stdin and writes the reply as JSON to stdout, then exits.
 * Tasks are internal: no tool handler exposes them by name.
 */
import { gunzipSync, inflateRawSync } from 'zlib';
import { isMainThread, parentPort, workerData } from 'worker_threads';
import { hardenWindowsExeSearch } from '../../utils/windows-search.js';
import { runSqliteOperation, type SqliteEngine, type SqliteOperation } from './sqlite-task.js';

hardenWindowsExeSearch();

type Task = (payload: unknown) => unknown;

const TASKS: Record<string, Task> = {
  echo: (payload) => payload,
  sqlite: (payload) => {
    const { operation, engines } = payload as { operation: SqliteOperation; engines?: SqliteEngine[] };
    return runSqliteOperation(operation, engines);
  },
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
  // Spins for payload.ms milliseconds: lets the time limit of runInWorker be checked.
  busy: (payload) => {
    const end = Date.now() + Number((payload as { ms?: unknown }).ms);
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
};

type Reply = { ok: true; value: unknown } | { ok: false; error: string };

async function readRequest(): Promise<{ task: string; payload: unknown }> {
  if (!isMainThread) return workerData as { task: string; payload: unknown };
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return JSON.parse(text) as { task: string; payload: unknown };
}

/** A child process exits after its reply is written, so the parent sees the end of the run at once. */
function reply(message: Reply): void {
  if (isMainThread) process.stdout.write(JSON.stringify(message), () => process.exit(0));
  else parentPort?.postMessage(message);
}

// A task may return a promise: the reply waits until it settles.
readRequest()
  .then(({ task, payload }) => {
    if (!Object.prototype.hasOwnProperty.call(TASKS, task)) {
      throw new Error(`Unknown tool task: ${task}`);
    }
    return TASKS[task](payload);
  })
  .then(
    (value) => reply({ ok: true, value }),
    (error) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );

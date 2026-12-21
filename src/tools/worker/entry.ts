/**
 * Entry of the tool worker (bridge/tool-worker.cjs, built by scripts/build-tool-worker.mjs). It runs one task from the
 * table below with the payload it is given, and posts the result (or the error message) to the thread that started it.
 * Tasks are internal: no tool handler exposes them by name.
 */
import { gunzipSync, inflateRawSync } from 'zlib';
import { parentPort, workerData } from 'worker_threads';
import { hardenWindowsExeSearch } from '../../utils/windows-search.js';
import { runJqTask, type JqTaskPayload } from './jq-task.js';

hardenWindowsExeSearch();

type Task = (payload: unknown) => unknown;

// The sqlite task is not registered here: a worker thread cannot be stopped while native SQLite code runs, so a query
// that never ends would keep the thread. The child-process entry of the next PR of the stack registers it.
const TASKS: Record<string, Task> = {
  echo: (payload) => payload,
  // jq run (jq_query and omc jq): the result is jq's stdout, stderr and exit code, returned as a promise.
  jq: (payload) => runJqTask(payload as JqTaskPayload),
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

const { task, payload } = workerData as { task: string; payload: unknown };

// A task may return a promise: the reply waits until it settles.
Promise.resolve()
  .then(() => {
    if (!Object.prototype.hasOwnProperty.call(TASKS, task)) {
      throw new Error(`Unknown tool task: ${task}`);
    }
    return TASKS[task](payload);
  })
  .then(
    (value) => parentPort?.postMessage({ ok: true, value }),
    (error) => parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );

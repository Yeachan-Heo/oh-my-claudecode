/**
 * Entry of the tool worker (bridge/tool-worker.cjs, built by scripts/build-tool-worker.mjs). It runs one task from the
 * table below with the payload it is given, and posts the result (or the error message) to the thread that started it.
 * Tasks are internal: no tool handler exposes them by name.
 */
import { gunzipSync, inflateRawSync } from 'zlib';
import { parentPort, workerData } from 'worker_threads';
import { hardenWindowsExeSearch } from '../../utils/windows-search.js';

hardenWindowsExeSearch();

type Task = (payload: unknown) => unknown;

const TASKS: Record<string, Task> = {
  echo: (payload) => payload,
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
};

const { task, payload } = workerData as { task: string; payload: unknown };

try {
  if (!Object.prototype.hasOwnProperty.call(TASKS, task)) {
    throw new Error(`Unknown tool task: ${task}`);
  }
  parentPort?.postMessage({ ok: true, value: TASKS[task](payload) });
} catch (error) {
  parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}

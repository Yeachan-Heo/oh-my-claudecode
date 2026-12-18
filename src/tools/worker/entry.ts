/**
 * Entry of the tool worker (bridge/tool-worker.cjs, built by scripts/build-tool-worker.mjs). It runs one task from the
 * table below with the payload it is given, and posts the result (or the error message) to the thread that started it.
 * Tasks are internal: no tool handler exposes them by name.
 */
import { parentPort, workerData } from 'worker_threads';
import { hardenWindowsExeSearch } from '../../utils/windows-search.js';

hardenWindowsExeSearch();

type Task = (payload: unknown) => unknown;

const TASKS: Record<string, Task> = {
  echo: (payload) => payload,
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
  // Parses a batch of code index files (src/lib/code-index/parse.ts). Imported on the first batch, so the bundle loads it lazily.
  'code-index-parse': async (payload) => {
    const { root, paths } = payload as { root: string; paths: string[] };
    const { parseFileBatch } = await import('../../lib/code-index/parse.js');
    return parseFileBatch(root, paths);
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

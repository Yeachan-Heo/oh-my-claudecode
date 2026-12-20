/**
 * Entry of the tool worker (bridge/tool-worker.cjs, built by scripts/build-tool-worker.mjs). It runs one task from the
 * table below with the payload it is given, and posts the result (or the error message) to the thread that started it.
 * Tasks are internal: no tool handler exposes them by name.
 */
import { parentPort, workerData } from 'worker_threads';
import { hardenWindowsExeSearch } from '../../utils/windows-search.js';
import { runJqTask, type JqTaskPayload } from './jq-task.js';

hardenWindowsExeSearch();

type Task = (payload: unknown) => unknown;

const TASKS: Record<string, Task> = {
  echo: (payload) => payload,
  // jq run (jq_query and omc jq): the result is jq's stdout, stderr and exit code, returned as a promise.
  jq: (payload) => runJqTask(payload as JqTaskPayload),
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

async function run(): Promise<void> {
  try {
    if (!Object.prototype.hasOwnProperty.call(TASKS, task)) {
      throw new Error(`Unknown tool task: ${task}`);
    }
    parentPort?.postMessage({ ok: true, value: await TASKS[task](payload) });
  } catch (error) {
    parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

void run();

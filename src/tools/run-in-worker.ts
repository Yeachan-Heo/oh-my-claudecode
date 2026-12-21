/**
 * Runs a tool task in a worker thread with a time limit. The MCP server runs every handler on one thread, so a task
 * that does not end would block the server: the limit stops it.
 */

import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { Worker } from 'worker_threads';

type WorkerMessage = { ok: true; value: unknown } | { ok: false; error: string };

/** A tool task that ran past its time limit. Its worker is terminated. */
export class ToolTaskTimeoutError extends Error {
  constructor(task: string, timeoutMs: number) {
    super(`Tool task ${task} timed out after ${timeoutMs} ms`);
    this.name = 'ToolTaskTimeoutError';
  }
}

/**
 * The worker script. It is <package root>/bridge/tool-worker.cjs when this module is in the package, or the file next
 * to this module when it is inside the bundled bridge script. Built by `npm run build:tool-worker`.
 */
export function toolWorkerScriptPath(): string {
  const moduleDir = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
  const candidates = [join(moduleDir, '..', '..', 'bridge', 'tool-worker.cjs'), join(moduleDir, 'tool-worker.cjs')];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error('Tool worker script not found (bridge/tool-worker.cjs). Run `npm run build` to build it.');
  }
  return found;
}

/**
 * Heap limit of a tool worker, in MB. A task that reaches it ends its own worker, not the MCP server. It bounds the JS
 * heap only; WebAssembly memory is not counted here.
 */
const TOOL_WORKER_MAX_OLD_GENERATION_MB = 1024;

function waitForWorker(worker: Worker, label: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new ToolTaskTimeoutError(label, timeoutMs));
    }, timeoutMs);
    worker.once('message', (message: WorkerMessage) => {
      clearTimeout(timer);
      void worker.terminate();
      if (message.ok) resolve(message.value);
      else reject(new Error(message.error));
    });
    worker.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Tool worker exited with code ${code} before it returned a result`));
    });
  });
}

/**
 * Runs `task` with `payload` in a worker and resolves with its result. A run that is still going after `timeoutMs` is
 * stopped (the worker is terminated) and the promise rejects; the next call starts a new worker.
 */
export async function runInWorker(task: string, payload: unknown, timeoutMs: number): Promise<unknown> {
  const script = toolWorkerScriptPath();
  const worker = new Worker(script, {
    workerData: { task, payload },
    resourceLimits: { maxOldGenerationSizeMb: TOOL_WORKER_MAX_OLD_GENERATION_MB },
  });
  return waitForWorker(worker, task, timeoutMs);
}

/**
 * Runs inline module source in a worker with the same message protocol and time limit as runInWorker. The source
 * answers `workerData` with `{ ok: true, value }` or `{ ok: false, error }` on its parent port.
 */
export async function runInEvalWorker(source: string, workerData: unknown, label: string, timeoutMs: number): Promise<unknown> {
  return waitForWorker(new Worker(source, { eval: true, workerData }), label, timeoutMs);
}

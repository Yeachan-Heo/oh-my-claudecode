/**
 * Runs a tool task in a worker thread with a time limit. The MCP server runs every handler on one thread, so a task
 * that does not end would block the server: the limit stops it.
 */
/**
 * The worker script. It is <package root>/bridge/tool-worker.cjs when this module is in the package, or the file next
 * to this module when it is inside the bundled bridge script. Built by `npm run build:tool-worker`.
 */
export declare function toolWorkerScriptPath(): string;
/**
 * Runs `task` with `payload` in a worker and resolves with its result. A run that is still going after `timeoutMs` is
 * stopped (the worker is terminated) and the promise rejects; the next call starts a new worker.
 */
export declare function runInWorker(task: string, payload: unknown, timeoutMs: number): Promise<unknown>;
/**
 * Runs inline module source in a worker with the same message protocol and time limit as runInWorker. The source
 * answers `workerData` with `{ ok: true, value }` or `{ ok: false, error }` on its parent port.
 */
export declare function runInEvalWorker(source: string, workerData: unknown, label: string, timeoutMs: number): Promise<unknown>;

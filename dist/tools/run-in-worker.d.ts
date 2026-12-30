/**
 * Runs a tool task with a time limit, in a worker thread (runInWorker, runInEvalWorker) or in a child process
 * (runInChildProcess). The MCP server runs every handler on one thread, so a task that does not end would block the
 * server: the limit stops it. A worker thread cannot be stopped while it runs native code, so a task that runs inside
 * native code (SQLite) uses a child process, which is killed at the limit.
 */
/** A tool task that ran past its time limit. Its worker is terminated. */
export declare class ToolTaskTimeoutError extends Error {
    constructor(task: string, timeoutMs: number);
}
/**
 * A child process that ended without a reply: it was killed by a signal, or it exited with no result on its output. Its
 * task may have stopped the child (a crash of the native code it runs); a child that could not start is another error.
 */
export declare class ChildCrashedError extends Error {
    constructor(task: string, code: number | null, signal: NodeJS.Signals | null);
}
/**
 * The worker script. It is <package root>/bridge/tool-worker.cjs when this module is in the package, or the file next
 * to this module when it is inside the bundled bridge script. Built by `npm run build:tool-worker`. OMC_TOOL_WORKER_SCRIPT
 * names another bundle built elsewhere; the tests use it for a worker built into a temporary directory.
 */
export declare function toolWorkerScriptPath(): string;
/**
 * Runs `task` with `payload` in a worker and resolves with its result. A run that is still going after `timeoutMs` is
 * stopped (the worker is terminated) and the promise rejects; the next call starts a new worker. An abort of `signal`
 * stops the run the same way, at once.
 */
export declare function runInWorker(task: string, payload: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
/**
 * Runs `task` with `payload` in a child process of the tool worker bundle and resolves with its result. The payload and
 * the result travel as JSON. A run still going after `timeoutMs` is killed (SIGKILL), and the promise rejects only once
 * the child has exited, so a task that cannot be interrupted in-process (a synchronous native call) cannot outlive its
 * limit. An abort of `signal` kills the child the same way and rejects with the abort. The next call starts a new child.
 */
export declare function runInChildProcess(task: string, payload: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
/**
 * Runs inline module source in a worker with the same message protocol and time limit as runInWorker. The source
 * answers `workerData` with `{ ok: true, value }` or `{ ok: false, error }` on its parent port.
 */
export declare function runInEvalWorker(source: string, workerData: unknown, label: string, timeoutMs: number): Promise<unknown>;

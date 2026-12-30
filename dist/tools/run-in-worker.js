/**
 * Runs a tool task with a time limit, in a worker thread (runInWorker, runInEvalWorker) or in a child process
 * (runInChildProcess). The MCP server runs every handler on one thread, so a task that does not end would block the
 * server: the limit stops it. A worker thread cannot be stopped while it runs native code, so a task that runs inside
 * native code (SQLite) uses a child process, which is killed at the limit.
 */
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { Worker } from 'worker_threads';
/** The largest reply a child process may write, in characters. A larger one is killed. */
const CHILD_REPLY_MAX_CHARS = 64 * 1024 * 1024;
/** A tool task that ran past its time limit. Its worker is terminated. */
export class ToolTaskTimeoutError extends Error {
    constructor(task, timeoutMs) {
        super(`Tool task ${task} timed out after ${timeoutMs} ms`);
        this.name = 'ToolTaskTimeoutError';
    }
}
/**
 * A child process that ended without a reply: it was killed by a signal, or it exited with no result on its output. Its
 * task may have stopped the child (a crash of the native code it runs); a child that could not start is another error.
 */
export class ChildCrashedError extends Error {
    constructor(task, code, signal) {
        super(`Tool task ${task} ended with code ${code}${signal === null ? '' : ` (signal ${signal})`} before it returned a result`);
        this.name = 'ChildCrashedError';
    }
}
/**
 * The worker script. It is <package root>/bridge/tool-worker.cjs when this module is in the package, or the file next
 * to this module when it is inside the bundled bridge script. Built by `npm run build:tool-worker`. OMC_TOOL_WORKER_SCRIPT
 * names another bundle built elsewhere; the tests use it for a worker built into a temporary directory.
 */
export function toolWorkerScriptPath() {
    const override = process.env.OMC_TOOL_WORKER_SCRIPT;
    if (override) {
        if (!existsSync(override))
            throw new Error(`Tool worker script not found (OMC_TOOL_WORKER_SCRIPT=${override}).`);
        return override;
    }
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
function waitForWorker(worker, label, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
        const settle = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
            settle();
            void worker.terminate();
            reject(new Error(`Tool task ${label} was aborted`));
        };
        const timer = setTimeout(() => {
            settle();
            void worker.terminate();
            reject(new ToolTaskTimeoutError(label, timeoutMs));
        }, timeoutMs);
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        worker.once('message', (message) => {
            settle();
            void worker.terminate();
            if (message.ok)
                resolve(message.value);
            else
                reject(new Error(message.error));
        });
        worker.once('error', (error) => {
            settle();
            reject(error);
        });
        worker.once('exit', (code) => {
            settle();
            reject(new Error(`Tool worker exited with code ${code} before it returned a result`));
        });
    });
}
/**
 * Runs `task` with `payload` in a worker and resolves with its result. A run that is still going after `timeoutMs` is
 * stopped (the worker is terminated) and the promise rejects; the next call starts a new worker. An abort of `signal`
 * stops the run the same way, at once.
 */
export async function runInWorker(task, payload, timeoutMs, signal) {
    const script = toolWorkerScriptPath();
    const worker = new Worker(script, {
        workerData: { task, payload },
        resourceLimits: { maxOldGenerationSizeMb: TOOL_WORKER_MAX_OLD_GENERATION_MB },
    });
    return waitForWorker(worker, task, timeoutMs, signal);
}
/**
 * Runs `task` with `payload` in a child process of the tool worker bundle and resolves with its result. The payload and
 * the result travel as JSON. A run still going after `timeoutMs` is killed (SIGKILL), and the promise rejects only once
 * the child has exited, so a task that cannot be interrupted in-process (a synchronous native call) cannot outlive its
 * limit. An abort of `signal` kills the child the same way and rejects with the abort. The next call starts a new child.
 */
export async function runInChildProcess(task, payload, timeoutMs, signal) {
    const script = toolWorkerScriptPath();
    return new Promise((resolve, reject) => {
        if (signal?.aborted)
            return reject(new Error(`Tool task ${task} was aborted`));
        const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        let stdout = '';
        let timedOut = false;
        let aborted = false;
        let overflow = false;
        let settled = false;
        const onAbort = () => {
            aborted = true;
            child.kill('SIGKILL');
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        // A child still running when this process exits (the MCP server closes) is killed, so it cannot outlive its parent.
        const killOnExit = () => {
            child.kill('SIGKILL');
        };
        process.once('exit', killOnExit);
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
            if (stdout.length > CHILD_REPLY_MAX_CHARS && !overflow) {
                overflow = true;
                child.kill('SIGKILL');
            }
        });
        // The child may exit before it reads its request; that is reported by its exit, not by this write.
        child.stdin.on('error', () => undefined);
        // deadlineMs lets the child end itself when this process cannot kill it (see the watchdog in worker/entry.ts).
        child.stdin.end(JSON.stringify({ task, payload, deadlineMs: timeoutMs }));
        child.once('error', (error) => {
            process.off('exit', killOnExit);
            signal?.removeEventListener('abort', onAbort);
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
        child.once('close', (code, exitSignal) => {
            process.off('exit', killOnExit);
            signal?.removeEventListener('abort', onAbort);
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (aborted)
                return reject(new Error(`Tool task ${task} was aborted`));
            if (timedOut)
                return reject(new ToolTaskTimeoutError(task, timeoutMs));
            if (overflow)
                return reject(new Error(`Tool task ${task} replied with more than ${CHILD_REPLY_MAX_CHARS} characters`));
            let message = null;
            try {
                message = JSON.parse(stdout);
            }
            catch {
                message = null;
            }
            if (message === null || typeof message !== 'object') {
                return reject(new ChildCrashedError(task, code, exitSignal));
            }
            if (message.ok)
                resolve(message.value);
            else
                reject(new Error(message.error));
        });
    });
}
/**
 * Runs inline module source in a worker with the same message protocol and time limit as runInWorker. The source
 * answers `workerData` with `{ ok: true, value }` or `{ ok: false, error }` on its parent port.
 */
export async function runInEvalWorker(source, workerData, label, timeoutMs) {
    return waitForWorker(new Worker(source, { eval: true, workerData }), label, timeoutMs);
}

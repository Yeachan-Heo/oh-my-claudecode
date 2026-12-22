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

type WorkerMessage = { ok: true; value: unknown } | { ok: false; error: string };

/** The largest reply a child process may write, in characters. A larger one is killed. */
const CHILD_REPLY_MAX_CHARS = 64 * 1024 * 1024;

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

function waitForWorker(worker: Worker, label: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error(`Tool task ${label} timed out after ${timeoutMs} ms`));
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
  return waitForWorker(new Worker(script, { workerData: { task, payload } }), task, timeoutMs);
}

/**
 * Runs `task` with `payload` in a child process of the tool worker bundle and resolves with its result. The payload and
 * the result travel as JSON. A run still going after `timeoutMs` is killed (SIGKILL), and the promise rejects only once
 * the child has exited, so a task that cannot be interrupted in-process (a synchronous native call) cannot outlive its
 * limit. The next call starts a new child.
 */
export async function runInChildProcess(task: string, payload: unknown, timeoutMs: number): Promise<unknown> {
  const script = toolWorkerScriptPath();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let stdout = '';
    let timedOut = false;
    let overflow = false;
    let settled = false;
    // A child still running when this process exits (the MCP server closes) is killed, so it cannot outlive its parent.
    const killOnExit = (): void => {
      child.kill('SIGKILL');
    };
    process.once('exit', killOnExit);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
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
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      process.off('exit', killOnExit);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`Tool task ${task} timed out after ${timeoutMs} ms`));
      if (overflow) return reject(new Error(`Tool task ${task} replied with more than ${CHILD_REPLY_MAX_CHARS} characters`));
      let message: WorkerMessage | null = null;
      try {
        message = JSON.parse(stdout) as WorkerMessage | null;
      } catch {
        message = null;
      }
      if (message === null || typeof message !== 'object') {
        return reject(new Error(`Tool task ${task} ended with code ${code} before it returned a result`));
      }
      if (message.ok) resolve(message.value);
      else reject(new Error(message.error));
    });
  });
}

/**
 * Runs inline module source in a worker with the same message protocol and time limit as runInWorker. The source
 * answers `workerData` with `{ ok: true, value }` or `{ ok: false, error }` on its parent port.
 */
export async function runInEvalWorker(source: string, workerData: unknown, label: string, timeoutMs: number): Promise<unknown> {
  return waitForWorker(new Worker(source, { eval: true, workerData }), label, timeoutMs);
}

/**
 * Runs `task` with `payload` in a child process of the tool worker bundle and resolves with its result. The payload and
 * the result travel as JSON. A run still going after `timeoutMs` is killed (SIGKILL), and the promise rejects only once
 * the child has exited, so a task that cannot be interrupted in-process (a synchronous native call) cannot outlive its
 * limit. The next call starts a new child.
 */
export async function runInChildProcess(task: string, payload: unknown, timeoutMs: number): Promise<unknown> {
  const script = toolWorkerScriptPath();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let stdout = '';
    let timedOut = false;
    let overflow = false;
    let settled = false;
    // A child still running when this process exits (the MCP server closes) is killed, so it cannot outlive its parent.
    const killOnExit = (): void => {
      child.kill('SIGKILL');
    };
    process.once('exit', killOnExit);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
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
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      process.off('exit', killOnExit);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`Tool task ${task} timed out after ${timeoutMs} ms`));
      if (overflow) return reject(new Error(`Tool task ${task} replied with more than ${CHILD_REPLY_MAX_CHARS} characters`));
      let message: WorkerMessage | null = null;
      try {
        message = JSON.parse(stdout) as WorkerMessage | null;
      } catch {
        message = null;
      }
      if (message === null || typeof message !== 'object') {
        return reject(new Error(`Tool task ${task} ended with code ${code} before it returned a result`));
      }
      if (message.ok) resolve(message.value);
      else reject(new Error(message.error));
    });
  });
}

/**
 * Client of the Ghidra worker (scripts/binary/ghidra_worker.py). The worker is one Python process that reads a JSON request
 * per line and writes one JSON reply per line. Requests run one at a time. A worker that exits, or that runs past a request's
 * timeout, is stopped; the request in progress rejects, and the next request starts a new worker. Nothing is kept in the
 * worker between requests (see the script), so a new worker answers the next request the same way.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createInterface } from 'readline';
import { killProcessTree } from '../../platform/process-utils.js';

/** The Ghidra install, read from GHIDRA_INSTALL_DIR (the variable pyghidra reads too). */
export const GHIDRA_INSTALL_ENV = 'GHIDRA_INSTALL_DIR';

/**
 * The worker script: <package root>/scripts/binary/ghidra_worker.py. This module is in src/tools/binary (three levels below the
 * root) or, in the bundled bridge script, in bridge/ (one level below the root).
 */
export function ghidraWorkerScriptPath(): string {
  const moduleDir = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(moduleDir, '..', '..', '..', 'scripts', 'binary', 'ghidra_worker.py'),
    join(moduleDir, '..', 'scripts', 'binary', 'ghidra_worker.py'),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('Ghidra worker script not found (scripts/binary/ghidra_worker.py)');
  return found;
}

/** The install directory, or the error that names the variable to set. */
export function ghidraInstallDir(env: NodeJS.ProcessEnv): string {
  const dir = env[GHIDRA_INSTALL_ENV]?.trim();
  if (!dir || !existsSync(dir)) {
    throw new Error(`Ghidra not found: set ${GHIDRA_INSTALL_ENV} to a Ghidra install directory`);
  }
  return dir;
}

export interface GhidraWorkerOptions {
  /** The worker script. Default: ghidraWorkerScriptPath(). Tests pass a fake. */
  script?: string;
  /** The Python interpreter. Default: python3. */
  python?: string;
  /** The environment of the worker and the source of GHIDRA_INSTALL_DIR. Default: process.env. */
  env?: NodeJS.ProcessEnv;
}

interface InFlight {
  id: number;
  op: string;
  timeoutMs: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class GhidraWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private current: InFlight | null = null;
  private nextId = 1;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: GhidraWorkerOptions = {}) {}

  /** Sends one request and resolves with the value of its reply. Requests wait for the ones before them. */
  request(op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const run = this.queue.then(() => this.send(op, payload, timeoutMs));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Stops the worker. The next request starts a new one. */
  stop(): void {
    this.kill();
  }

  private send(op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const env = this.options.env ?? process.env;
    const installDir = ghidraInstallDir(env);
    const child = this.child ?? this.start(env, installDir);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error(`Ghidra task ${op} timed out after ${timeoutMs} ms`));
        this.kill();
      }, timeoutMs);
      this.current = { id, op, timeoutMs, resolve, reject, timer };
      child.stdin.write(`${JSON.stringify({ ...payload, id, op })}\n`);
    });
  }

  private start(env: NodeJS.ProcessEnv, installDir: string): ChildProcessWithoutNullStreams {
    const script = this.options.script ?? ghidraWorkerScriptPath();
    // On POSIX the worker leads its own process group, so stopping it also stops the JVM it starts.
    const child = spawn(this.options.python ?? 'python3', [script], {
      env: { ...env, [GHIDRA_INSTALL_ENV]: installDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    this.child = child;
    child.stderr.resume();
    // A write to a worker that has exited fails here; its exit rejects the request, so the error is not raised again.
    child.stdin.on('error', () => undefined);
    createInterface({ input: child.stdout }).on('line', (line) => this.onLine(child, line));
    // A worker that was stopped on purpose is no longer this.child, so its late events fail nothing: the request in progress,
    // if any, belongs to the worker that replaced it.
    child.on('error', (error) => {
      if (this.child !== child) return;
      this.child = null;
      this.fail(new Error(`Ghidra worker could not start: ${error.message}`));
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.fail(new Error(`Ghidra worker exited with code ${code ?? signal} before it returned a result`));
    });
    return child;
  }

  private onLine(child: ChildProcessWithoutNullStreams, line: string): void {
    if (this.child !== child || line.trim() === '') return;
    const request = this.current;
    if (!request) return;
    let reply: { id?: unknown; ok?: unknown; value?: unknown; error?: unknown };
    try {
      reply = JSON.parse(line) as typeof reply;
    } catch {
      this.fail(new Error('Ghidra worker sent a line that is not a reply'));
      this.kill();
      return;
    }
    if (reply.id !== request.id) return;
    clearTimeout(request.timer);
    this.current = null;
    if (reply.ok === true) request.resolve(reply.value);
    else request.reject(new Error(typeof reply.error === 'string' ? reply.error : `Ghidra task ${request.op} failed`));
  }

  /** Rejects the request in progress, if any. */
  private fail(error: Error): void {
    const request = this.current;
    if (!request) return;
    clearTimeout(request.timer);
    this.current = null;
    request.reject(error);
  }

  private kill(): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    if (child.pid !== undefined) void killProcessTree(child.pid, 'SIGKILL');
    child.kill('SIGKILL');
  }
}

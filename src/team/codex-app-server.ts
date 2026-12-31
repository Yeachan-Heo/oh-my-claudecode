/**
 * Client for `codex app-server`: stdio, one JSON object per line. Requests carry an `id`; the answer repeats it.
 * `withCodexAppServer` sends `initialize` and then the `initialized` notification, and hands the client to the caller.
 */

import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { getRuntimePackageVersion } from '../lib/version.js';
import { isLiteralSafeBatchPath } from './cli-detection.js';
import { resolveCliBinaryPath } from './model-contract.js';

const STOP_GRACE_MS = 1_000;

export type AppServer = ChildProcessByStdio<Writable, Readable, null>;

export interface CodexAppServerOptions {
  /** Program started with the `app-server` argument. Default: `defaultCodexBinary()`. */
  binary?: string;
  /** Environment of the app-server process. Default: inherited. */
  env?: NodeJS.ProcessEnv;
  /** Time limit for spawn, `initialize` and `run` together. When it passes the call rejects with TimeoutError. */
  timeoutMs: number;
  /**
   * Absent: the app-server is stopped and awaited before the call returns.
   * Present: the call returns at once, the app-server gets its stdin closed and is left to finish on its own, and it gets
   * SIGTERM after this many milliseconds or when omc exits, whichever comes first.
   */
  exitGraceMs?: number;
}

interface Waiter {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class RpcError extends Error {}

export class TimeoutError extends Error {}

/**
 * Starts `<binary> app-server`, sends `initialize` and `initialized`, then resolves with what `run` returns.
 * Rejects with the error of spawn, of the protocol, of `run`, or with TimeoutError. The app-server is stopped on every
 * outcome, as `exitGraceMs` says. A refused spawn rejects with the error that spawn raised (for example ENOENT).
 */
export async function withCodexAppServer<T>(
  options: CodexAppServerOptions,
  run: (client: AppServerClient) => Promise<T>,
): Promise<T> {
  let child: AppServer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child = spawnAppServer(options.binary ?? defaultCodexBinary(), options.env);
    const client = new AppServerClient(child);
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError()), options.timeoutMs);
    });
    const session = spawned(child).then(() => initialize(client)).then(() => run(client));
    return await Promise.race([session, limit]);
  } finally {
    clearTimeout(timer);
    if (child) {
      if (options.exitGraceMs === undefined) await stop(child);
      else leave(child, options.exitGraceMs);
    }
  }
}

/** The codex binary when the caller names none. On Windows a bare name does not reach codex.cmd, the npm shim, so the PATH lookup picks it. */
function defaultCodexBinary(): string {
  if (process.platform !== 'win32') return 'codex';
  try {
    return resolveCliBinaryPath('codex');
  } catch (error) {
    // Without codex on PATH, resolveCliBinaryPath throws a plain Error. Give it the ENOENT code a missing binary gets
    // from spawn, so the caller reports not_installed. Other refusals (untrusted location) stay reason error.
    if (error instanceof Error && error.message.includes('not found in PATH')) {
      throw Object.assign(error, { code: 'ENOENT' });
    }
    throw error;
  }
}

/**
 * Starts `<binary> app-server`. On Windows a .cmd or .bat shim runs through COMSPEC, as model-contract and cli-detection run it,
 * because Node cannot spawn a batch file without a shell. Throws synchronously when the spawn is refused.
 */
function spawnAppServer(binary: string, env: NodeJS.ProcessEnv | undefined): AppServer {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
    if (!isLiteralSafeBatchPath(binary)) throw new Error('codex shim path is not literal-safe');
    return spawn(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', `""${binary}" app-server"`], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      windowsVerbatimArguments: true,
      env,
    });
  }
  return spawn(binary, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], env });
}

function spawned(child: AppServer): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', (error) => reject(error));
  });
}

async function initialize(client: AppServerClient): Promise<void> {
  await client.request('initialize', {
    clientInfo: { name: 'oh-my-claudecode', title: 'oh-my-claudecode', version: getRuntimePackageVersion() },
  });
  client.notify('initialized', {});
}

/** Ends the app-server and waits for it: stdin closed, SIGTERM, SIGKILL after a grace period. Resolves once the process has exited. */
function stop(child: AppServer): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => terminate(child, 'SIGKILL'), STOP_GRACE_MS);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.stdin.end();
    terminate(child, 'SIGTERM');
  });
}

/**
 * Returns without waiting: the app-server finishes its own writes. A grace timer sends SIGTERM when it runs too long, and
 * an omc exit sends SIGTERM so the app-server does not outlive omc. Its exit clears both. An app-server that never
 * started or has already exited gets neither.
 */
function leave(child: AppServer, graceMs: number): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const onExit = (): void => terminateAtExit(child);
  const grace = setTimeout(() => terminate(child, 'SIGTERM'), graceMs);
  grace.unref();
  process.once('exit', onExit);
  child.once('exit', () => {
    clearTimeout(grace);
    process.off('exit', onExit);
  });
  child.stdin.end();
  child.unref();
  // stdout is a pipe socket at run time, so it can be unref'd too; the type only says Readable.
  (child.stdout as Readable & { unref?: () => void }).unref?.();
}

/** Signals the app-server. On Windows it signals the whole tree (taskkill /T), since a killed cmd.exe leaves its node child running. */
function terminate(child: AppServer, signal: NodeJS.Signals): void {
  const fallback = (): void => {
    try {
      child.kill(signal);
    } catch {
      // already exited
    }
  };
  if (process.platform !== 'win32' || child.pid === undefined) {
    fallback();
    return;
  }
  try {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.on('error', fallback);
    killer.on('exit', (code) => {
      if (code !== 0) fallback();
    });
    killer.unref();
  } catch {
    fallback();
  }
}

/**
 * Signals the app-server from the omc exit hook. Node runs no callbacks once the exit handlers return, so an async taskkill
 * would die with omc. On Windows taskkill therefore runs with spawnSync and a 2 s limit, as codegraph-tools does; a failure
 * falls back to child.kill().
 */
function terminateAtExit(child: AppServer): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    let failed = false;
    try {
      const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 2_000,
      });
      // spawnSync reports a missing taskkill, timeout or nonzero exit in the result instead of throwing.
      failed = Boolean(result.error) || result.status !== 0;
    } catch {
      failed = true;
    }
    if (!failed) return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // already exited
  }
}

export class AppServerClient {
  private readonly child: AppServer;
  private nextId = 1;
  private readonly pending = new Map<number, Waiter>();
  private failure: Error | undefined;

  constructor(child: AppServer) {
    this.child = child;
    createInterface({ input: child.stdout }).on('line', (line) => this.receive(line));
    child.on('error', (error) => this.fail(error));
    child.on('exit', (code, signal) => this.fail(new Error(`codex app-server exited (${signal ?? code})`)));
    child.stdin.on('error', (error) => this.fail(error));
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  private write(message: object): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null || 'method' in message) return;
    const { id, result, error } = message as { id?: unknown; result?: unknown; error?: { message?: unknown } };
    if (typeof id !== 'number') return;
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    if (error) {
      waiter.reject(new RpcError(typeof error.message === 'string' ? error.message : 'codex app-server error'));
    } else {
      waiter.resolve(result);
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}

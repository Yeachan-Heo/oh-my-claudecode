/**
 * Lists the models that the local `codex app-server` advertises, and whether the codex account is signed in.
 *
 * Protocol: stdio, one JSON object per line. Requests carry an `id`; the answer repeats it. The client sends
 * `initialize`, then the `initialized` notification, then `account/read` and `model/list` (paged by `nextCursor`).
 * Protocol shape ported from openclaw (MIT): extensions/codex/src/app-server/models.ts and
 * docs/plugins/codex-harness-reference/model-discovery.md.
 *
 * A list shows the models the runtime advertises, not the models this account may use, so every result carries
 * `entitlement: 'unverified'`. The process is always stopped before the result is returned.
 */

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { BUILTIN_EXTERNAL_MODEL_DEFAULTS } from '../config/models.js';
import type { ExternalModelsDefaults } from '../shared/types.js';
import { isLiteralSafeBatchPath } from '../team/cli-detection.js';
import { resolveCliBinaryPath, resolveDefaultWorkerModel } from '../team/model-contract.js';
import { getRuntimePackageVersion } from './version.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 1_000;
const AUTH_ERROR = /auth|login|log in|sign in|unauthori[sz]ed/i;

export type CodexDiscoveryReason = 'not_installed' | 'unauthorized' | 'timeout' | 'error';

export interface CodexModelEntry {
  /** The model slug that `model/list` reports (`model`, or `id` when `model` is empty). */
  id: string;
  /** Set only on the offline default, when codex could not be asked. It is not a model codex reported. */
  hint?: true;
}

export interface CodexModelDiscovery {
  models: CodexModelEntry[];
  /** A list does not prove that the account may use a model. Always `unverified`. */
  entitlement: 'unverified';
  /** Why no list was obtained. Absent when `models` comes from the app-server. */
  reason?: CodexDiscoveryReason;
  message?: string;
}

export interface CodexDiscoveryOptions {
  /** Program started with the `app-server` argument. Default: `codex` from PATH. */
  binary?: string;
  /** Overrides OMC_CODEX_DISCOVERY_TIMEOUT_MS. */
  timeoutMs?: number;
}

type AppServer = ChildProcessByStdio<Writable, Readable, null>;

interface Waiter {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

class RpcError extends Error {}

class TimeoutError extends Error {}

/** The time limit for one discovery, from OMC_CODEX_DISCOVERY_TIMEOUT_MS (milliseconds, positive integer). */
export function codexDiscoveryTimeoutMs(): number {
  const raw = process.env.OMC_CODEX_DISCOVERY_TIMEOUT_MS?.trim() ?? '';
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

/** Asks the codex app-server for its models and the account state. Resolves on every outcome; never rejects. */
export async function discoverCodexModels(options: CodexDiscoveryOptions = {}): Promise<CodexModelDiscovery> {
  const timeoutMs = options.timeoutMs ?? codexDiscoveryTimeoutMs();
  let child: AppServer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child = spawnAppServer(options.binary ?? defaultCodexBinary());
    const client = new AppServerClient(child);
    await spawned(child);
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError()), timeoutMs);
    });
    return await Promise.race([listModels(client), limit]);
  } catch (error) {
    return failed(error, timeoutMs);
  } finally {
    clearTimeout(timer);
    if (child) await stop(child);
  }
}

/** The codex model used when no role names one: the configured or environment default, else the built-in default. */
export function codexDefaultModel(defaults?: ExternalModelsDefaults): string {
  return resolveDefaultWorkerModel('codex', process.env, defaults) ?? BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel;
}

/** True when the list names `model`. Null when no list was obtained (the result has a reason). */
export function codexModelListed(discovery: CodexModelDiscovery, model: string): boolean | null {
  if (discovery.reason !== undefined) return null;
  return discovery.models.some((entry) => entry.id === model);
}

/** The codex binary when the caller names none. On Windows a bare name does not reach codex.cmd, the npm shim, so the PATH lookup picks it. */
function defaultCodexBinary(): string {
  if (process.platform !== 'win32') return 'codex';
  try {
    return resolveCliBinaryPath('codex');
  } catch (error) {
    // Without codex on PATH, resolveCliBinaryPath throws a plain Error. Give it the ENOENT code a missing binary gets
    // from spawn, so failed() reports not_installed. Other refusals (untrusted location) stay reason error.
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
function spawnAppServer(binary: string): AppServer {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
    if (!isLiteralSafeBatchPath(binary)) throw new Error('codex shim path is not literal-safe');
    return spawn(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', `""${binary}" app-server"`], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(binary, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
}

function spawned(child: AppServer): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', (error) => reject(error));
  });
}

async function listModels(client: AppServerClient): Promise<CodexModelDiscovery> {
  await client.request('initialize', {
    clientInfo: { name: 'oh-my-claudecode', title: 'oh-my-claudecode', version: getRuntimePackageVersion() },
  });
  client.notify('initialized', {});

  const account = (await client.request('account/read', {})) as { account?: unknown; requiresOpenaiAuth?: unknown } | null | undefined;
  const signedOut = !account || account.account == null;
  // A custom model provider answers account null with requiresOpenaiAuth false: its model list is still valid.
  if (signedOut && account?.requiresOpenaiAuth !== false) {
    return { models: [], entitlement: 'unverified', reason: 'unauthorized', message: 'codex reports no signed-in account' };
  }

  const models: CodexModelEntry[] = [];
  let cursor: string | null = null;
  do {
    const page = readModelPage(await client.request('model/list', { cursor }));
    models.push(...page.models);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { models, entitlement: 'unverified' };
}

function readModelPage(value: unknown): { models: CodexModelEntry[]; nextCursor: string | null } {
  const page = value as { data?: unknown; nextCursor?: unknown } | null;
  if (!page || !Array.isArray(page.data)) throw new RpcError('model/list response has no data array');
  const models = page.data.map((entry): CodexModelEntry => {
    const item = entry as { model?: unknown; id?: unknown } | null;
    const slug = typeof item?.model === 'string' && item.model.trim() !== '' ? item.model : item?.id;
    if (typeof slug !== 'string' || slug.trim() === '') throw new RpcError('model/list entry has no model id');
    return { id: slug };
  });
  const nextCursor = typeof page.nextCursor === 'string' && page.nextCursor !== '' ? page.nextCursor : null;
  return { models, nextCursor };
}

function failed(error: unknown, timeoutMs: number): CodexModelDiscovery {
  const entitlement = 'unverified';
  if (error instanceof TimeoutError) {
    return { models: [], entitlement, reason: 'timeout', message: `codex app-server did not answer within ${timeoutMs} ms` };
  }
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    return {
      models: [{ id: BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel, hint: true }],
      entitlement,
      reason: 'not_installed',
      message: 'codex CLI not found on PATH',
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof RpcError && AUTH_ERROR.test(message)) {
    return { models: [], entitlement, reason: 'unauthorized', message };
  }
  return { models: [], entitlement, reason: 'error', message };
}

/** Ends the app-server: stdin closed, SIGTERM, SIGKILL after a grace period. Resolves once the process has exited. */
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

class AppServerClient {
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

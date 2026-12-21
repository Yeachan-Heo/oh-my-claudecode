/**
 * Provider command of effect_commit (OMC_EFFECT_PROVIDER_CMD). Each call starts the command once, writes one JSON request
 * to its stdin and reads one JSON value from its stdout:
 *   {"op":"accept","effect_id","binding"}  -> {"decision","receipt_id","projection"}
 *   {"op":"query","effect_id","binding"}   -> the same shape, or {"decision":"unknown"}
 * The request never goes into argv, and stderr is not read, so nothing from the provider reaches the model.
 */

import { spawn, type ChildProcess } from 'child_process';
import { isProcessAlive, killProcessTree } from '../../platform/process-utils.js';
import type { EffectDecision } from './types.js';

export const PROVIDER_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 64 * 1024;

export type ProviderFailure = 'spawn_failed' | 'timeout' | 'exit_code' | 'invalid_output';
export type ProviderCall = { ok: true; value: unknown } | { ok: false; failure: ProviderFailure };

/** The provider's answer to accept or query, once its shape is checked. */
export interface ProviderDecision {
  decision: EffectDecision;
  receipt_id: string;
  projection: Record<string, unknown>;
}

/**
 * Run the provider command with one request. A missing answer, a non-zero exit, a timeout or output that is not JSON is
 * a failure; the caller decides what a failure means for the effect.
 */
function signalTree(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

function treeAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

/**
 * The provider runs under a shell: on POSIX the shell is a process-group leader so killing only it would leave the
 * provider running. Terminate the whole tree and wait for it to be gone, escalating to SIGKILL, before returning.
 */
async function terminateProviderTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    await killProcessTree(pid, 'SIGKILL');
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        const done = (): void => {
          clearTimeout(timer);
          resolve();
        };
        child.once('close', done);
        child.once('exit', done);
      });
    }
    return;
  }
  const gone = (): boolean => !treeAlive(pid) && !isProcessAlive(pid);
  signalTree(pid, 'SIGTERM');
  if (await waitFor(gone, 500)) return;
  signalTree(pid, 'SIGKILL');
  await waitFor(gone, 2_000);
}

export function callProvider(command: string, request: unknown, timeoutMs: number = PROVIDER_TIMEOUT_MS): Promise<ProviderCall> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let outputOverflow = false;
    let stdout = '';
    const timer: { handle?: ReturnType<typeof setTimeout> } = {};
    const finish = (result: ProviderCall): void => {
      if (settled) return;
      settled = true;
      if (timer.handle) clearTimeout(timer.handle);
      resolve(result);
    };

    let child: ChildProcess;
    try {
      child = spawn(command, {
        shell: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch {
      finish({ ok: false, failure: 'spawn_failed' });
      return;
    }
    timer.handle = setTimeout(() => {
      timedOut = true;
      void terminateProviderTree(child).finally(() => finish({ ok: false, failure: 'timeout' }));
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (outputOverflow) return;
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT_CHARS) {
        outputOverflow = true;
        stdout = '';
      }
    });
    child.on('error', () => {
      if (!timedOut) finish({ ok: false, failure: 'spawn_failed' });
    });
    child.on('close', (code) => {
      if (timedOut) return;
      if (code !== 0) {
        finish({ ok: false, failure: 'exit_code' });
        return;
      }
      if (outputOverflow) {
        finish({ ok: false, failure: 'invalid_output' });
        return;
      }
      try {
        finish({ ok: true, value: JSON.parse(stdout) as unknown });
      } catch {
        finish({ ok: false, failure: 'invalid_output' });
      }
    });
    // A provider that exits before it reads its request closes stdin with EPIPE; the exit code decides the outcome.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(`${JSON.stringify(request)}\n`);
  });
}

/** What the provider declares about itself: its guarantees, and whether it can read back a decision. */
export interface ProviderDescription {
  guarantees: string[];
  readback: boolean;
}

/** Check the shape of a describe answer. */
export function readProviderDescription(value: unknown): ProviderDescription | undefined {
  if (!isRecord(value) || !Array.isArray(value.guarantees) || typeof value.readback !== 'boolean') return undefined;
  if (!value.guarantees.every((guarantee) => typeof guarantee === 'string')) return undefined;
  return { guarantees: value.guarantees as string[], readback: value.readback };
}

/** Check the shape of an accept or query answer. Anything else is not a decision. */
export function readProviderDecision(value: unknown): ProviderDecision | undefined {
  if (!isRecord(value)) return undefined;
  const { decision, receipt_id: receiptId, projection } = value;
  if (decision !== 'accepted' && decision !== 'rejected' && decision !== 'no_change') return undefined;
  if (typeof receiptId !== 'string' || receiptId === '' || receiptId.length > 200) return undefined;
  if (!isRecord(projection)) return undefined;
  return { decision, receipt_id: receiptId, projection };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

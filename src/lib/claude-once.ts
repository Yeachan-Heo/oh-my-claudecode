/**
 * One run of an external program with its stdin fed, its stdout and stderr collected, and a time limit. The caller picks the
 * program, the arguments and the environment; this module starts the child, writes the input and kills the child at the limit.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { killProcessTree } from '../platform/process-utils.js';

export interface ClaudeOnce {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  input: string;
  timeoutMs: number;
  /** With true the child starts its own process group (not on Windows), and the time limit kills that whole group. */
  ownGroup?: boolean;
  /** Called with the child right after it is started. */
  onSpawn?: (child: ChildProcess) => void;
}

export interface ClaudeOnceResult {
  /** Exit code, or null when the child was killed by a signal or the time limit was reached. */
  code: number | null;
  /** Signal that ended the child, or null. Null when timedOut is true: the child is not waited for after the kill. */
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Runs the program once. It resolves when the child closes, or at the time limit with timedOut true after SIGKILL, without
 * waiting for the close. It rejects when the child cannot be started. A child that exits before it reads its stdin is not an
 * error here: the exit code decides.
 */
export function runClaudeOnce(run: ClaudeOnce): Promise<ClaudeOnceResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let stdout = '';
    let stderr = '';
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      action();
    };
    const child = spawn(run.file, run.args, {
      cwd: run.cwd,
      env: run.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: run.ownGroup === true && process.platform !== 'win32',
    });
    // EMFILE and ENFILE make spawn skip the stdio streams and report the failure later as 'error', so the listeners come first
    // and the streams are read through `?.`.
    child.on('error', (error) => settle(() => reject(error)));
    child.on('close', (code, signal) => settle(() => resolve({ code, signal, timedOut: false, stdout, stderr })));
    run.onSpawn?.(child);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.stdin?.on('error', () => {
      // EPIPE when the child exits before it reads its input: the exit code decides the outcome.
    });
    timer = setTimeout(() => {
      if (run.ownGroup === true && child.pid !== undefined) void killProcessTree(child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
      settle(() => resolve({ code: null, signal: null, timedOut: true, stdout, stderr }));
    }, run.timeoutMs);
    child.stdin?.end(run.input);
  });
}

/**
 * Runs one program of the sandbox tools in a child process of the project. python and node read the program from stdin (`-`).
 * bash gets it as an argument (`-c`) and its stdin is closed: a command that reads stdin cannot take the rest of a program.
 * The child leads a process group of its own, so a timeout ends everything it started.
 */

import { spawn } from 'node:child_process';
import { killProcessTree } from '../../platform/process-utils.js';
import { toolProjectRoot } from '../../lib/worktree-paths.js';

export type SandboxLanguage = 'python' | 'node' | 'bash';

export const RUN_TIMEOUT_MS = 30_000;
// After a timeout, the run is answered this long later even when a process that left the group still holds the pipes open.
const KILL_GRACE_MS = 2_000;
// Each output stream keeps at most this many bytes in memory; a longer one is cut and marked.
const STREAM_MAX_BYTES = 4 * 1024 * 1024;

export interface RunResult {
  stdout: string;
  stderr: string;
  /** null when the process ended on a signal. */
  exitCode: number | null;
  timedOut: boolean;
  /** True when a stream was longer than STREAM_MAX_BYTES and was cut. */
  cut: boolean;
}

const INTERPRETERS: Record<SandboxLanguage, { command: string; args: string[]; codeInArgs: boolean }> = {
  python: { command: process.platform === 'win32' ? 'python' : 'python3', args: ['-'], codeInArgs: false },
  node: { command: process.execPath, args: ['-'], codeInArgs: false },
  bash: { command: 'bash', args: ['-c'], codeInArgs: true },
};

/**
 * Runs `code` in the project directory and resolves with its output, or rejects when the process cannot start. `extraEnv` is added
 * to the environment of the child.
 */
export function runProgram(language: SandboxLanguage, code: string, workingDirectory?: string, extraEnv: Record<string, string> = {}): Promise<RunResult> {
  const { command, args, codeInArgs } = INTERPRETERS[language];
  return new Promise((resolve, reject) => {
    const cwd = toolProjectRoot(workingDirectory);
    const env = { ...process.env, ...extraEnv };
    const child = spawn(command, codeInArgs ? [...args, code] : args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outSize = 0;
    let errSize = 0;
    let timedOut = false;
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;

    const answer = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        exitCode,
        timedOut,
        cut: outSize > STREAM_MAX_BYTES || errSize > STREAM_MAX_BYTES,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) void killProcessTree(child.pid, 'SIGKILL');
      grace = setTimeout(() => answer(null), KILL_GRACE_MS);
    }, RUN_TIMEOUT_MS);

    // Keeps the bytes that fit under the cap; the size counts every byte, so a cut is known.
    const keep = (chunks: Buffer[], size: number, chunk: Buffer): number => {
      const room = STREAM_MAX_BYTES - size;
      if (room > 0) chunks.push(chunk.subarray(0, room));
      return size + chunk.length;
    };
    child.stdout.on('data', (chunk: Buffer) => {
      outSize = keep(out, outSize, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errSize = keep(err, errSize, chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (exitCode) => answer(exitCode));
    // The program may exit before it reads its stdin; that write error is not a failure of the run.
    child.stdin.on('error', () => {});
    if (codeInArgs) child.stdin.end();
    else child.stdin.end(code);
  });
}

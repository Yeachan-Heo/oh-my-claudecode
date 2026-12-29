/**
 * Runs one program for an adapter of the feature panel, in a child process, and keeps everything it prints. A command can print
 * a value that it read from a user file, and the panel never shows one. So `runProgram` returns the exit status only, and the
 * adapters write their own fixed sentences with `failureText`.
 */

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getRuntimePackageRoot } from '../../../utils/package-dir.js';

const execFileAsync = promisify(execFile);
const RUN_TIMEOUT_MS = 120_000;
const RUN_MAX_OUTPUT_BYTES = 1024 * 1024;

/** A program and its arguments. */
export type Argv = readonly [string, ...string[]];

/** Where an adapter works: the project directory, the home directory, and the program that starts OMC. */
export interface Site {
  cwd: string;
  home: string;
  /** The words that start OMC, e.g. node and the package's bin file. The command words follow them. */
  omc: Argv;
}

/** The site at the moment of the call, because the project directory can change while the panel runs. */
export type SiteOf = () => Site;

/** The package's bin file. Resolved on use, because importing the installer module reads its package.json. */
export function omcBinPath(): string {
  return join(getRuntimePackageRoot(), 'bin', 'oh-my-claudecode.js');
}

export const defaultSite: SiteOf = () => ({ cwd: process.cwd(), home: homedir(), omc: [process.execPath, omcBinPath()] });

export type RunOutcome =
  | { status: 'ok' }
  | { status: 'failed'; code?: number }
  | { status: 'timeout' }
  | { status: 'unstarted' };

export interface RunOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}

/** Runs `argv` and waits for it to end. Its output is captured and dropped. */
export async function runProgram(argv: Argv, options: RunOptions): Promise<RunOutcome> {
  const [program, ...args] = argv;
  try {
    await execFileAsync(program, args, {
      env: options.env,
      cwd: options.cwd,
      windowsHide: true,
      timeout: options.timeoutMs ?? RUN_TIMEOUT_MS,
      maxBuffer: RUN_MAX_OUTPUT_BYTES,
    });
    return { status: 'ok' };
  } catch (error) {
    return outcomeOf(error);
  }
}

// The error of execFile: a timeout kills the child, a start failure has a string code such as ENOENT, and a non-zero exit has a number.
function outcomeOf(error: unknown): RunOutcome {
  const { code, killed } = error as { code?: unknown; killed?: unknown };
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { status: 'failed' };
  if (killed === true) return { status: 'timeout' };
  if (typeof code === 'number') return { status: 'failed', code };
  if (typeof code === 'string') return { status: 'unstarted' };
  return { status: 'failed' };
}

/** The fixed sentence for a run that did not succeed. `command` is the command the user can run, in backticks. */
export function failureText(outcome: Exclude<RunOutcome, { status: 'ok' }>, command: string): string {
  switch (outcome.status) {
    case 'failed':
      return outcome.code === undefined
        ? `\`${command}\` failed. Run it in a terminal to see why.`
        : `\`${command}\` failed (exit ${outcome.code}). Run it in a terminal to see why.`;
    case 'timeout':
      return `\`${command}\` did not finish in time.`;
    case 'unstarted':
      return `\`${command}\` could not start.`;
  }
}

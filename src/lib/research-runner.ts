/**
 * One persistent Python interpreter per research run, for research_exec. The code runs outside the python_repl sandbox
 * with the project root as working directory, and keeps its namespace until the run ends, the time limit kills the
 * process, or the server stops. Protocol: one JSON line per request and per reply (scripts/research_runner.py).
 */

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync } from 'fs';
import * as path from 'path';
import { createInterface } from 'readline';
import { fileURLToPath } from 'url';

export interface RunnerError {
  name: string;
  message: string;
  traceback: string;
}

export interface RunnerReply {
  id: number;
  success: boolean;
  stdout: string;
  stderr: string;
  error: RunnerError | null;
}

/** The code ran past its time limit. The process has been killed. */
export class ResearchRunnerTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`the code ran longer than ${timeoutMs / 1000} seconds`);
    this.name = 'ResearchRunnerTimeoutError';
  }
}

/**
 * The reply of the code passed the size limit. The process has been killed, so its state is lost. The reply arrives as
 * one line, so the limit is checked while the line is received, before the server buffers all of it.
 */
export class ResearchRunnerOutputError extends Error {
  constructor(readonly limitBytes: number) {
    super(
      `the output of the code passed ${limitBytes / (1024 * 1024)} MiB and the interpreter was stopped, so its state is lost`,
    );
    this.name = 'ResearchRunnerOutputError';
  }
}

/** No Python interpreter could be started. */
export class ResearchRunnerStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResearchRunnerStartError';
  }
}

interface Pending {
  resolve: (reply: RunnerReply) => void;
  reject: (error: Error) => void;
}

interface Runner {
  child: ChildProcessWithoutNullStreams;
  nextId: number;
  pending: Map<number, Pending>;
  stderrTail: string;
  /** Bytes of the reply line being received, without its newline. */
  lineBytes: number;
  /** Why the interpreter is being stopped. Set once; the calls waiting on it are rejected with it after the exit. */
  stopReason: Error | null;
}

const STDERR_TAIL_CHARS = 2000;
// A reply above this size stops the interpreter. The runner keeps TEXT_MAX_CHARS (262144) characters of each text of a reply,
// so a reply of four texts stays far below it.
const REPLY_MAX_BYTES = 16 * 1024 * 1024;
const runners = new Map<string, Runner>();
let exitHookInstalled = false;

/**
 * Path of scripts/research_runner.py. The package root is two levels above this module in src/lib and dist/lib, and one
 * level above the bridge/ bundle, so both places are tried.
 */
export function getResearchRunnerScriptPath(): string {
  let moduleDir: string;
  try {
    moduleDir = path.dirname(fileURLToPath(import.meta.url));
  } catch {
    // CJS bundle: __dirname is the bridge/ directory itself
    moduleDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  }
  const packageCopy = path.join(path.resolve(moduleDir, '..', '..'), 'scripts', 'research_runner.py');
  if (existsSync(packageCopy)) return packageCopy;
  return path.join(moduleDir, '..', 'scripts', 'research_runner.py');
}

/**
 * The project's .venv interpreter when it exists. Otherwise `python` from PATH on Windows, where the python.org install
 * has python.exe and python3 is often a Store stub, and `python3` elsewhere.
 */
export function resolveResearchPython(projectRoot: string): string {
  const windows = process.platform === 'win32';
  const venvPython = windows
    ? path.join(projectRoot, '.venv', 'Scripts', 'python.exe')
    : path.join(projectRoot, '.venv', 'bin', 'python');
  if (existsSync(venvPython)) return venvPython;
  return windows ? 'python' : 'python3';
}

function detach(runner: Runner): void {
  for (const [id, candidate] of runners) {
    if (candidate === runner) runners.delete(id);
  }
}

function failRunner(runner: Runner, error: Error): void {
  detach(runner);
  for (const pending of runner.pending.values()) pending.reject(error);
  runner.pending.clear();
}

/**
 * Kills the interpreter and every process it started. The interpreter is spawned detached, so it leads its own process
 * group, which is signalled on Unix (spawned detached there). On Windows taskkill /T takes the tree. Callers use this before the exit event, so
 * the pid is still the interpreter's own and cannot have been reused.
 */
function killRunnerTree(child: ChildProcessWithoutNullStreams): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
      return;
    } catch {
      // taskkill failed: the tree is gone, or taskkill is missing. The interpreter itself is killed below.
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // no process group: the interpreter itself is killed below
    }
  }
  child.kill('SIGKILL');
}

function startFailure(error: NodeJS.ErrnoException, python: string): Error {
  if (error.code === 'ENOENT') {
    return new ResearchRunnerStartError(
      `no Python interpreter (${python}): create .venv in the project root or install Python on PATH (python3, or python on Windows)`,
    );
  }
  return error;
}

function onLine(runner: Runner, line: string): void {
  // A stopped interpreter settles its calls only at its exit event. A line that arrives later, such as the partial line
  // readline flushes when stdout ends, must not decide them.
  if (runner.stopReason !== null) return;
  let reply: RunnerReply;
  try {
    reply = JSON.parse(line) as RunnerReply;
  } catch {
    // Stopped like a reply over the limit: the calls are settled at the exit, so the old interpreter is gone first.
    void terminate(runner, new Error('research runner sent a line that is not JSON'));
    return;
  }
  const pending = runner.pending.get(reply.id);
  if (pending === undefined) return; // the reply of a request that has timed out
  runner.pending.delete(reply.id);
  pending.resolve(reply);
}

/** Counts the bytes of the reply line being received. A line over the limit stops the interpreter at once. */
function countReplyBytes(runner: Runner, chunk: Buffer): void {
  if (runner.stopReason !== null) return; // the interpreter is already being stopped
  let start = 0;
  for (;;) {
    const newline = chunk.indexOf(0x0a, start);
    runner.lineBytes += (newline < 0 ? chunk.length : newline) - start;
    if (runner.lineBytes > REPLY_MAX_BYTES) {
      void terminate(runner, new ResearchRunnerOutputError(REPLY_MAX_BYTES));
      return;
    }
    if (newline < 0) return;
    runner.lineBytes = 0;
    start = newline + 1;
  }
}

function startRunner(projectRoot: string): Runner {
  const python = resolveResearchPython(projectRoot);
  const child = spawn(python, [getResearchRunnerScriptPath()], {
    cwd: projectRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // On Unix the interpreter leads its own process group, so killRunnerTree also ends the processes that the code starts.
    // On Windows detached would give it a console of its own, and windowsHide would not apply; taskkill /T ends the tree.
    detached: process.platform !== 'win32',
  });
  const runner: Runner = { child, nextId: 1, pending: new Map(), stderrTail: '', lineBytes: 0, stopReason: null };
  child.stderr.setEncoding('utf-8');
  child.stderr.on('data', (chunk: string) => {
    runner.stderrTail = (runner.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
  });
  child.stdout.on('data', (chunk: Buffer) => countReplyBytes(runner, chunk));
  createInterface({ input: child.stdout }).on('line', (line) => onLine(runner, line));
  // After a stop the exit event settles the calls. A process that never started has no exit event, but then the stop
  // has already failed the calls (see terminate).
  child.on('error', (error: NodeJS.ErrnoException) => {
    if (runner.stopReason === null) failRunner(runner, startFailure(error, python));
  });
  // A broken request pipe leaves the interpreter running, so it is stopped like on any other stop.
  child.stdin.on('error', (error) => {
    if (runner.stopReason === null) void terminate(runner, error);
  });
  child.on('exit', (code, signal) =>
    failRunner(
      runner,
      runner.stopReason ??
        new Error(`research runner exited (code ${code}, signal ${signal}): ${runner.stderrTail.trim()}`),
    ),
  );
  return runner;
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // The in-process server exits without its shutdown handler: kill the interpreters on the way out.
  process.once('exit', () => {
    for (const runner of runners.values()) killRunnerTree(runner.child);
  });
}

/**
 * Run `code` in the interpreter of the run, starting it on first use. Rejects with ResearchRunnerTimeoutError when the
 * code runs past `timeoutMs`; the process is killed in that case and the next call starts a new interpreter.
 */
export function executeInResearchRunner(
  researchSessionID: string,
  projectRoot: string,
  code: string,
  timeoutMs: number,
): Promise<RunnerReply> {
  let runner = runners.get(researchSessionID);
  if (runner === undefined) {
    runner = startRunner(projectRoot);
    runners.set(researchSessionID, runner);
    installExitHook();
  }
  const active = runner;
  const id = active.nextId++;
  return new Promise<RunnerReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      // A stopping interpreter already decides this call at its exit, with the reason of the stop.
      if (active.stopReason !== null) return;
      active.pending.delete(id);
      // Rejects once the killed process has exited, so the caller never sees a process that is still alive.
      void terminate(active, stoppedError(researchSessionID)).finally(() =>
        reject(new ResearchRunnerTimeoutError(timeoutMs)),
      );
    }, timeoutMs);
    active.pending.set(id, {
      resolve: (reply) => {
        clearTimeout(timer);
        resolve(reply);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    active.child.stdin.write(`${JSON.stringify({ id, code })}\n`);
  });
}

function stoppedError(researchSessionID: string): Error {
  return new Error(`research runner of run ${researchSessionID} was stopped`);
}

/**
 * Kill the interpreter and wait until it has exited. The calls waiting on it are rejected with `reason` by the exit
 * event, so no caller sees a failure while the old process is still alive.
 */
async function terminate(runner: Runner, reason: Error): Promise<void> {
  detach(runner);
  const stop = runner.stopReason ?? reason;
  runner.stopReason = stop;
  const { child } = runner;
  // A process that never started (no pid: the interpreter was not found) has no exit event to wait for.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    failRunner(runner, stop);
    return;
  }
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  killRunnerTree(child);
  await exited;
}

/** Stop the interpreter of a run and wait until the process has exited. */
export async function stopResearchRunner(researchSessionID: string): Promise<void> {
  const runner = runners.get(researchSessionID);
  if (runner === undefined) return;
  await terminate(runner, stoppedError(researchSessionID));
}

/** Stop every interpreter. Used when the server closes. */
export async function stopAllResearchRunners(): Promise<void> {
  await Promise.all([...runners.keys()].map((id) => stopResearchRunner(id)));
}

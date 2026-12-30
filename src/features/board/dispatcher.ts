/**
 * `omc board run` - runs the pending board tasks one at a time, each in a headless ralph session, then checks the task
 * with its verify command. One USD budget covers the whole run. A run is started by hand: it asks first, or needs `--yes`.
 *
 * The task list and the verify commands are read once, at the start. A session cannot change what runs.
 * A running task keeps its lease, renewed by the dispatcher. A task whose dispatcher died goes to the next run once the
 * lease has run out. A session that cannot renew its lease is killed and the task is left unfinished.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';
import {
  afkFeedbackCommands,
  prepareRalphSkill,
  ralphAfkArgv,
  RALPH_AFK_FEEDBACK_ENV,
  RALPH_AFK_SESSION_COMMANDS,
  runFeedbackCommand,
} from '../../cli/commands/ralph.js';
import { claudeCmdInvocation, parseSessionTimeoutMs } from '../../cli/commands/ralph-loop.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { killProcessTree } from '../../platform/process-utils.js';
import { withProcessIdentityFileLock } from '../../team/process-identity-lock.js';
import type { TeamTaskV2 } from '../../team/types.js';
import { openBoard, type Board, type BoardLease } from './store.js';

/** The name the dispatcher claims tasks under. */
const WORKER = 'dispatcher';
/** How often the lease of a running task is renewed. The store's lease is hours long. */
const RENEW_EVERY_MS = 5 * 60 * 1000;
/** Less budget than this left means no further session starts. */
const MIN_SESSION_USD = 0.000001;
/** Headroom for the stdout of one session, as in `omc ralph loop`. */
const SESSION_MAX_STDOUT_BYTES = 64 * 1024 * 1024;
/** How long a session's stdout may stay open after the session has exited. */
const STDOUT_GRACE_MS = 5 * 1000;
/** Signals that stop a run: the session is killed, its task released, and the run exits with 128 plus the signal number. */
const STOP_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;
/** The git rules ralph's read-only set grants. A session gets these and the verify rule, nothing else from that list. */
const READONLY_GIT_RULE = /^Bash\(git (status|log|diff|rev-parse|show|merge-base)\)$/;
/** The session time bound `omc ralph loop` reads; the dispatcher honours the same variable. */
const SESSION_TIMEOUT_ENV = 'OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS';

export interface BoardRunOptions {
  cwd: string;
  /** The budget for the whole run, in USD. Must be positive. */
  maxUsd: number;
  /** Start without asking. Required when there is no terminal. */
  yes: boolean;
  /** Stdin and stdout are a terminal. */
  interactive: boolean;
  /** Asks the question and resolves true on yes. Called only when `yes` is not set. */
  confirm: (question: string) => Promise<boolean>;
  /** The claude binary the sessions start. */
  bin?: string;
  /** How often a running task's lease is renewed. */
  renewEveryMs?: number;
  print?: (line: string) => void;
  warn?: (line: string) => void;
}

interface RunEnv {
  print: (line: string) => void;
  warn: (line: string) => void;
  bin: string;
  renewEveryMs: number;
  timeoutMs: number | undefined;
}

/** A task as the run reads it at the start. Its verify command is already checked by the loop gate. */
interface SnapshotTask {
  id: string;
  subject: string;
  description: string;
  status: string;
  verify: string | undefined;
  /** The commands run after the session. Empty when the task has no verify command. */
  commands: string[];
}

interface RunState {
  remaining: number;
  interrupted?: NodeJS.Signals;
  active?: RunningSession;
}

interface RunContext extends RunEnv {
  cwd: string;
  board: Board;
  state: RunState;
}

/** A run stops here: the exit code and the reason printed. */
interface Stop {
  exitCode: number;
  error: string;
}

interface SessionRun {
  stdout: string;
  failure?: string;
}

interface RunningSession {
  done: Promise<SessionRun>;
  kill(reason: string): void;
}

/** Control characters become spaces, so text from a task never carries terminal codes onto the screen. */
// eslint-disable-next-line no-control-regex -- the control characters are what this removes
export function terminalText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

/** A positive budget in USD from the command line, or null. */
export function parseMaxUsd(raw: string): number | null {
  const text = raw.trim();
  if (!/^(\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const value = Number(text);
  return value > 0 ? value : null;
}

/** The numbers of the task files in the board folder, in order. An absent folder holds no tasks. */
export async function listBoardTaskIds(cwd: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(join(getOmcRoot(cwd), 'state', 'board', 'tasks'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const ids: string[] = [];
  for (const name of names) {
    const match = /^task-(\d+)\.json$/.exec(name);
    if (match) ids.push(match[1]);
  }
  return ids.sort((a, b) => Number(a) - Number(b));
}

/** Runs the board once. Returns the exit code: 0 when the run ends normally, 1 on a refusal or a lost lease, 128 plus the signal. */
export async function runBoardDispatcher(options: BoardRunOptions): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const warn = options.warn ?? ((line: string) => console.error(line));
  if (!Number.isFinite(options.maxUsd) || options.maxUsd <= 0) {
    warn('omc board run: refused: the budget must be a positive number of USD');
    return 1;
  }
  if (!options.yes && !options.interactive) {
    warn('omc board run: refused: there is no terminal to ask on; pass --yes to run without asking');
    return 1;
  }
  const timeoutMs = parseSessionTimeoutMs(process.env[SESSION_TIMEOUT_ENV]);
  if (timeoutMs === null) {
    warn(`omc board run: refused: ${SESSION_TIMEOUT_ENV} must be a whole number of seconds`);
    return 1;
  }
  const env: RunEnv = {
    print,
    warn,
    bin: options.bin ?? 'claude',
    renewEveryMs: options.renewEveryMs ?? RENEW_EVERY_MS,
    timeoutMs,
  };
  const lockPath = join(getOmcRoot(options.cwd), 'state', 'board', 'locks', 'dispatcher.lock');
  let entered = false;
  try {
    // A zero wait: a second dispatcher on the same board is refused at once, not queued.
    return await withProcessIdentityFileLock(lockPath, () => {
      entered = true;
      return dispatch(options, env);
    }, 0);
  } catch (error) {
    if (!entered && errorMessage(error) === 'process_identity_lock_timeout') {
      warn('omc board run: refused: another dispatcher is running on this board');
      return 1;
    }
    throw error;
  }
}

async function dispatch(options: BoardRunOptions, env: RunEnv): Promise<number> {
  const board = openBoard(options.cwd);
  const { tasks, refused } = await readSnapshot(options.cwd, board);
  if (refused.length > 0) {
    for (const line of refused) env.warn(`omc board run: refused: ${terminalText(line)}`);
    return 1;
  }
  if (tasks.length === 0) {
    env.print('omc board run: no tasks on this board');
    return 0;
  }
  env.print(`omc board run: budget $${options.maxUsd}, ${tasks.length} task(s):`);
  for (const task of tasks) {
    env.print(`  ${task.id}  ${task.status}  ${terminalText(task.subject)}`);
    env.print(`      verify: ${task.verify ?? '(none: finished as submitted, not verified)'}`);
  }
  if (tasks.some((task) => task.verify !== undefined)) {
    env.print('verify runs after each session, in the same checkout: it runs the code the session may have changed.');
  }
  if (!options.yes && !(await options.confirm('Run these tasks with this budget? [y/N] '))) {
    env.warn('omc board run: not started');
    return 1;
  }
  prepareRalphSkill(options.cwd);
  const ctx: RunContext = { ...env, cwd: options.cwd, board, state: { remaining: options.maxUsd } };
  const exitCode = await runLoop(ctx, tasks);
  env.print(`omc board run: budget left $${ctx.state.remaining.toFixed(6)}`);
  return exitCode;
}

/** Every task on the board, with its verify command read once and checked by the loop gate. */
async function readSnapshot(cwd: string, board: Board): Promise<{ tasks: SnapshotTask[]; refused: string[] }> {
  const tasks: SnapshotTask[] = [];
  const refused: string[] = [];
  for (const id of await listBoardTaskIds(cwd)) {
    const task = await board.getTask(id);
    if (!task) continue;
    const raw = task.metadata?.verify;
    if (raw !== undefined && typeof raw !== 'string') {
      refused.push(`task ${id}: the verify command is not text`);
      continue;
    }
    const verify = typeof raw === 'string' ? raw : undefined;
    const commands = verify === undefined ? [] : afkFeedbackCommands([verify]);
    if (verify !== undefined && commands.length === 0) {
      refused.push(`task ${id}: the verify command is not accepted by the loop gate: ${verify}`);
      continue;
    }
    tasks.push({ id, subject: task.subject, description: task.description, status: task.status, verify, commands });
  }
  return { tasks, refused };
}

async function runLoop(ctx: RunContext, tasks: SnapshotTask[]): Promise<number> {
  const attempted = new Set<string>();
  const stopWatching = watchStopSignals(ctx.state);
  try {
    for (;;) {
      const signal = ctx.state.interrupted;
      if (signal !== undefined) {
        ctx.warn(`omc board run: stopped by ${signal}`);
        return 128 + osConstants.signals[signal];
      }
      if (ctx.state.remaining < MIN_SESSION_USD) {
        ctx.print('omc board run: budget used up');
        return 0;
      }
      const next = await nextRunnable(ctx.board, tasks, attempted);
      if (next === undefined) {
        ctx.print('omc board run: no task left to run');
        return 0;
      }
      // One attempt per task in a run: a failed task waits for the next run.
      attempted.add(next.id);
      const stop = await runTask(ctx, next);
      if (stop !== undefined) {
        ctx.warn(`omc board run: ${stop.error}`);
        return stop.exitCode;
      }
    }
  } finally {
    stopWatching();
  }
}

/**
 * The first task, in order, that is pending or whose claim lease has run out, and whose dependencies are completed.
 * A task that was blocked in the starting snapshot stays out of this run, even when a retry makes it pending meanwhile.
 */
async function nextRunnable(board: Board, tasks: SnapshotTask[], attempted: Set<string>): Promise<SnapshotTask | undefined> {
  for (const task of tasks) {
    if (attempted.has(task.id) || task.status === 'blocked') continue;
    const current = await board.getTask(task.id);
    if (!current || !isOpenForRun(current)) continue;
    let ready = true;
    for (const dependency of current.depends_on ?? []) {
      if ((await board.getTask(dependency))?.status !== 'completed') {
        ready = false;
        break;
      }
    }
    if (ready) return task;
  }
  return undefined;
}

function isOpenForRun(task: TeamTaskV2): boolean {
  if (task.status === 'pending') return true;
  if (task.status !== 'in_progress') return false;
  const leasedUntil = Date.parse(task.claim?.leased_until ?? '');
  return !Number.isFinite(leasedUntil) || leasedUntil <= Date.now();
}

async function runTask(ctx: RunContext, task: SnapshotTask): Promise<Stop | undefined> {
  const claim = await ctx.board.claim(task.id, WORKER);
  if (!claim.ok) {
    ctx.print(`task ${task.id} not taken: ${claim.error}`);
    return undefined;
  }
  const lease: BoardLease = { worker: WORKER, token: claim.claimToken };
  const signalBeforeSession = ctx.state.interrupted;
  if (signalBeforeSession !== undefined) return stopForSignal(ctx, task, lease, signalBeforeSession);

  const sessionBudget = ctx.state.remaining;
  const sessionId = randomUUID();
  ctx.print(`task ${task.id} started: ${terminalText(task.subject)} (session ${sessionId}, budget $${sessionBudget.toFixed(6)})`);
  const { run, lost } = await runSession(ctx, task, lease, sessionId, sessionBudget);
  ctx.state.remaining = Math.max(0, ctx.state.remaining - (sessionCostUsd(run.stdout) ?? sessionBudget));
  if (lost !== undefined) {
    // The session is already killed. The task is not finished: its claim is not ours any more, or the lease cannot be renewed.
    await releaseHeld(ctx, task, lease);
    return { exitCode: 1, error: `lost the lease on task ${task.id} (${lost}); the session is stopped and the task is not finished` };
  }
  const signalAfterSession = ctx.state.interrupted;
  if (signalAfterSession !== undefined) return stopForSignal(ctx, task, lease, signalAfterSession);
  if (run.failure !== undefined) return failTask(ctx, task, lease, `session failed: ${run.failure}`);

  for (const command of task.commands) {
    const check = runFeedbackCommand(command, ctx.cwd);
    // The command blocks the loop, so a stop signal received meanwhile is handled only after two turns of the loop.
    await immediate();
    await immediate();
    const signalAfterVerify = ctx.state.interrupted;
    if (signalAfterVerify !== undefined) return stopForSignal(ctx, task, lease, signalAfterVerify);
    if (check.exitCode !== 0) return failTask(ctx, task, lease, `verify failed: ${command}`);
  }
  if (task.commands.length === 0) return finishTask(ctx, task, lease, 'submitted, not verified');
  return finishTask(ctx, task, lease, 'verified');
}

/** Runs one session and renews the task's lease until it ends. A failed renewal kills the session. */
async function runSession(
  ctx: RunContext,
  task: SnapshotTask,
  lease: BoardLease,
  sessionId: string,
  budgetUsd: number,
): Promise<{ run: SessionRun; lost?: string }> {
  const argv = [
    ...restrictSessionArgv(ralphAfkArgv(promptFor(task), [], sessionId), join(getOmcRoot(ctx.cwd), 'state', 'board')),
    '--output-format', 'json',
    '--max-budget-usd', budgetUsd.toFixed(6),
  ];
  const env: NodeJS.ProcessEnv = { ...process.env, [RALPH_AFK_FEEDBACK_ENV]: '[]', OMC_SESSION_ID: sessionId };
  const session = startSession(ctx.bin, argv, ctx.cwd, env, ctx.timeoutMs);
  ctx.state.active = session;
  const renewal: { lost?: string; pending?: Promise<void> } = {};
  const renew = async (): Promise<void> => {
    try {
      const result = await ctx.board.renew(task.id, lease);
      if (!result.ok) renewal.lost = result.error;
    } catch (error) {
      renewal.lost = errorMessage(error);
    }
    if (renewal.lost !== undefined) session.kill(`lease renewal failed: ${renewal.lost}`);
  };
  const timer = setInterval(() => {
    if (renewal.pending === undefined && renewal.lost === undefined) {
      renewal.pending = renew().finally(() => {
        renewal.pending = undefined;
      });
    }
  }, ctx.renewEveryMs);
  try {
    const run = await session.done;
    clearInterval(timer);
    await renewal.pending;
    return { run, lost: renewal.lost };
  } finally {
    clearInterval(timer);
    ctx.state.active = undefined;
  }
}

/**
 * A permission rule for every file under `dir`. Claude Code reads a leading `//` as an absolute path and matches Windows paths
 * in their POSIX form: a POSIX path already starts with `/`, while a drive path becomes `//c/...` (lowercase letter, no colon).
 * @internal Exported for testing.
 */
export function absoluteDirRule(tool: string, dir: string): string {
  const slashed = dir
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\//, '')
    .replace(/^([A-Za-z]):/, (_match, drive: string) => `/${drive.toLowerCase()}`);
  const rooted = slashed.startsWith('/') ? slashed : `/${slashed}`;
  return `${tool}(/${rooted.replace(/\/+$/, '')}/**)`;
}

/**
 * Pins the session's argv. The --allowedTools value becomes ralph's read-only git rules and its verify rule; the value ralphAfkArgv
 * builds also pre-approves gh posting and bare file tools. Settings come from the project and local layers only, even when
 * OMC_AFK_INCLUDE_USER_SETTINGS is set. The board folder cannot be edited or written. The project's and local permission rules
 * still decide what else a session may run.
 */
function restrictSessionArgv(argv: string[], boardDir: string): string[] {
  const toolsIdx = argv.indexOf('--allowedTools');
  if (toolsIdx === -1) throw new Error('the session argv has no --allowedTools');
  const readOnlyGit = argv[toolsIdx + 1].split(',').filter((rule) => READONLY_GIT_RULE.test(rule));
  argv[toolsIdx + 1] = [...readOnlyGit, ...RALPH_AFK_SESSION_COMMANDS].join(',');
  const sourcesIdx = argv.indexOf('--setting-sources');
  if (sourcesIdx === -1) throw new Error('the session argv has no --setting-sources');
  argv[sourcesIdx + 1] = 'project,local';
  argv.push('--disallowedTools', ['Edit', 'Write', 'MultiEdit'].map((tool) => absoluteDirRule(tool, boardDir)).join(','));
  return argv;
}

function promptFor(task: SnapshotTask): string {
  return task.description.trim() === '' ? task.subject : `${task.subject}\n\n${task.description}`;
}

/** The cost the session reports in its JSON result. Undefined when the output carries none, so the whole budget is spent. */
function sessionCostUsd(stdout: string): number | undefined {
  const text = stdout.trim();
  const lastLine = text.slice(text.lastIndexOf('\n') + 1);
  for (const candidate of [text, lastLine]) {
    try {
      const cost = (JSON.parse(candidate) as { total_cost_usd?: unknown } | null)?.total_cost_usd;
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) return cost;
    } catch {
      // Not JSON on its own: the last line may still be.
    }
  }
  return undefined;
}

async function finishTask(ctx: RunContext, task: SnapshotTask, lease: BoardLease, result: string): Promise<Stop | undefined> {
  const done = await ctx.board.done(task.id, lease, result);
  if (!done.ok) return { exitCode: 1, error: `could not finish task ${task.id}: ${done.error}` };
  ctx.print(`task ${task.id} finished: ${result}`);
  return undefined;
}

async function failTask(ctx: RunContext, task: SnapshotTask, lease: BoardLease, reason: string): Promise<Stop | undefined> {
  const failed = await ctx.board.fail(task.id, lease, reason);
  if (!failed.ok) return { exitCode: 1, error: `could not record the failed attempt on task ${task.id}: ${failed.error}` };
  ctx.print(`task ${task.id} failed (${reason}); it is ${failed.task.status} now`);
  return undefined;
}

async function stopForSignal(ctx: RunContext, task: SnapshotTask, lease: BoardLease, signal: NodeJS.Signals): Promise<Stop> {
  const released = await releaseHeld(ctx, task, lease);
  return {
    exitCode: 128 + osConstants.signals[signal],
    error: `stopped by ${signal}; task ${task.id} ${released ? 'released' : 'left for its lease to expire'}`,
  };
}

/** Hands the claim back. Returns false when the store refuses, for example because the claim is no longer ours. */
async function releaseHeld(ctx: RunContext, task: SnapshotTask, lease: BoardLease): Promise<boolean> {
  try {
    return (await ctx.board.release(task.id, lease)).ok;
  } catch {
    return false;
  }
}

function watchStopSignals(state: RunState): () => void {
  const listeners = STOP_SIGNALS.map((signal) => {
    const listener = (): void => {
      state.interrupted ??= signal;
      state.active?.kill(`stopped by ${signal}`);
    };
    process.on(signal, listener);
    return { signal, listener };
  });
  return () => {
    for (const { signal, listener } of listeners) process.removeListener(signal, listener);
  };
}

/**
 * Runs `claude` as its own process group, so the whole tree can be killed. The stdout is collected for the cost.
 * A failure is recorded once: a timeout, the stdout cap, a kill, a non-zero exit or a spawn error.
 */
function startSession(
  bin: string,
  args: string[],
  directory: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
): RunningSession {
  const onWindows = process.platform === 'win32' && bin === 'claude';
  const invocation = onWindows ? claudeCmdInvocation(args) : { file: bin, args, input: undefined };
  const child = spawn(invocation.file, invocation.args, {
    cwd: directory,
    env,
    detached: process.platform !== 'win32',
    stdio: [onWindows ? 'pipe' : 'ignore', 'pipe', 'inherit'],
    windowsVerbatimArguments: onWindows,
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  let failure: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const hasExited = (): boolean => child.exitCode !== null || child.signalCode !== null;
  // The pid is signalled only while the child has not exited: after that the kernel may hand the pid to another process.
  const stop = (reason: string): void => {
    if (hasExited()) return;
    failure ??= reason;
    if (child.pid !== undefined) void killProcessTree(child.pid, 'SIGKILL');
  };
  const done = new Promise<SessionRun>((resolve) => {
    let graceTimer: NodeJS.Timeout | undefined;
    const settle = (): void => {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      // A process of the session that kept stdout open is cut off here, so it cannot hold the run.
      child.stdout?.destroy();
      resolve({ stdout: Buffer.concat(chunks).toString('utf8'), ...(failure === undefined ? {} : { failure }) });
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => stop(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s (${SESSION_TIMEOUT_ENV})`), timeoutMs);
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > SESSION_MAX_STDOUT_BYTES) {
        stop(`${bin} wrote more than ${SESSION_MAX_STDOUT_BYTES / (1024 * 1024)} MiB to stdout`);
        return;
      }
      chunks.push(chunk);
    });
    if (child.stdin) {
      // A child that exits before it reads the prompt closes stdin with EPIPE; its exit status reports the failure.
      child.stdin.on('error', () => undefined);
      child.stdin.end(invocation.input);
    }
    child.on('error', (error: Error) => {
      failure ??= `could not start ${bin}: ${error.message}`;
      settle();
    });
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (failure === undefined && code !== 0) failure = `${bin} exited with ${code ?? `signal ${signal}`}`;
      // Kill the rest of the session's process group. Its id stays taken while a member lives, so the signal cannot reach another group.
      if (process.platform !== 'win32' && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The group has no member left.
        }
      }
      // 'close' waits for stdout to end, and a child of the session can keep it open: settle after a grace period.
      graceTimer = setTimeout(settle, STDOUT_GRACE_MS);
    });
    child.on('close', settle);
  });
  return { done, kill: stop };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The PR watch daemon: every cycle reads the watched PRs, turns the reads into events and stores them as pending.
 * Delivery is not here: the hooks and the wake script claim the pending events (store.ts claimPending).
 */

import { execFile, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveDaemonModulePath } from '../../utils/daemon-module-path.js';
import { createBudgetGate, parseRateLimit, type BudgetGate } from './budget.js';
import { commentsEvents, fetchPrComments, isGapExceeded, newestUpdate } from './comments.js';
import { fetchPrFacts, runGh, type GhRunner } from './gh.js';
import { listRecords, mutateRecord, prWatchRoot, type PrWatchRecord } from './store.js';
import { transitionPr } from './transitions.js';

export interface PrWatchConfig {
  readonly cycleMs: number;
  readonly limit: number;
  readonly budgetReserve: number;
}

/** State the loop keeps between cycles (the rotating window and the error backoff). */
export interface DaemonState {
  offset: number;
  errors: number;
  budget?: BudgetGate;
}

export interface PrWatchCycleContext {
  readonly root: string;
  readonly config: PrWatchConfig;
  readonly runGh: GhRunner;
  readonly headOf: (cwd: string) => Promise<string | undefined>;
  readonly nowMs: () => number;
  readonly log: (entry: Record<string, unknown>) => void;
}

export interface CycleReport {
  readonly polled: number;
  readonly skipped?: 'budget';
}

const MAX_BACKOFF_MS = 5 * 60_000;
const PID_FILE = 'daemon.pid';
const LOG_FILE = 'daemon.log';
const DAEMON_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'SYSTEMROOT',
  'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'OMC_HOME',
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR',
  'OMC_PR_WATCH', 'OMC_PR_WATCH_LIMIT', 'OMC_PR_WATCH_BUDGET_RESERVE', 'OMC_PR_WATCH_CYCLE_MS', 'OMC_PR_WATCH_WAKE_MAX_MS',
] as const;

/** Environment of the detached daemon: the allowlist only, so no other secret reaches it. */
export function createPrWatchDaemonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = {};
  for (const key of DAEMON_ENV_ALLOWLIST) {
    if (env[key] !== undefined) copy[key] = env[key];
  }
  return copy;
}

/** The switch: the watch is off unless OMC_PR_WATCH is exactly 1. */
export function prWatchEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_PR_WATCH === '1';
}

function intSetting(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got ${JSON.stringify(raw)}`);
  }
  return value;
}

export function readPrWatchConfig(env: NodeJS.ProcessEnv): PrWatchConfig {
  return {
    cycleMs: intSetting(env, 'OMC_PR_WATCH_CYCLE_MS', 60_000, 50, 3_600_000),
    limit: intSetting(env, 'OMC_PR_WATCH_LIMIT', 30, 1, 500),
    budgetReserve: intSetting(env, 'OMC_PR_WATCH_BUDGET_RESERVE', 200, 0, 1_000_000),
  };
}

/** Longest a wake hook waits before it exits with 0. The host allows a Stop hook 3600 s, so the default stays under it. */
export function readWakeMaxMs(env: NodeJS.ProcessEnv): number {
  return intSetting(env, 'OMC_PR_WATCH_WAKE_MAX_MS', 55 * 60_000, 1_000, 3_600_000);
}

export function createDaemonState(): DaemonState {
  return { offset: 0, errors: 0 };
}

/** The records this cycle reads: all of them, or a window of `limit` that moves on each cycle. */
function selectWindow(records: PrWatchRecord[], limit: number, state: DaemonState): PrWatchRecord[] {
  if (records.length <= limit) {
    state.offset = 0;
    return records;
  }
  const start = state.offset % records.length;
  const picked: PrWatchRecord[] = [];
  for (let i = 0; i < limit; i += 1) picked.push(records[(start + i) % records.length]);
  state.offset = (start + limit) % records.length;
  return picked;
}

async function pollRecord(ctx: PrWatchCycleContext, record: PrWatchRecord): Promise<void> {
  const facts = await fetchPrFacts(record.url, ctx.runGh, record.binding.cwd);
  const localHead = await ctx.headOf(record.binding.cwd);
  const comments = facts.state === 'OPEN'
    ? await fetchPrComments(record.owner, record.repo, record.number, record.commentCursor, ctx.runGh, record.binding.cwd)
    : [];
  mutateRecord(record.owner, record.repo, record.number, (locked) => {
    const nowMs = ctx.nowMs();
    const { events, memory } = transitionPr(locked.number, locked, facts, { nowMs, localHead });
    if (facts.state === 'OPEN') {
      const gapExceeded = isGapExceeded(locked.lastPollMs, nowMs, ctx.config.cycleMs);
      events.push(...commentsEvents({ number: locked.number, comments, postedKeys: new Set(locked.postedCommentIds), gapExceeded }));
      locked.commentCursor = newestUpdate(comments) ?? locked.commentCursor;
    }
    locked.pending.push(...events);
    Object.assign(locked, memory);
    locked.lastPollMs = nowMs;
  }, ctx.root);
}

/** One pass over the watched PRs. A PR that fails to read is logged and skipped; the next cycle tries it again. */
export async function runPrWatchCycle(ctx: PrWatchCycleContext, state: DaemonState): Promise<CycleReport> {
  const rate = await ctx.runGh(['api', 'rate_limit'], { cwd: ctx.root });
  if (rate.code !== 0) throw new Error(`gh api rate_limit failed: ${rate.stderr.trim()}`);
  state.budget ??= createBudgetGate(ctx.config.budgetReserve);
  const decision = state.budget.observe(parseRateLimit(rate.stdout));
  if (decision.event) ctx.log({ event: decision.event });
  if (decision.skip) return { polled: 0, skipped: 'budget' };

  const open = listRecords(ctx.root).filter((record) => record.lastState !== 'MERGED' && record.lastState !== 'CLOSED');
  const window = selectWindow(open, ctx.config.limit, state);
  for (const record of window) {
    try {
      await pollRecord(ctx, record);
    } catch (error) {
      ctx.log({ event: 'poll_failed', pr: record.url, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { polled: window.length };
}

function gitHead(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }, (error, stdout) => {
      resolve(error ? undefined : stdout.trim() || undefined);
    });
  });
}

function appendDaemonLog(root: string, entry: Record<string, unknown>): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  appendFileSync(join(root, LOG_FILE), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}

/** The loop of the detached process: a cycle every cycleMs, and after an error an exponential wait up to 5 minutes. */
export async function runDaemonLoop(root: string, env: NodeJS.ProcessEnv): Promise<void> {
  const config = readPrWatchConfig(env);
  const state = createDaemonState();
  const ctx: PrWatchCycleContext = {
    root,
    config,
    runGh,
    headOf: gitHead,
    nowMs: () => Date.now(),
    log: (entry) => appendDaemonLog(root, entry),
  };
  for (;;) {
    let delay = config.cycleMs;
    try {
      await runPrWatchCycle(ctx, state);
      state.errors = 0;
    } catch (error) {
      state.errors += 1;
      delay = Math.min(config.cycleMs * 2 ** state.errors, MAX_BACKOFF_MS);
      ctx.log({ event: 'cycle_failed', error: error instanceof Error ? error.message : String(error), retryMs: delay });
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

/** Entry point of the detached process: the root and the environment are the ones it was started with. */
export function runDaemonProcess(): Promise<void> {
  return runDaemonLoop(prWatchRoot(), process.env);
}

function pidOf(root: string): number | undefined {
  const file = join(root, PID_FILE);
  if (!existsSync(file)) return undefined;
  const pid = Number(readFileSync(file, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface DaemonStatus {
  readonly running: boolean;
  readonly pid?: number;
}

export function prWatchDaemonStatus(root: string = prWatchRoot()): DaemonStatus {
  const pid = pidOf(root);
  if (pid === undefined || !isAlive(pid)) return { running: false };
  return { running: true, pid };
}

export interface DaemonResult {
  readonly success: boolean;
  readonly message: string;
  readonly pid?: number;
}

/**
 * Starts the detached daemon. The child imports the compiled module (modulePath), so the default is the dist/ file
 * next to this one; tests pass the dist path explicitly.
 */
export function startPrWatchDaemon(root: string, env: NodeJS.ProcessEnv, options: { modulePath?: string } = {}): DaemonResult {
  if (prWatchDaemonStatus(root).running) return { success: false, message: 'pr-watch daemon is already running' };
  readPrWatchConfig(env);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const modulePath = options.modulePath ?? resolveDaemonModulePath(fileURLToPath(import.meta.url), ['features', 'pr-watch', 'daemon.js']);
  const script = `import(${JSON.stringify(pathToFileURL(modulePath).href)})`
    + '.then((m) => m.runDaemonProcess()).catch((error) => { console.error(error); process.exit(1); });';
  const child = spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: 'ignore',
    cwd: root,
    env: createPrWatchDaemonEnv(env),
  });
  child.unref();
  if (child.pid === undefined) return { success: false, message: 'pr-watch daemon did not start' };
  writeFileSync(join(root, PID_FILE), String(child.pid), { mode: 0o600 });
  return { success: true, message: `pr-watch daemon started (pid ${child.pid})`, pid: child.pid };
}

export function stopPrWatchDaemon(root: string = prWatchRoot()): DaemonResult {
  const pid = pidOf(root);
  if (pid === undefined || !isAlive(pid)) {
    if (existsSync(join(root, PID_FILE))) unlinkSync(join(root, PID_FILE));
    return { success: false, message: 'pr-watch daemon is not running' };
  }
  process.kill(pid, 'SIGTERM');
  unlinkSync(join(root, PID_FILE));
  return { success: true, message: `pr-watch daemon stopped (pid ${pid})`, pid };
}

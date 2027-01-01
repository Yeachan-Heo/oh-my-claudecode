/**
 * The PR watch daemon: every cycle reads the watched PRs, turns the reads into events and stores them as pending.
 * Delivery is not here: the hooks and the wake script claim the pending events (store.ts claimPending).
 */

import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveDaemonModulePath } from '../../utils/daemon-module-path.js';
import { childEnv } from '../../utils/windows-search.js';
import { createBudgetGate, parseRateLimit, type BudgetGate } from './budget.js';
import { commentsEvents, fetchPrComments, isGapExceeded, type CommentRead } from './comments.js';
import { fetchPrFacts, runGh, type GhRunner } from './gh.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { acquireFileLockSync, releaseFileLockSync } from '../../lib/file-lock.js';
import {
  loadsInChild,
  nextDaemonCode,
  RUNNING_VERSION,
  rejectDaemonCode,
  watchSuccessor,
  type DaemonCode,
} from '../../lib/daemon-code.js';
import { listRecords, mutateRecord, prWatchRoot, type PrKey, type PrWatchRecord } from './store.js';
import { transitionPr } from './transitions.js';

export interface PrWatchConfig {
  readonly cycleMs: number;
  readonly limit: number;
  readonly budgetReserve: number;
}

/** State the loop keeps between cycles: the rotating window, the error backoff and one budget gate per GitHub host. */
export interface DaemonState {
  offset: number;
  errors: number;
  budgets: Record<string, BudgetGate>;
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
/** The format of startToken in daemon.pid: 2 is the token read in the fixed zone and language. A record without it predates that. */
const START_TOKEN_FORMAT = 2;
const PID_FILE = 'daemon.pid';
const START_LOCK_FILE = 'daemon.lock';
const LOG_FILE = 'daemon.log';
/** Comment and review keys kept per PR. Reviews are read whole each cycle, so this must exceed a PR's review count. */
const SEEN_KEYS_KEEP = 2000;
const DAEMON_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'SYSTEMROOT',
  'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'OMC_HOME', 'OMC_DAEMON_HANDOFF',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR',
  'OMC_PR_WATCH', 'OMC_PR_WATCH_LIMIT', 'OMC_PR_WATCH_BUDGET_RESERVE', 'OMC_PR_WATCH_CYCLE_MS', 'OMC_PR_WATCH_WAKE_MAX_MS',
] as const;

/**
 * Environment of the detached daemon: the allowlist only, so no other secret reaches it. Passed through childEnv(), which
 * keeps the Windows exe-search guard (NoDefaultCurrentDirectoryInExePath) in the child, since gh runs in the watched repo.
 */
export function createPrWatchDaemonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = {};
  for (const key of DAEMON_ENV_ALLOWLIST) {
    if (env[key] !== undefined) copy[key] = env[key];
  }
  return childEnv(copy);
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

/**
 * Longest a wake hook waits before it exits with 0. The value is capped at 3600 s and the default, 55 minutes, stays under the cap.
 * hooks/hooks.json declares a 43200 s timeout for the wake hook, so the wait ends before the host ends the hook.
 */
export function readWakeMaxMs(env: NodeJS.ProcessEnv): number {
  return intSetting(env, 'OMC_PR_WATCH_WAKE_MAX_MS', 55 * 60_000, 1_000, 3_600_000);
}

export function createDaemonState(): DaemonState {
  return { offset: 0, errors: 0, budgets: {} };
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
  const key: PrKey = { host: record.host, owner: record.owner, repo: record.repo, number: record.number };
  // A clone removed after the watch began cannot be the gh cwd. The PR URL is complete, so gh runs in the state root and no HEAD is read.
  const cloneMissing = !existsSync(record.binding.cwd);
  const cwd = cloneMissing ? ctx.root : record.binding.cwd;
  const facts = await fetchPrFacts(record.url, ctx.runGh, cwd);
  const localHead = cloneMissing ? undefined : await ctx.headOf(cwd);
  const read: CommentRead | undefined = facts.state === 'OPEN'
    ? await fetchPrComments(key, record.commentCursors, ctx.runGh, cwd)
    : undefined;
  mutateRecord(key, (locked) => {
    const nowMs = ctx.nowMs();
    const { events, memory } = transitionPr(locked.number, locked, facts, { nowMs, localHead });
    // Written before the comment state below: a later copy of the whole record would undo the cursors and keys set there.
    Object.assign(locked, memory);
    if (read) {
      const gapExceeded = isGapExceeded(locked.lastPollMs, nowMs, ctx.config.cycleMs);
      const handled = new Set([...locked.postedCommentIds, ...locked.seenCommentKeys]);
      events.push(...commentsEvents({ number: locked.number, comments: read.comments, postedKeys: handled, gapExceeded }));
      locked.commentCursors = read.cursors;
      // Keys of this read go last and are all kept: reviews are read whole each time, so a dropped one would be delivered again.
      const readKeys = new Set(read.comments.map((comment) => comment.key));
      locked.seenCommentKeys = [...locked.seenCommentKeys.filter((seen) => !readKeys.has(seen)), ...readKeys]
        .slice(-Math.max(SEEN_KEYS_KEEP, readKeys.size));
    }
    locked.pending.push(...events);
    locked.lastPollMs = nowMs;
  }, ctx.root);
}

/** One pass over the watched PRs. A PR that fails to read is logged and skipped; the next cycle tries it again. */
export async function runPrWatchCycle(ctx: PrWatchCycleContext, state: DaemonState): Promise<CycleReport> {
  const open = listRecords(ctx.root).filter((record) => record.lastState !== 'MERGED' && record.lastState !== 'CLOSED');
  const blocked = new Set<string>();
  for (const host of new Set(open.map((record) => record.host))) {
    const rate = await ctx.runGh(['api', '--hostname', host, 'rate_limit'], { cwd: ctx.root });
    if (rate.code !== 0) {
      // A GitHub Enterprise host may have its rate_limit endpoint disabled: then there is no budget to enforce for it.
      if (host === 'github.com') throw new Error(`gh api rate_limit failed: ${rate.stderr.trim()}`);
      continue;
    }
    const gate = (state.budgets[host] ??= createBudgetGate(ctx.config.budgetReserve));
    const decision = gate.observe(parseRateLimit(rate.stdout));
    if (decision.event) ctx.log({ event: decision.event, host });
    if (decision.skip) blocked.add(host);
  }
  const eligible = open.filter((record) => !blocked.has(record.host));
  if (open.length > 0 && eligible.length === 0) return { polled: 0, skipped: 'budget' };

  const window = selectWindow(eligible, ctx.config.limit, state);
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
    if (await handOffToNewerCode(root, env)) return;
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

/** The daemon module of an installed OMC root, the file the start path imports from dist/. */
function daemonModulePath(root: string): string {
  return join(root, 'dist', 'features', 'pr-watch', 'daemon.js');
}

/**
 * Hands the watch to newer installed code when OMC_DAEMON_HANDOFF=1 announces it. Returns true when this process must stop:
 * its successor is up, or someone stopped the successor on purpose. A failing check is logged and the loop goes on.
 */
export async function handOffToNewerCode(root: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const next = nextDaemonCode();
  if (next === null) return false;
  try {
    return await handOff(root, env, next);
  } catch (error) {
    appendDaemonLog(root, { event: 'handoff_failed', version: next.version, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * Starts the successor from the newer code while the start lock is held, so no second start runs meanwhile. The successor's
 * PID and version replace this process's record while the successor is watched. A successor that fails, or whose record
 * cannot be written, is stopped; this process gets its record back, the version is not taken again for now, and the loop
 * goes on. If this process cannot get its own record back, it exits, so no daemon runs without a record. The pending events
 * live in the PR records and are not touched here.
 */
async function handOff(root: string, env: NodeJS.ProcessEnv, next: DaemonCode): Promise<boolean> {
  const modulePath = daemonModulePath(next.root);
  if (!(await loadsInChild(modulePath))) {
    appendDaemonLog(root, { event: 'handoff_skipped', version: next.version, reason: 'does not load' });
    rejectDaemonCode(next.version);
    return false;
  }
  const ownStartToken = processStartToken(process.pid);
  if (ownStartToken === undefined) {
    appendDaemonLog(root, { event: 'handoff_skipped', version: next.version, reason: 'own start time is unreadable' });
    return false;
  }
  const lock = acquireFileLockSync(join(root, START_LOCK_FILE));
  // A start is spawning a daemon now: the next pass checks again.
  if (lock === null) return false;
  let ownRecordLost = false;
  try {
    const child = launchDaemon(root, env, modulePath);
    const pid = child.pid;
    const startToken = pid === undefined ? undefined : processStartToken(pid);
    let recorded = false;
    let recordError: string | undefined;
    if (pid !== undefined && startToken !== undefined) {
      try {
        writePidRecord(root, { pid, startToken, version: next.version });
        recorded = true;
      } catch (error) {
        recordError = error instanceof Error ? error.message : String(error);
      }
    }
    if (recorded && (await watchSuccessor(child)) !== 'failed') {
      appendDaemonLog(root, { event: 'handoff_moved', from: RUNNING_VERSION, to: next.version, pid });
      return true;
    }
    // Without a record, or without a start time, the successor cannot be identified later, so it is not kept.
    if (!recorded) child.kill();
    rejectDaemonCode(next.version);
    try {
      writePidRecord(root, { pid: process.pid, startToken: ownStartToken, version: RUNNING_VERSION });
    } catch (error) {
      ownRecordLost = true;
      try {
        appendDaemonLog(root, { event: 'own_record_restore_failed', version: next.version, error: error instanceof Error ? error.message : String(error) });
      } catch {
        // The exit below still runs.
      }
    }
    if (!ownRecordLost) appendDaemonLog(root, { event: 'handoff_failed', version: next.version, ...(recordError === undefined ? {} : { error: recordError }) });
  } finally {
    releaseFileLockSync(lock);
  }
  // Exits only after the lock is released: process.exit skips the finally above, and the lock would stay until it went stale.
  if (ownRecordLost) process.exit(1);
  return false;
}

/** Entry point of the detached process: the root and the environment are the ones it was started with. */
export function runDaemonProcess(): Promise<void> {
  return runDaemonLoop(prWatchRoot(), process.env);
}

/**
 * The start time of a process, so a pid the OS later hands to another process is not taken for the daemon.
 * Linux reads /proc, Windows asks PowerShell, other systems ask ps. Undefined when it cannot be read.
 * ps prints the time in the zone and language of the reader, so it is read in a fixed one, unless `inCallerLocale` asks
 * for the reader's own (only to match a record written before the fixed zone). Linux and Windows read the same either way.
 */
export function processStartToken(pid: number, inCallerLocale = false): string | undefined {
  try {
    if (process.platform === 'linux') {
      // /proc/<pid>/stat: the command name sits in parentheses; after it, starttime is field 22 (index 19 from the state).
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || undefined;
    }
    const output = process.platform === 'win32'
      ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
      : execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 15_000,
        // lstart is printed in the caller's zone and language; a fixed one keeps the token equal between start and check.
        env: inCallerLocale ? undefined : { ...process.env, TZ: 'UTC', LC_ALL: 'C', LANG: 'C' },
      });
    return output.trim() || undefined;
  } catch {
    return undefined;
  }
}

interface PidRecord {
  readonly pid: number;
  readonly startToken: string;
  /** START_TOKEN_FORMAT, or undefined for a record written before the format was recorded. */
  readonly tokenFormat: number | undefined;
}

/** The pid file: the daemon's pid and its start time. A file in any other shape (an older bare pid) identifies no daemon. */
function readPidRecord(root: string): PidRecord | undefined {
  const file = join(root, PID_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; startToken?: unknown; tokenFormat?: unknown };
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 && typeof parsed.startToken === 'string') {
      return {
        pid: parsed.pid,
        startToken: parsed.startToken,
        tokenFormat: parsed.tokenFormat === START_TOKEN_FORMAT ? START_TOKEN_FORMAT : undefined,
      };
    }
  } catch {
    // Unreadable: no daemon can be identified from it.
  }
  return undefined;
}

/** Alive, and the same process that was started. Another user's process (EPERM) or a reused pid is not our daemon. */
function isOwnDaemon(record: PidRecord): boolean {
  try {
    process.kill(record.pid, 0);
  } catch {
    return false;
  }
  // A record without the format was written with the reader's own zone and language, so it is matched the same way.
  const token = processStartToken(record.pid, record.tokenFormat !== START_TOKEN_FORMAT);
  return token === record.startToken;
}

export interface DaemonStatus {
  readonly running: boolean;
  readonly pid?: number;
}

export function prWatchDaemonStatus(root: string = prWatchRoot()): DaemonStatus {
  const record = readPidRecord(root);
  if (!record || !isOwnDaemon(record)) return { running: false };
  return { running: true, pid: record.pid };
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
  readPrWatchConfig(env);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // The check, the spawn and the pid file are one step: a second start would orphan the daemon of the first.
  const lockPath = join(root, START_LOCK_FILE);
  const lock = acquireFileLockSync(lockPath);
  if (!lock) return { success: false, message: `pr-watch daemon is being started by another process (lock: ${lockPath})` };
  try {
    return spawnDaemon(root, env, options);
  } finally {
    releaseFileLockSync(lock);
  }
}

/** Starts the daemon module at `modulePath` as a detached process. A failed spawn is reported by the missing pid, not thrown. */
function launchDaemon(root: string, env: NodeJS.ProcessEnv, modulePath: string): ChildProcess {
  const script = `import(${JSON.stringify(pathToFileURL(modulePath).href)})`
    + '.then((m) => m.runDaemonProcess()).catch((error) => { console.error(error); process.exit(1); });';
  const child = spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: 'ignore',
    cwd: root,
    env: createPrWatchDaemonEnv(env),
  });
  // Without a listener a failed spawn would throw its 'error' event into the caller.
  child.on('error', () => {});
  child.unref();
  return child;
}

/** Writes the pid file atomically, so a status or stop read never sees half of it. */
function writePidRecord(root: string, record: { pid: number; startToken: string; version?: string }): void {
  atomicWriteFileSync(join(root, PID_FILE), JSON.stringify({ ...record, tokenFormat: START_TOKEN_FORMAT }));
}

function spawnDaemon(root: string, env: NodeJS.ProcessEnv, options: { modulePath?: string }): DaemonResult {
  if (prWatchDaemonStatus(root).running) return { success: false, message: 'pr-watch daemon is already running' };
  const modulePath = options.modulePath ?? resolveDaemonModulePath(fileURLToPath(import.meta.url), ['features', 'pr-watch', 'daemon.js']);
  const child = launchDaemon(root, env, modulePath);
  if (child.pid === undefined) return { success: false, message: 'pr-watch daemon did not start' };
  const startToken = processStartToken(child.pid);
  if (startToken === undefined) {
    child.kill();
    return { success: false, message: 'pr-watch daemon started, but its start time could not be read, so it cannot be identified later' };
  }
  // The version is recorded only while OMC_DAEMON_HANDOFF=1; the daemon runs this same code.
  const version = env.OMC_DAEMON_HANDOFF === '1' ? { version: RUNNING_VERSION } : {};
  writePidRecord(root, { pid: child.pid, startToken, ...version });
  return { success: true, message: `pr-watch daemon started (pid ${child.pid})`, pid: child.pid };
}

/**
 * Stops the daemon the pid file names. A start or a handoff holds the start lock while it spawns a daemon and writes the pid
 * file, so the stop is refused while that lock is held: otherwise it could stop the process the record still names, or remove
 * the record of a successor that was just written. The stop also runs under the lock so it never reads a half-written handoff.
 */
export function stopPrWatchDaemon(root: string = prWatchRoot()): DaemonResult {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const lockPath = join(root, START_LOCK_FILE);
  const lock = acquireFileLockSync(lockPath);
  if (!lock) return { success: false, message: `pr-watch daemon is being started or handed off by another process; try again (lock: ${lockPath})` };
  try {
    const record = readPidRecord(root);
    const file = join(root, PID_FILE);
    if (!record || !isOwnDaemon(record)) {
      if (existsSync(file)) unlinkSync(file);
      return { success: false, message: 'pr-watch daemon is not running' };
    }
    process.kill(record.pid, 'SIGTERM');
    unlinkSync(file);
    return { success: true, message: `pr-watch daemon stopped (pid ${record.pid})`, pid: record.pid };
  } finally {
    releaseFileLockSync(lock);
  }
}

import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { appendBoundedJsonl } from '../../lib/bounded-jsonl.js';
import { RUNNING_VERSION } from '../../lib/daemon-code.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getProcessStartIdentitySync, killProcessTreeSync } from '../../platform/process-utils.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { finishUnstartedRun, RUNS_KEEP, retainedRow, ruleRunsFile } from '../event-rules/run.js';
import type { RuleRow } from '../event-rules/types.js';
import { createWatcher, type WatchDeps, type WatchOptions } from './loop.js';
import { eventWatchDaemonFile, subscriptionStateFile } from './paths.js';
import { FatalWatchError } from './types.js';
import type { SubscriptionState } from './websocket.js';

const FOREGROUND_POLL_MS = 1000;
/** Waits for another `event-watch start` to finish writing its record. */
const START_LOCK_TIMEOUT_MS = 5000;
/** How long a stopped daemon may take to exit on Windows; past it the stop is reported as failed. */
const EXIT_WAIT_MS = 2000;
/** A rule session with no `done` row this long after its start is taken as lost with its watcher. */
export const RULE_SESSION_LIMIT_MS = 61 * 60_000;

export interface DaemonRecord {
  pid: number;
  startedAt: string;
  /** Start identity of the pid (getProcessStartIdentitySync); absent where the platform has none. */
  processStartIdentity?: string;
  /** omc version the daemon runs; recorded only while OMC_DAEMON_HANDOFF=1. */
  version?: string;
  /** 'only': the process runs the event rules alone (`--rules-only`); 'with-watch': it also runs the watchers. */
  rules?: 'only' | 'with-watch';
}

/** Starts a detached child from argv and returns its pid. */
export type SpawnFn = (argv: string[]) => number;

/** The detached daemon's stdout and stderr. */
export function eventWatchLogFile(): string {
  return getGlobalOmcStatePath('event-watch', 'event-watch.log');
}

function readDaemonRecord(): DaemonRecord | null {
  const file = eventWatchDaemonFile();
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DaemonRecord>;
    if (typeof parsed.pid !== 'number' || typeof parsed.startedAt !== 'string') return null;
    const record: DaemonRecord = { pid: parsed.pid, startedAt: parsed.startedAt };
    if (typeof parsed.processStartIdentity === 'string') record.processStartIdentity = parsed.processStartIdentity;
    if (typeof parsed.version === 'string') record.version = parsed.version;
    if (parsed.rules === 'only' || parsed.rules === 'with-watch') record.rules = parsed.rules;
    return record;
  } catch {
    return null;
  }
}

function writeDaemonRecord(record: DaemonRecord): void {
  mkdirSync(dirname(eventWatchDaemonFile()), { recursive: true });
  atomicWriteFileSync(eventWatchDaemonFile(), `${JSON.stringify(record, null, 2)}\n`);
  // A new run starts with no subscription states; the states of an earlier run are dropped.
  rmSync(subscriptionStateFile(), { force: true });
}

/** The websocket subscription states recorded by the running daemon, keyed by subscription name. */
export function subscriptionStates(): Record<string, SubscriptionState> {
  const file = subscriptionStateFile();
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as Record<string, SubscriptionState>;
  } catch {
    return {};
  }
}

/**
 * The record for a pid, with its start identity so a reused pid is never taken for the daemon. The version is recorded
 * only while OMC_DAEMON_HANDOFF=1, so a record without it marks a daemon that runs code from before the handoff existed.
 */
function recordFor(pid: number): DaemonRecord {
  const identity = getProcessStartIdentitySync(pid);
  return {
    pid,
    startedAt: new Date().toISOString(),
    ...(identity === null ? {} : { processStartIdentity: identity }),
    ...(process.env.OMC_DAEMON_HANDOFF === '1' ? { version: RUNNING_VERSION } : {}),
  };
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A record names the daemon only while its pid is alive and still has the recorded start identity. */
function isDaemonAlive(record: DaemonRecord): boolean {
  if (!isProcessAlive(record.pid)) return false;
  return record.processStartIdentity === undefined || getProcessStartIdentitySync(record.pid) === record.processStartIdentity;
}

/** The record of a live daemon, or null. A record whose process is gone or was replaced by another one is ignored. */
export function runningDaemon(): DaemonRecord | null {
  const record = readDaemonRecord();
  return record !== null && isDaemonAlive(record) ? record : null;
}

const defaultSpawn: SpawnFn = (argv) => {
  mkdirSync(dirname(eventWatchLogFile()), { recursive: true });
  const log = openSync(eventWatchLogFile(), 'a');
  try {
    const child = spawn(process.execPath, argv, {
      detached: true,
      stdio: ['ignore', log, log],
      env: process.env,
      windowsHide: true,
    });
    child.unref();
    if (child.pid === undefined) throw new Error('could not start the event-watch process');
    return child.pid;
  } finally {
    closeSync(log);
  }
};

/**
 * Starts the watcher in the background unless a live daemon exists. `fields` are added to the record of the new
 * process. The check and the spawn run under a lock, so two starts at once spawn one process.
 */
export function startBackground(
  argv: string[],
  spawnFn: SpawnFn = defaultSpawn,
  fields: Pick<DaemonRecord, 'rules'> = {},
): { status: 'started' | 'already-running'; pid: number } {
  mkdirSync(dirname(eventWatchDaemonFile()), { recursive: true });
  return withFileLockSync(
    lockPathFor(eventWatchDaemonFile()),
    (): { status: 'started' | 'already-running'; pid: number } => {
      const running = runningDaemon();
      if (running !== null) return { status: 'already-running', pid: running.pid };
      const pid = spawnFn(argv);
      writeDaemonRecord({ ...recordFor(pid), ...fields });
      return { status: 'started', pid };
    },
    { timeoutMs: START_LOCK_TIMEOUT_MS, retryDelayMs: 10 },
  );
}

/** The rows of rule-runs.jsonl in file order. A line that does not parse is skipped. */
export function readRuleRuns(file: string = ruleRunsFile()): RuleRow[] {
  if (!existsSync(file)) return [];
  const rows: RuleRow[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line) as RuleRow);
    } catch {
      // A torn or foreign line is not a run.
    }
  }
  return rows;
}

/** The reason a run with only a spawning row is reported with: claude may have started, and the run is not run again. */
const UNSTARTED_REASON = 'may not have started; it is not run again';

/** The `copying`, `spawning` and `started` rows at or after `sinceMs` that have no `done` row, in file order. */
function openRuleRuns(sinceMs: number): Extract<RuleRow, { type: 'copying' | 'spawning' | 'started' }>[] {
  const open = new Map<string, Extract<RuleRow, { type: 'copying' | 'spawning' | 'started' }>>();
  for (const row of readRuleRuns()) {
    if (row.type === 'copying' || row.type === 'spawning' || row.type === 'started') {
      if (Date.parse(row.at) >= sinceMs) open.set(row.run, row);
    } else if (row.type === 'done') {
      open.delete(row.run);
    }
  }
  return [...open.values()];
}

/**
 * True while a rule session has no `done` row and has not yet passed RULE_SESSION_LIMIT_MS. A session counts from its first
 * row (`copying`, `spawning` or `started`), so a copy in progress blocks as a running session does. A row left open by a
 * watcher that crashed counts until the limit passes, as it does for the watcher that takes it over.
 */
export function ruleSessionRunning(): boolean {
  const now = Date.now();
  return openRuleRuns(0).some((row) => now - Date.parse(row.at) < RULE_SESSION_LIMIT_MS);
}

/** The local day of a time, the key run.ts counts the day's starts by. */
function localDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/**
 * Writes a `done` row with reason `stopped` for each rule session of the watcher that has none. The rows are kept as run.ts
 * keeps them, so a copy in progress keeps its trace. A failed write is reported with the run it was for.
 */
function stopOpenRuleRuns(sinceMs: number): void {
  const now = Date.now();
  const day = localDay(now);
  const at = new Date(now).toISOString();
  const retain = (value: unknown): boolean => retainedRow(value as RuleRow, day);
  let run = '';
  try {
    for (const row of openRuleRuns(sinceMs)) {
      run = row.run;
      // claude may have started for a spawning row, and then the run is not run again: it is reported failed.
      if (row.type === 'spawning') {
        finishUnstartedRun(row, UNSTARTED_REASON, now);
        continue;
      }
      // A started row has claude running; a copy alone has not started it.
      const spawned = row.type === 'started';
      appendBoundedJsonl(ruleRunsFile(), { type: 'done', at, run, ok: false, reason: 'stopped', spawned }, { keep: RUNS_KEEP, retain });
    }
  } catch (error) {
    const what = run === '' ? 'the rule runs' : `rule run ${run}`;
    throw new Error(`could not write the stop of ${what} to ${ruleRunsFile()}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A small sleep the synchronous stop can wait in. */
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/** Waits up to `ms` for the process to exit; true when it has. */
function exitedWithin(pid: number, ms: number): boolean {
  const deadline = Date.now() + ms;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) return false;
    Atomics.wait(SLEEP_CELL, 0, 0, 50);
  }
  return true;
}

/**
 * SIGTERM to the live daemon and removal of its record. On Windows SIGTERM ends the process at once, without its
 * close(), so its process tree is killed here, the kill is checked, and its open rule sessions get their `done` rows.
 * Throws when a Windows daemon is still alive after the kill: its record stays, so the next stop tries again.
 */
export function stopBackground(): 'stopped' | 'not-running' {
  const record = readDaemonRecord();
  if (record === null) return 'not-running';
  if (!isDaemonAlive(record)) {
    rmSync(eventWatchDaemonFile(), { force: true });
    return 'not-running';
  }
  if (process.platform !== 'win32') {
    process.kill(record.pid, 'SIGTERM');
    rmSync(eventWatchDaemonFile(), { force: true });
    return 'stopped';
  }
  killProcessTreeSync(record.pid, 'SIGKILL');
  if (!exitedWithin(record.pid, EXIT_WAIT_MS)) {
    throw new Error(`event-watch did not stop: pid ${record.pid} is still running; its record is kept`);
  }
  rmSync(eventWatchDaemonFile(), { force: true });
  try {
    stopOpenRuleRuns(Date.parse(record.startedAt));
  } catch (error) {
    // The daemon is gone and its record removed: only its rule rows are left open for the next watcher to close.
    throw new Error(`event-watch has stopped (pid ${record.pid}), but ${error instanceof Error ? error.message : String(error)}`);
  }
  return 'stopped';
}

/**
 * Runs the watcher in this process until SIGINT or SIGTERM. A fatal collector
 * error (for example gh not logged in) ends the run with exit code 1.
 */
export async function runForeground(options: WatchOptions, deps: WatchDeps = {}): Promise<number> {
  const existing = runningDaemon();
  if (existing !== null && existing.pid !== process.pid) {
    console.error('event-watch is already running');
    return 1;
  }
  writeDaemonRecord({ ...recordFor(process.pid), rules: options.rulesOnly === true ? 'only' : 'with-watch' });
  const watcher = createWatcher(options, deps);
  // The signal handlers are set before the first tick and stay until close() ends: a stop during the first tick waits
  // for that tick, and a second signal during close() does not end the process.
  let stopping = false;
  let failure: unknown = null;
  let resolveStop: () => void = () => undefined;
  const stop = new Promise<void>((resolve) => {
    resolveStop = (): void => resolve();
  });
  const requestStop = (): void => {
    stopping = true;
    resolveStop();
  };
  const tick = (): Promise<void> =>
    watcher.tick().catch((error: unknown) => {
      failure = error;
      requestStop();
    });
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  try {
    await Promise.race([tick(), stop]);
    if (!stopping) {
      await new Promise<void>((resolve) => {
        let busy = false;
        const timer = setInterval(() => {
          if (busy) return;
          busy = true;
          void tick().finally(() => {
            busy = false;
          });
        }, FOREGROUND_POLL_MS);
        void stop.then(() => {
          clearInterval(timer);
          resolve();
        });
      });
    }
    if (failure !== null) throw failure;
    return 0;
  } catch (error) {
    if (error instanceof FatalWatchError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  } finally {
    await watcher.close();
    process.off('SIGINT', requestStop);
    process.off('SIGTERM', requestStop);
    if (readDaemonRecord()?.pid === process.pid) rmSync(eventWatchDaemonFile(), { force: true });
  }
}

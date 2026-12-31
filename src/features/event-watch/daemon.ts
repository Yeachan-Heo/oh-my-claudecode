import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { RUNNING_VERSION } from '../../lib/daemon-code.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getProcessStartIdentitySync, killProcessTreeSync } from '../../platform/process-utils.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import {
  createJournal,
  openRuns,
  RUN_OPEN_LIMIT_MS,
  type RuleRow,
  type RuleRun,
  ruleRunsFile,
  type RunEnd,
  settleRun,
} from '../event-rules/journal.js';
import { ruleNotice } from '../event-rules/notice.js';
import { createWatcher, type WatchDeps, type WatchOptions } from './loop.js';
import { eventWatchDaemonFile, subscriptionStateFile } from './paths.js';
import { FatalWatchError } from './types.js';
import type { SubscriptionState } from './websocket.js';

const FOREGROUND_POLL_MS = 1000;
/** Waits for another `event-watch start` to finish writing its record. */
const START_LOCK_TIMEOUT_MS = 5000;
/** How long a stopped daemon may take to exit on Windows; past it the stop is reported as failed. */
const EXIT_WAIT_MS = 2000;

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

/** Where the rule journal reports a write it cannot make: the watcher's stderr, which the event-watch log keeps. */
const journalLog = (line: string): void => console.error(line);

/**
 * True while a rule session is open and its last row is younger than RUN_OPEN_LIMIT_MS. A session counts from its first row
 * (`copying`, `spawning` or `started`), so a copy in progress blocks as a running session does. A session left open by a
 * watcher that crashed counts until the limit passes, as it does for the watcher that takes it over.
 */
export function ruleSessionRunning(): boolean {
  const now = Date.now();
  return openRuns(createJournal({ log: journalLog }).read()).some((run) => now - run.lastAt < RUN_OPEN_LIMIT_MS);
}

/**
 * Closes the rule runs of a watcher that was killed on Windows, where its own close() does not run. Each run of that watcher
 * gets the outcome settleRun gives a dead watcher, and its row is written before its notice. Throws when the rows are not
 * written; the next watcher then settles the runs as it finds them.
 */
function settleStoppedRuns(pid: number): void {
  const now = Date.now();
  const journal = createJournal({ log: journalLog });
  const settled: { run: RuleRun; end: RunEnd; reason: string }[] = [];
  try {
    const rows: RuleRow[] = [];
    for (const run of openRuns(journal.read())) {
      if (run.watcher?.pid !== pid) continue;
      // Both the watcher and claude are reported dead, so no settlement asks for a kill.
      const settlement = settleRun(run, 'dead', () => 'dead', now);
      if (settlement.kind !== 'end') continue;
      rows.push({ type: 'done', at: new Date(now).toISOString(), run: run.run, end: settlement.end, reason: settlement.reason });
      settled.push({ run, end: settlement.end, reason: settlement.reason });
    }
    journal.write(rows);
    if (!journal.flush()) throw new Error('its rows are still pending');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`event-watch has stopped (pid ${pid}), but could not write the stop of the rule runs to ${ruleRunsFile()}: ${detail}`);
  }
  for (const { run, end, reason } of settled) {
    if (end === 'unknown') void ruleNotice(`Rule ${run.rule} failed for ${run.subject}: ${reason}. Details: omc event-rules runs`);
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
  settleStoppedRuns(record.pid);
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

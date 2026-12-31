import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { RUNNING_VERSION } from '../../lib/daemon-code.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { ruleRunsFile } from '../event-rules/run.js';
import { createWatcher, type WatchDeps, type WatchOptions } from './loop.js';
import { eventWatchDaemonFile, subscriptionStateFile } from './paths.js';
import { FatalWatchError } from './types.js';
import type { SubscriptionState } from './websocket.js';

const FOREGROUND_POLL_MS = 1000;
/** Waits for another `event-watch start` to finish writing its record. */
const START_LOCK_TIMEOUT_MS = 5000;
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

/** One row of rule-runs.jsonl. `started` and `done` pair up by `run`; `truncated` marks events a read could not hold. */
export type RuleRunRow =
  | { type: 'started'; at: string; run: string; rule: string; title: string; sessionId: string; cwd: string; worktree: string | null }
  | { type: 'done'; at: string; run: string; ok: boolean; costUsd?: number; reason: string | null }
  | { type: 'failed'; at: string; run?: string; rule: string; key: string; reason: string }
  | { type: 'truncated'; at: string; repo: string; kind: string };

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
export function readRuleRuns(file: string = ruleRunsFile()): RuleRunRow[] {
  if (!existsSync(file)) return [];
  const rows: RuleRunRow[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line) as RuleRunRow);
    } catch {
      // A torn or foreign line is not a run.
    }
  }
  return rows;
}

/** True while a rule session has started and has no `done` row, and has not yet passed RULE_SESSION_LIMIT_MS. */
export function ruleSessionRunning(nowMs: number = Date.now()): boolean {
  const started = new Map<string, number>();
  for (const row of readRuleRuns()) {
    if (row.type === 'started') started.set(row.run, Date.parse(row.at));
    else if (row.type === 'done') started.delete(row.run);
  }
  return [...started.values()].some((startedMs) => nowMs - startedMs < RULE_SESSION_LIMIT_MS);
}

/** SIGTERM to the live daemon and removal of its record. */
export function stopBackground(): 'stopped' | 'not-running' {
  const record = readDaemonRecord();
  if (record === null) return 'not-running';
  const alive = isDaemonAlive(record);
  if (alive) process.kill(record.pid, 'SIGTERM');
  rmSync(eventWatchDaemonFile(), { force: true });
  return alive ? 'stopped' : 'not-running';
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
  try {
    await watcher.tick();
    let failure: unknown = null;
    await new Promise<void>((resolve) => {
      let busy = false;
      const finish = (): void => {
        clearInterval(timer);
        process.off('SIGINT', finish);
        process.off('SIGTERM', finish);
        resolve();
      };
      const timer = setInterval(() => {
        if (busy) return;
        busy = true;
        watcher
          .tick()
          .catch((error: unknown) => {
            failure = error;
            finish();
          })
          .finally(() => {
            busy = false;
          });
      }, FOREGROUND_POLL_MS);
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
    });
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
    if (readDaemonRecord()?.pid === process.pid) rmSync(eventWatchDaemonFile(), { force: true });
  }
}

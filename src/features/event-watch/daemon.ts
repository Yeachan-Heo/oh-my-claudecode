import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { createWatcher, type WatchDeps, type WatchOptions } from './loop.js';
import { eventWatchDaemonFile } from './paths.js';
import { FatalWatchError } from './types.js';

const FOREGROUND_POLL_MS = 1000;

export interface DaemonRecord {
  pid: number;
  startedAt: string;
}

/** Starts a detached child from argv and returns its pid. */
export type SpawnFn = (argv: string[]) => number;

function readDaemonRecord(): DaemonRecord | null {
  const file = eventWatchDaemonFile();
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DaemonRecord>;
    return typeof parsed.pid === 'number' && typeof parsed.startedAt === 'string'
      ? { pid: parsed.pid, startedAt: parsed.startedAt }
      : null;
  } catch {
    return null;
  }
}

function writeDaemonRecord(record: DaemonRecord): void {
  mkdirSync(dirname(eventWatchDaemonFile()), { recursive: true });
  atomicWriteFileSync(eventWatchDaemonFile(), `${JSON.stringify(record, null, 2)}\n`);
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The record of a live daemon, or null. A record whose process is gone is ignored. */
export function runningDaemon(): DaemonRecord | null {
  const record = readDaemonRecord();
  return record !== null && isProcessAlive(record.pid) ? record : null;
}

const defaultSpawn: SpawnFn = (argv) => {
  const child = spawn(process.execPath, argv, { detached: true, stdio: 'ignore', env: process.env, windowsHide: true });
  child.unref();
  if (child.pid === undefined) throw new Error('could not start the event-watch process');
  return child.pid;
};

/** Starts the watcher in the background unless a live daemon exists. */
export function startBackground(argv: string[], spawnFn: SpawnFn = defaultSpawn): { status: 'started' | 'already-running'; pid: number } {
  const running = runningDaemon();
  if (running !== null) return { status: 'already-running', pid: running.pid };
  const pid = spawnFn(argv);
  writeDaemonRecord({ pid, startedAt: new Date().toISOString() });
  return { status: 'started', pid };
}

/** SIGTERM to the live daemon and removal of its record. */
export function stopBackground(): 'stopped' | 'not-running' {
  const record = readDaemonRecord();
  if (record === null) return 'not-running';
  const alive = isProcessAlive(record.pid);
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
  writeDaemonRecord({ pid: process.pid, startedAt: new Date().toISOString() });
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

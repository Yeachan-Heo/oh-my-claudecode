import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import {
  loadsInChild,
  nextDaemonCode,
  RUNNING_VERSION,
  rejectDaemonCode,
  SERVICE_RESTART_EXIT,
  serviceUpdate,
  watchSuccessor,
} from '../../lib/daemon-code.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { discardGithubHandoff, saveGithubHandoff } from './github.js';
import { createWatcher, type Watcher, type WatchDeps, type WatchOptions } from './loop.js';
import { eventWatchDaemonFile, subscriptionStateFile } from './paths.js';
import { discardStatusHandoff, saveStatusHandoff } from './statuspage.js';
import { FatalWatchError } from './types.js';
import type { SubscriptionState } from './websocket.js';

const FOREGROUND_POLL_MS = 1000;
/** A background process checks for newer installed code at most this often. */
const CODE_CHECK_MS = 30_000;
/** Set on the background process by spawnDetached; runForeground reads it once and removes it from the environment. */
const DETACHED_ENV = 'OMC_DAEMON_DETACHED';
/** Set on a handoff successor by handOff; runForeground reads it once. A successor keeps the subscription states its predecessor left. */
const SUCCESSOR_ENV = 'OMC_DAEMON_SUCCESSOR';
/** Service variables a detached process must not inherit: it would take itself for a service run. */
const SERVICE_ENV = ['OMC_SERVICE', 'OMC_SERVICE_NAME', 'OMC_SERVICE_LAUNCHER'] as const;

export interface DaemonRecord {
  pid: number;
  startedAt: string;
  /** Start identity of the pid (getProcessStartIdentitySync); absent where the platform has none. */
  processStartIdentity?: string;
  /** omc version the daemon runs; recorded only while OMC_DAEMON_HANDOFF=1. */
  version?: string;
}

/** Starts a detached child from argv and returns its pid. */
export type SpawnFn = (argv: string[]) => number;

/** The observer of this process. It is closed while a handoff moves the watch to newer code, then reopened or left closed. */
interface Observer {
  watcher: Watcher;
  open: boolean;
  /** Set when this run ends: a stop signal, or a successor that took over. No successor starts after it is set. */
  stopping: boolean;
}

/** The detached daemon's stdout and stderr. */
export function eventWatchLogFile(): string {
  return getGlobalOmcStatePath('event-watch', 'event-watch.log');
}

/** When the last stop was requested; a handoff that judges its successor at that time knows the stop was for it. */
function stopMarkerFile(): string {
  return getGlobalOmcStatePath('event-watch', 'stopped-at.json');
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
    return record;
  } catch {
    return null;
  }
}

function writeDaemonRecord(record: DaemonRecord): void {
  mkdirSync(dirname(eventWatchDaemonFile()), { recursive: true });
  atomicWriteFileSync(eventWatchDaemonFile(), `${JSON.stringify(record, null, 2)}\n`);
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

/**
 * Starts `argv` detached with its output appended to the event-watch log. The environment marks the process as the
 * background daemon, the only one that moves to newer installed code. A successor is marked too, so it keeps the
 * subscription states of its predecessor.
 */
function spawnDetached(argv: string[], successor: boolean): ChildProcess {
  mkdirSync(dirname(eventWatchLogFile()), { recursive: true });
  const log = openSync(eventWatchLogFile(), 'a');
  const env: NodeJS.ProcessEnv = { ...process.env, [DETACHED_ENV]: '1' };
  if (successor) env[SUCCESSOR_ENV] = '1';
  for (const name of SERVICE_ENV) delete env[name];
  try {
    const child = spawn(process.execPath, argv, {
      detached: true,
      stdio: ['ignore', log, log],
      env,
      windowsHide: true,
    });
    child.unref();
    return child;
  } finally {
    closeSync(log);
  }
}

const defaultSpawn: SpawnFn = (argv) => {
  const pid = spawnDetached(argv, false).pid;
  if (pid === undefined) throw new Error('could not start the event-watch process');
  return pid;
};

/** Starts the watcher in the background unless a live daemon exists. */
export function startBackground(argv: string[], spawnFn: SpawnFn = defaultSpawn): { status: 'started' | 'already-running'; pid: number } {
  const running = runningDaemon();
  if (running !== null) return { status: 'already-running', pid: running.pid };
  // A new daemon starts with no subscription states; the states of an earlier run are dropped.
  rmSync(subscriptionStateFile(), { force: true });
  const pid = spawnFn(argv);
  writeDaemonRecord(recordFor(pid));
  return { status: 'started', pid };
}

/**
 * SIGTERM to the live daemon and removal of its record. The stop time is written first: a handoff that judges its
 * successor may see that successor end with an error (on Windows a terminated process does), and then it must not resume.
 */
export function stopBackground(): 'stopped' | 'not-running' {
  const record = readDaemonRecord();
  if (record === null) return 'not-running';
  // Only a record with a version belongs to a daemon that can hand off, and only a handoff reads the stop time.
  if (record.version !== undefined) markStopped();
  let alive = isDaemonAlive(record);
  if (alive) {
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch (error) {
      // The daemon exited after the check; the stop is done all the same.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      alive = false;
    }
  }
  rmSync(eventWatchDaemonFile(), { force: true });
  return alive ? 'stopped' : 'not-running';
}

/** Records the stop time for a handoff. A write that fails is reported, and the stop goes on. */
function markStopped(): void {
  try {
    atomicWriteJsonSync(stopMarkerFile(), { stoppedAt: Date.now() });
  } catch (error) {
    console.error(`[event-watch] could not record the stop time: ${errorText(error)}`);
  }
}

/** Whether stopBackground ran at or after `sinceMs`. */
function stoppedSince(sinceMs: number): boolean {
  const file = stopMarkerFile();
  if (!existsSync(file)) return false;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { stoppedAt?: unknown };
    return typeof parsed.stoppedAt === 'number' && parsed.stoppedAt >= sinceMs;
  } catch {
    return false;
  }
}

/** The entry point of an omc install's background code: `bridge/cli.cjs` under the install root. */
function bridgeCli(root: string): string {
  return join(root, 'bridge', 'cli.cjs');
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads a flag that spawnDetached set. The variable is removed, so no later spawn inherits it by accident. */
function takeFlag(name: string): boolean {
  const set = process.env[name] === '1';
  delete process.env[name];
  return set;
}

/** Saves the GitHub and status states for a successor and closes the websocket subscriptions, which it opens again. */
async function closeObserver(observer: Observer): Promise<void> {
  saveGithubHandoff();
  saveStatusHandoff();
  observer.open = false;
  await observer.watcher.close();
}

/** Removes the states saved for a successor. A handoff that failed or was stopped leaves none for a later successor. */
function discardHandoffs(): void {
  discardGithubHandoff();
  discardStatusHandoff();
}

/** Service run: exits with SERVICE_RESTART_EXIT when the service would start newer code that loads. */
async function takeServiceCode(observer: Observer): Promise<boolean> {
  const update = await serviceUpdate();
  if (update === null) return false;
  if (!(await loadsInChild(bridgeCli(update.root)))) {
    console.error(`[event-watch] OMC ${update.version} does not load; staying on ${RUNNING_VERSION}`);
    rejectDaemonCode(update.version);
    return false;
  }
  if (observer.stopping) return true;
  console.error(`[event-watch] OMC ${update.version} is installed; exiting with code ${SERVICE_RESTART_EXIT} so the service starts it`);
  await closeObserver(observer);
  // A stop that came while the observer closed ends the service run; it must not exit with the restart code.
  if (observer.stopping) {
    discardHandoffs();
    return true;
  }
  process.exit(SERVICE_RESTART_EXIT);
  return true;
}

/**
 * Starts the newer installed code as this process's successor and waits for it. 'up' and 'stopped' end this process
 * (returns true). 'failed' takes this process's record back and resumes the watch with its own collectors, and the code
 * is rejected for a while (returns false). If this process cannot take its record back, it ends (returns true), so no
 * daemon runs without a record. A stop during the handoff ends this process instead, so none resumes, and
 * it ends a successor that came up meanwhile, with its record and the handoff files, so no daemon is left behind.
 */
async function handOff(observer: Observer, next: { version: string; root: string }): Promise<boolean> {
  const startedAt = Date.now();
  if (observer.stopping) return true;
  await closeObserver(observer);
  if (observer.stopping) {
    discardHandoffs();
    return true;
  }
  let child: ChildProcess | null = null;
  let outcome: 'up' | 'stopped' | 'failed' = 'failed';
  try {
    child = spawnDetached([bridgeCli(next.root), ...process.argv.slice(2)], true);
    // The successor adds its own start identity when it starts; until then this record names it by pid and version.
    if (child.pid !== undefined) {
      writeDaemonRecord({ pid: child.pid, startedAt: new Date().toISOString(), version: next.version });
    }
    outcome = await watchSuccessor(child);
  } catch (error) {
    console.error(`[event-watch] could not start OMC ${next.version}: ${errorText(error)}`);
    // A successor that runs without a record would be a second daemon, so it is ended.
    child?.kill();
  }
  if (outcome === 'failed') {
    try {
      writeDaemonRecord(recordFor(process.pid));
    } catch (error) {
      // Without a record that names this process nothing can find the daemon, so it ends here rather than run on unrecorded.
      console.error(`[event-watch] could not take back its record: ${errorText(error)}`);
      // The record on disk still names the successor that was ended; a reused pid would then be stopped as the daemon.
      try {
        if (child?.pid !== undefined && readDaemonRecord()?.pid === child.pid) rmSync(eventWatchDaemonFile(), { force: true });
      } catch (removeError) {
        console.error(`[event-watch] could not remove the successor record: ${errorText(removeError)}`);
      }
      discardHandoffs();
      return true;
    }
    discardHandoffs();
    // A stop during the handoff ends this process too. On Windows the stop ends the successor with an error, which looks
    // like a failed start, so the stop time decides.
    if (observer.stopping || stoppedSince(startedAt)) return true;
    rejectDaemonCode(next.version);
    observer.watcher.reopen();
    observer.open = true;
    console.error(`[event-watch] OMC ${next.version} did not start; staying on ${RUNNING_VERSION}`);
    return false;
  }
  if (outcome === 'up' && !observer.stopping && !stoppedSince(startedAt)) {
    console.error(`[event-watch] moved from OMC ${RUNNING_VERSION} to ${next.version} (PID ${process.pid} -> ${child?.pid})`);
    return true;
  }
  // A stop came during the handoff, or the successor stopped on its own: the successor ends too, and no record names it.
  if (child !== null) {
    child.kill();
    if (child.pid !== undefined && readDaemonRecord()?.pid === child.pid) rmSync(eventWatchDaemonFile(), { force: true });
  }
  discardHandoffs();
  return true;
}

/**
 * Moves to newer installed code when this process may: a service run exits with SERVICE_RESTART_EXIT so its manager
 * starts the newer code, and a detached daemon starts it as a successor. Returns true when this process must stop
 * polling. A failing check is logged and polling goes on.
 */
async function takeNewerCode(observer: Observer, detached: boolean): Promise<boolean> {
  try {
    if (process.env.OMC_SERVICE === '1') return await takeServiceCode(observer);
    if (!detached) return false;
    const next = nextDaemonCode();
    if (next === null) return false;
    if (!(await loadsInChild(bridgeCli(next.root)))) {
      console.error(`[event-watch] OMC ${next.version} does not load; staying on ${RUNNING_VERSION}`);
      rejectDaemonCode(next.version);
      return false;
    }
    return await handOff(observer, next);
  } catch (error) {
    console.error(`[event-watch] code update check failed: ${errorText(error)}`);
    // A handoff that failed after closing the observer must not leave this process watching nothing, nor a state that
    // no successor takes.
    discardHandoffs();
    if (!observer.open && !observer.stopping) {
      observer.watcher.reopen();
      observer.open = true;
    }
    return false;
  }
}

/**
 * Runs the watcher in this process until SIGINT or SIGTERM. A fatal collector
 * error (for example gh not logged in) ends the run with exit code 1.
 */
export async function runForeground(options: WatchOptions, deps: WatchDeps = {}): Promise<number> {
  const detached = takeFlag(DETACHED_ENV);
  const successor = takeFlag(SUCCESSOR_ENV);
  const existing = runningDaemon();
  if (existing !== null && existing.pid !== process.pid) {
    console.error('event-watch is already running');
    return 1;
  }
  // A new run starts with no subscription states; the states of an earlier run are dropped. A handoff successor keeps the
  // states its predecessor left: a handoff is not a new run.
  if (!successor) rmSync(subscriptionStateFile(), { force: true });
  writeDaemonRecord(recordFor(process.pid));
  const observer: Observer = { watcher: createWatcher(options, deps), open: true, stopping: false };
  try {
    await observer.watcher.tick();
    let failure: unknown = null;
    // A step still running when the run ends is awaited before the observer closes; no successor starts after that.
    let inFlight: Promise<void> = Promise.resolve();
    // The subscriptions close as soon as the run is told to stop, while a step in progress still finishes.
    let subscriptionsClosed: Promise<void> = Promise.resolve();
    await new Promise<void>((resolve) => {
      let busy = false;
      let lastCodeCheck = 0;
      const finish = (): void => {
        observer.stopping = true;
        clearInterval(timer);
        process.off('SIGINT', finish);
        process.off('SIGTERM', finish);
        if (observer.open) {
          observer.open = false;
          subscriptionsClosed = observer.watcher.close();
        }
        resolve();
      };
      const codeCheckDue = (): boolean =>
        process.env.OMC_DAEMON_HANDOFF === '1' &&
        (detached || process.env.OMC_SERVICE === '1') &&
        Date.now() - lastCodeCheck >= CODE_CHECK_MS;
      const step = async (): Promise<void> => {
        if (codeCheckDue()) {
          lastCodeCheck = Date.now();
          if (await takeNewerCode(observer, detached)) {
            finish();
            return;
          }
        }
        if (observer.open && !observer.stopping) await observer.watcher.tick();
      };
      const timer = setInterval(() => {
        if (busy) return;
        busy = true;
        inFlight = step()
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
    await inFlight;
    await subscriptionsClosed;
    if (failure !== null) throw failure;
    return 0;
  } catch (error) {
    if (error instanceof FatalWatchError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  } finally {
    if (observer.open) await observer.watcher.close();
    if (readDaemonRecord()?.pid === process.pid) rmSync(eventWatchDaemonFile(), { force: true });
  }
}

import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import {
  loadsInChild,
  nextDaemonCode,
  RUNNING_VERSION,
  rejectDaemonCode,
  SERVICE_BUSY_EXIT,
  SERVICE_RESTART_EXIT,
  serviceUpdate,
  watchSuccessor,
} from '../../lib/daemon-code.js';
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
import { discardGithubHandoff, saveGithubHandoff } from './github.js';
import { createWatcher, type Watcher, type WatchDeps, type WatchOptions } from './loop.js';
import { eventWatchDaemonFile, subscriptionStateFile } from './paths.js';
import { discardStatusHandoff, saveStatusHandoff } from './statuspage.js';
import { FatalWatchError } from './types.js';
import type { SubscriptionState } from './websocket.js';

const FOREGROUND_POLL_MS = 1000;
/** Waits for another `event-watch start` to finish writing its record. */
const START_LOCK_TIMEOUT_MS = 5000;
/** How long a stopped daemon may take to exit on Windows; past it the stop is reported as failed. */
const EXIT_WAIT_MS = 2000;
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
  /** 'only': the process runs the event rules alone (`--rules-only`); 'with-watch': it also runs the watchers. */
  rules?: 'only' | 'with-watch';
}

/** Starts a detached child from argv and returns its pid. */
export type SpawnFn = (argv: string[]) => number;

/** The observer of this process. It is closed while a handoff moves the watch to newer code, then reopened or left closed. */
interface Observer {
  watcher: Watcher;
  open: boolean;
  /** Set when this run ends: a stop signal, or a successor that took over. No successor starts after it is set. */
  stopping: boolean;
  /** The mode this process runs in. A successor is started with the same arguments, and the records keep the mode. */
  rules: NonNullable<DaemonRecord['rules']>;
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
    if (parsed.rules === 'only' || parsed.rules === 'with-watch') record.rules = parsed.rules;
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

/**
 * Starts the watcher in the background unless a live daemon exists. `fields` are added to the record of the new
 * process. The check and the spawn run under a lock, so two starts at once spawn one process. A new daemon starts with
 * no subscription states; the states of an earlier run are dropped.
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
      rmSync(subscriptionStateFile(), { force: true });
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
 * watcher that crashed counts until the limit passes, as it does for the watcher that takes it over. A copy this process
 * makes writes its copying row before the copy starts, so it is counted here too. Throws when the runs file cannot be read.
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

/**
 * SIGTERM to the live daemon and removal of its record. The stop time is written first: a handoff that judges its
 * successor may see that successor end with an error (on Windows a terminated process does), and then it must not resume.
 * Only a record with a version belongs to a daemon that can hand off, and only a handoff reads the stop time. On Windows
 * SIGTERM ends the process at once, without its close(), so its process tree is killed here, the kill is checked, and its
 * open rule sessions get their `done` rows. Throws when a Windows daemon is still alive after the kill: its record stays,
 * so the next stop tries again.
 */
export function stopBackground(): 'stopped' | 'not-running' {
  const record = readDaemonRecord();
  if (record === null) return 'not-running';
  if (record.version !== undefined) markStopped();
  if (!isDaemonAlive(record)) {
    rmSync(eventWatchDaemonFile(), { force: true });
    return 'not-running';
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch (error) {
      // The daemon exited after the check; the stop is done all the same.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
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

/**
 * Whether a rule run is open, in this process or another: closing the observer would end its claude session. An unreadable
 * runs file counts as open, so the code update waits for a readable one; the wait is logged once per check.
 */
function ruleRunOpen(): boolean {
  try {
    return ruleSessionRunning();
  } catch (error) {
    console.error(`[event-watch] the rule runs cannot be read, so the code update waits: ${errorText(error)}`);
    return true;
  }
}

/**
 * Saves the GitHub and status states for a successor and closes the websocket subscriptions, which it opens again. Returns
 * false, and closes nothing, while a rule run is open. The check and the close run in one step with no await before the
 * rule runner is closed, so no rule run can start between them.
 */
async function closeObserver(observer: Observer): Promise<boolean> {
  if (ruleRunOpen()) return false;
  saveGithubHandoff();
  saveStatusHandoff();
  observer.open = false;
  await observer.watcher.close();
  return true;
}

/** Removes the states saved for a successor. A handoff that failed or was stopped leaves none for a later successor. */
function discardHandoffs(): void {
  discardGithubHandoff();
  discardStatusHandoff();
}

/** Service run: exits with SERVICE_RESTART_EXIT when the service would start newer code that loads. */
async function takeServiceCode(observer: Observer): Promise<boolean> {
  const update = await serviceUpdate();
  if (update === null || ruleRunOpen()) return false;
  // Running code needs no load check: a settings change restarts the same version.
  if (update.version !== RUNNING_VERSION && !(await loadsInChild(bridgeCli(update.root)))) {
    console.error(`[event-watch] OMC ${update.version} does not load; staying on ${RUNNING_VERSION}`);
    rejectDaemonCode(update.version);
    return false;
  }
  if (observer.stopping) return true;
  if (!(await closeObserver(observer))) return false;
  const why = update.version === RUNNING_VERSION ? 'the OMC_* settings in settings.json changed' : `OMC ${update.version} is installed`;
  console.error(`[event-watch] ${why}; exiting with code ${SERVICE_RESTART_EXIT} so the service starts it`);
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
 * daemon runs without a record. A stop during the handoff ends this process instead, so none resumes, and it ends a
 * successor that came up meanwhile, with its record and the handoff files, so no daemon is left behind. While a rule run
 * is open the handoff does not start and returns false: the check is made again at the next code check.
 */
async function handOff(observer: Observer, next: { version: string; root: string }): Promise<boolean> {
  const startedAt = Date.now();
  if (observer.stopping) return true;
  if (!(await closeObserver(observer))) return false;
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
      writeDaemonRecord({ pid: child.pid, startedAt: new Date().toISOString(), version: next.version, rules: observer.rules });
    }
    outcome = await watchSuccessor(child);
  } catch (error) {
    console.error(`[event-watch] could not start OMC ${next.version}: ${errorText(error)}`);
    // A successor that runs without a record would be a second daemon, so it is ended.
    child?.kill();
  }
  if (outcome === 'failed') {
    try {
      writeDaemonRecord({ ...recordFor(process.pid), rules: observer.rules });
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
    if (next === null || ruleRunOpen()) return false;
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
    // A service run is restarted by its service without counting a failure; it prints nothing.
    if (process.env.OMC_SERVICE === '1') return SERVICE_BUSY_EXIT;
    console.error('event-watch is already running');
    return 1;
  }
  // A new run starts with no subscription states; the states of an earlier run are dropped. A handoff successor keeps the
  // states its predecessor left: a handoff is not a new run.
  if (!successor) rmSync(subscriptionStateFile(), { force: true });
  const rules = options.rulesOnly === true ? 'only' : 'with-watch';
  writeDaemonRecord({ ...recordFor(process.pid), rules });
  const observer: Observer = { watcher: createWatcher(options, deps), open: true, stopping: false, rules };
  let failure: unknown = null;
  // A step still running when the run ends is awaited before the run completes; no successor starts after that.
  let inFlight: Promise<void> = Promise.resolve();
  // The subscriptions close as soon as the run is told to stop, while a step in progress still finishes.
  let subscriptionsClosed: Promise<void> = Promise.resolve();
  let resolveStop: () => void = () => undefined;
  const stop = new Promise<void>((resolve) => {
    resolveStop = (): void => resolve();
  });
  // The signal handlers are set before the first tick and stay until close() ends, so a second signal during close() does
  // not end the process.
  const requestStop = (): void => {
    observer.stopping = true;
    resolveStop();
  };
  try {
    process.on('SIGINT', requestStop);
    process.on('SIGTERM', requestStop);
    await new Promise<void>((resolve) => {
      let busy = false;
      let lastCodeCheck = 0;
      const finish = (): void => {
        observer.stopping = true;
        clearInterval(timer);
        if (observer.open) {
          observer.open = false;
          subscriptionsClosed = observer.watcher.close();
        }
        resolve();
      };
      const codeCheckDue = (): boolean =>
        ((process.env.OMC_DAEMON_HANDOFF === '1' && detached) || process.env.OMC_SERVICE === '1') &&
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
      // A step runs alone: the next one starts when this one has ended, and a failed step ends the run.
      const launch = (work: () => Promise<void>): void => {
        busy = true;
        inFlight = work()
          .catch((error: unknown) => {
            failure = error;
            finish();
          })
          .finally(() => {
            busy = false;
          });
      };
      const timer = setInterval(() => {
        if (!busy) launch(step);
      }, FOREGROUND_POLL_MS);
      void stop.then(finish);
      // The first tick is a step like the others: a stop during it closes the subscriptions and the rule runner at once,
      // and the run waits only for this tick.
      launch(() => observer.watcher.tick());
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
    process.off('SIGINT', requestStop);
    process.off('SIGTERM', requestStop);
    if (readDaemonRecord()?.pid === process.pid) rmSync(eventWatchDaemonFile(), { force: true });
  }
}

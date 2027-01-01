/**
 * The voice process of the phone and the checks the rest of the phone makes on it. startVoice starts a detached
 * supervisor (supervisor.ts), which is this CLI run as `phone supervise`; the supervisor runs `agent.py start`. The pid
 * file holds the supervisor's pid, its start identity and the version folder it runs, so a pid that was reused never
 * counts as running. callActive reads the bridge's `call` file the way the bridge does.
 * Provider keys reach a child only through its environment, never through its arguments.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../lib/atomic-write.js';
import { acquireFileLockSync, releaseFileLockSync } from '../lib/file-lock.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { getRuntimePackageVersion } from '../lib/version.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../platform/index.js';
import { readPhoneConfig, type PhoneConfig } from './config.js';
import { phonePaths, type PhonePaths } from './paths.js';
import {
  ensurePythonEnv,
  installedAt,
  runProgram,
  type RunCommand,
  writeBridgeLauncher,
  writeRuntimeFile,
} from './python-env.js';
import type { DriverContext } from './session-driver.js';

/** How long a stop lets the call in progress finish; the supervisor kills the voice process after it. */
export const STOP_WAIT_MS = 5_460_000;
/** A stop waits this much longer than the supervisor, so the kill it sends has time to land. */
const STOP_MARGIN_MS = 10_000;
const STOP_POLL_MS = 1_000;
/** A start waits this long for the voice process to register with LiveKit, looking for its mark every READY_POLL_MS. */
const READY_WAIT_MS = 30_000;
const READY_POLL_MS = 250;
/**
 * A start checks the voice process again for this long after it registers. The supervisor removes the mark when the voice
 * process exits, so a process that registers and dies inside the window makes the start fail.
 */
const READY_SETTLE_MS = 6_000;

const NOT_INSTALLED = 'The phone is not installed. Run omc phone setup.';
const EXTERNAL_REFUSED = 'External models are disabled for OMC. The phone uses OpenAI and Fish Audio.';
const BASE_VARIABLES = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR'] as const;

interface PidRecord {
  pid: number;
  /** Start identity of the process when it was recorded; null when the platform could not read it. */
  start: string | null;
  /** The version folder the supervisor runs. */
  dir: string;
}

/**
 * The version folder to run now: the one the running voice process records, else this package's, else the newest finished
 * install. Only a folder with a finished install counts. Throws the refusal when none is installed.
 */
export function voiceVersionDir(): string {
  const running = runningRecord();
  if (running !== null && installedAt(running.dir) !== null) return running.dir;
  const own = phonePaths(getRuntimePackageVersion()).versionDir as string;
  if (installedAt(own) !== null) return own;
  const newest = newestFinishedInstall();
  if (newest === null) throw new Error(NOT_INSTALLED);
  return newest;
}

/** The finished install with the newest mark, or null when no version is installed. */
function newestFinishedInstall(): string | null {
  const { versionsDir } = phonePaths();
  if (!existsSync(versionsDir)) return null;
  let newest: { dir: string; at: number } | null = null;
  for (const name of readdirSync(versionsDir)) {
    const dir = join(versionsDir, name);
    const at = installedAt(dir);
    if (at !== null && (newest === null || at > newest.at)) newest = { dir, at };
  }
  return newest?.dir ?? null;
}

export function venvPythonOf(dir: string): string {
  return join(dir, 'venv', 'bin', 'python');
}

/** The variables every Python child of the phone gets from the parent, and nothing else from it. */
export function childBaseEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of BASE_VARIABLES) {
    if (base[name] !== undefined) env[name] = base[name];
  }
  return env;
}

/** The environment of the voice process: the runtime file, the bridge inbox, LiveKit and the keys it is given. */
export function voiceEnvironment(
  config: PhoneConfig,
  keys: Record<string, string>,
  paths: PhonePaths,
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...childBaseEnvironment(base),
    ...keys,
    LIVEKIT_URL: config.livekitUrl,
    OMC_PHONE_RUNTIME: paths.runtimeFile,
    OMC_PHONE_BRIDGE_DIR: paths.bridgeDir,
  };
}

/** The mark the voice process writes once LiveKit has registered its worker; a start waits for it. */
export function voiceReadyPath(): string {
  return join(phonePaths().runDir, 'voice-ready');
}

/** The context every session driver gets for the session of a call. */
export function callDriverContext(config: PhoneConfig): DriverContext {
  const paths = phonePaths();
  return {
    sessionName: 'omc-phone',
    sessionDir: paths.sessionDir,
    bridgeDir: paths.bridgeDir,
    bridgeCommand: paths.bridgeLauncher,
    config,
    env: process.env,
    purpose: 'call',
  };
}

function isPidRecord(value: unknown): value is PidRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { pid, start, dir } = value as Record<string, unknown>;
  return (
    Number.isInteger(pid) &&
    (pid as number) > 0 &&
    (start === null || typeof start === 'string') &&
    typeof dir === 'string'
  );
}

function readPidRecord(): PidRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(phonePaths().pidFile, 'utf8'));
  } catch {
    return null;
  }
  return isPidRecord(value) ? value : null;
}

/** True on Linux for a process that has exited and waits to be reaped; signal 0 still succeeds for it. */
function isZombie(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.charAt(stat.lastIndexOf(')') + 2) === 'Z';
  } catch {
    return false;
  }
}

/** The pid record of a live supervisor, or null. A start identity that differs now means the pid was reused. */
function runningRecord(): PidRecord | null {
  const record = readPidRecord();
  if (record === null || !isProcessAlive(record.pid) || isZombie(record.pid)) return null;
  if (record.start !== null) {
    const now = getProcessStartIdentitySync(record.pid);
    // An identity that cannot be read now proves nothing, as in the file locks: only a readable, different one does.
    if (now !== null && now !== record.start) return null;
  }
  return record;
}

function recordPid(pid: number, dir: string): void {
  const paths = phonePaths();
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(paths.pidFile, { pid, start: getProcessStartIdentitySync(pid), dir }, undefined, undefined, true);
}

/**
 * True when the voice process keeps its mark and the supervisor keeps running for waitMs. A mark that goes away in the
 * window means the voice process exited; the supervisor restarts it after a delay, so the mark is seen missing.
 */
async function staysRegistered(waitMs: number, pollMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  do {
    await sleep(pollMs);
    if (!existsSync(voiceReadyPath()) || runningRecord() === null) return false;
  } while (Date.now() < deadline);
  return true;
}

/**
 * Resolves true once the voice process has registered (its mark exists), false when the supervisor exits first or the
 * wait runs out. The mark is looked for every pollMs.
 */
async function awaitRegistration(child: ChildProcess, waitMs: number, pollMs: number): Promise<boolean> {
  let exited = false;
  const onEnd = (): void => {
    exited = true;
  };
  child.once('exit', onEnd);
  child.once('error', onEnd);
  const deadline = Date.now() + waitMs;
  try {
    for (;;) {
      if (exited) return false;
      if (existsSync(voiceReadyPath())) return true;
      if (Date.now() >= deadline) return false;
      await sleep(pollMs);
    }
  } finally {
    child.off('exit', onEnd);
    child.off('error', onEnd);
  }
}

/** The program this CLI runs as, which the supervisor is started from. Refused when the runtime does not name it. */
function supervisorProgram(): string {
  const program = process.argv[1];
  if (program === undefined || program === '') {
    throw new Error('The voice supervisor cannot start: the program path is missing from the process arguments.');
  }
  return program;
}

/** Starts the supervisor as a detached process, in its own session, with its output in run/voice.log. */
function spawnSupervisor(dir: string, program: string): ChildProcess {
  const paths = phonePaths();
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const log = openSync(join(paths.runDir, 'voice.log'), 'a', 0o600);
  try {
    return spawn(process.execPath, [program, 'phone', 'supervise'], {
      cwd: dir,
      detached: true,
      stdio: ['ignore', log, log],
      env: process.env,
      windowsHide: true,
    });
  } finally {
    closeSync(log);
  }
}

/** This package's version folder, installed first when only an older version is installed. Refused when none is. */
async function installOwnVersion(run: RunCommand): Promise<string> {
  const version = getRuntimePackageVersion();
  const own = phonePaths(version).versionDir as string;
  if (installedAt(own) === null) {
    if (newestFinishedInstall() === null) throw new Error(NOT_INSTALLED);
    await ensurePythonEnv(version, run);
  }
  // Every start writes the launcher: it must name this version, whichever version wrote it last.
  writeBridgeLauncher();
  return own;
}

/** Files a call leaves in the bridge inbox: bridge.py writes them, and the session driver writes `incoming`. */
const CALL_FILES = /^(call|blocked|agent-waiting|incoming|later-.+|part-.+|answer-.+)$/;
const TURN_FILE = /^turn-\d+$/;

/**
 * Clears the bridge inbox after a call that ended. The call's own files are removed; turn files are emptied, not
 * removed, because bridge.py counts the next turn from the highest turn number it finds.
 */
function clearBridgeInbox(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (CALL_FILES.test(name)) rmSync(path, { force: true });
    else if (TURN_FILE.test(name)) atomicWriteFileSync(path, '');
  }
}

/**
 * Starts the voice process unless one runs. Installs this package's version first when only an older one is installed.
 * Writes runtime.json first, so the process reads the settings as they are now. Refused when external models are
 * disabled. Waits for the voice process to register with LiveKit and to stay registered for READY_SETTLE_MS; when either
 * fails, the supervisor is stopped and the start rejects.
 */
export async function startVoice(
  options: { run?: RunCommand; readyWaitMs?: number; readyPollMs?: number; readySettleMs?: number } = {},
): Promise<{ pid: number; alreadyRunning: boolean }> {
  if (isExternalLLMDisabled()) throw new Error(EXTERNAL_REFUSED);
  const running = runningRecord();
  if (running !== null) return { pid: running.pid, alreadyRunning: true };

  const paths = phonePaths();
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const lock = acquireFileLockSync(join(paths.runDir, 'voice-start.lock'));
  if (lock === null) throw new Error('The voice process is being started by another command.');
  try {
    const again = runningRecord();
    if (again !== null) return { pid: again.pid, alreadyRunning: true };
    const program = supervisorProgram();
    const dir = await installOwnVersion(options.run ?? runProgram);
    // No supervisor runs, so no call does: what a call left behind is cleared before the next one.
    clearBridgeInbox(paths.bridgeDir);
    // A mark an earlier run left does not count: only the voice process this start starts can write one.
    rmSync(voiceReadyPath(), { force: true });
    writeRuntimeFile(readPhoneConfig());
    const child = spawnSupervisor(dir, program);
    // A failed child is not an error the parent can act on any more; keep it from crashing the command.
    child.on('error', () => {});
    const { pid } = child;
    // Recorded at once, so a stop finds the supervisor even while the registration wait is open.
    if (pid !== undefined) recordPid(pid, dir);
    const waitMs = options.readyWaitMs ?? READY_WAIT_MS;
    const pollMs = options.readyPollMs ?? READY_POLL_MS;
    const settleMs = options.readySettleMs ?? READY_SETTLE_MS;
    const registered = pid !== undefined && (await awaitRegistration(child, waitMs, pollMs));
    if (pid === undefined || !registered || !(await staysRegistered(settleMs, pollMs))) {
      // Stopped, so the supervisor restarts nothing; a supervisor that already exited has nothing to stop.
      await stopVoice();
      const log = join(paths.runDir, 'voice.log');
      throw new Error(
        registered
          ? `The voice process stopped after it registered with LiveKit; its log is ${log}.`
          : `The voice process did not register with LiveKit; its log is ${log}.`,
      );
    }
    child.unref();
    return { pid, alreadyRunning: false };
  } finally {
    releaseFileLockSync(lock);
  }
}

/**
 * Stops the voice process and waits until it is gone. The supervisor passes the stop on to the call in progress and ends
 * after it, so this can take up to STOP_WAIT_MS.
 */
export async function stopVoice(): Promise<void> {
  const record = runningRecord();
  if (record === null) {
    forgetRun();
    return;
  }
  try {
    process.kill(record.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  const deadline = Date.now() + STOP_WAIT_MS + STOP_MARGIN_MS;
  while (runningRecord() !== null) {
    if (Date.now() >= deadline) throw new Error('The voice process did not stop.');
    await sleep(STOP_POLL_MS);
  }
  forgetRun();
}

/** Removes what a run leaves in the run folder: the pid file and the voice-ready mark. */
function forgetRun(): void {
  rmSync(phonePaths().pidFile, { force: true });
  rmSync(voiceReadyPath(), { force: true });
}

/** True while a supervisor the pid file names is running. */
export function voiceRunning(): boolean {
  return runningRecord() !== null;
}

/** True while a supervisor other than this process is recorded as running. */
export function otherSupervisorRunning(): boolean {
  const record = runningRecord();
  return record !== null && record.pid !== process.pid;
}

/**
 * True while the bridge's `call` file names a process that can be signalled: a call is in progress. A pid of another
 * user (EPERM) is not a call, as in bridge.py.
 */
export function callActive(): boolean {
  let text: string;
  try {
    text = readFileSync(join(phonePaths().bridgeDir, 'call'), 'utf8');
  } catch {
    return false;
  }
  const pid = Number(text.trim());
  return Number.isInteger(pid) && pid > 0 && signalable(pid);
}

/** Signal 0 only checks that the process exists and can be signalled by this user. */
function signalable(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

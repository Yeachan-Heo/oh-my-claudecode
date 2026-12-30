/**
 * The voice process of the phone and the checks the rest of the phone makes on it. startVoice starts a detached
 * supervisor (supervisor.ts) that runs `agent.py start`. The supervisor's pid and start identity live in run/voice.pid,
 * so a pid that was reused never counts as running. callActive reads the bridge's `call` file the way the bridge does.
 * Provider keys reach a child only through its environment, never through its arguments.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { acquireFileLockSync, releaseFileLockSync } from '../lib/file-lock.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { getRuntimePackageVersion } from '../lib/version.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../platform/index.js';
import { readPhoneConfig, type PhoneConfig } from './config.js';
import { phonePaths, type PhonePaths } from './paths.js';
import { writeRuntimeFile } from './python-env.js';
import { readSecrets } from './secrets.js';
import type { DriverContext } from './session-driver.js';

/** How long a stop lets the call in progress finish; the supervisor kills the voice process after it. */
export const STOP_WAIT_MS = 5_460_000;
/** A stop waits this much longer than the supervisor, so the kill it sends has time to land. */
const STOP_MARGIN_MS = 10_000;
const STOP_POLL_MS = 1_000;
/** A child that exits within this window failed to start. */
const START_WAIT_MS = 500;

const NOT_INSTALLED = 'The phone is not installed. Run omc phone setup.';
const EXTERNAL_REFUSED = 'External models are disabled for OMC. The phone uses OpenAI and Fish Audio.';
const BASE_VARIABLES = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR'] as const;

interface PidRecord {
  pid: number;
  /** Start identity of the process when it was recorded; null when the platform could not read it. */
  start: string | null;
}

/** The installed version of this package: its copy of scripts/phone with the venv. Throws when setup has not run. */
export function installedVersionDir(): string {
  const dir = phonePaths(getRuntimePackageVersion()).versionDir;
  if (dir === undefined || !existsSync(venvPythonOf(dir))) throw new Error(NOT_INSTALLED);
  return dir;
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
  const { pid, start } = value as Record<string, unknown>;
  return Number.isInteger(pid) && (pid as number) > 0 && (start === null || typeof start === 'string');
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

function recordPid(pid: number): void {
  const paths = phonePaths();
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(paths.pidFile, { pid, start: getProcessStartIdentitySync(pid) }, undefined, undefined, true);
}

/** Resolves true when the child is still running after the start window, false when it exited inside it. */
function survivesStart(child: ChildProcess): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (alive: boolean): void => {
      clearTimeout(timer);
      child.off('exit', exited);
      child.off('error', exited);
      resolve(alive);
    };
    const exited = (): void => finish(false);
    const timer = setTimeout(() => finish(true), START_WAIT_MS);
    child.once('exit', exited);
    child.once('error', exited);
  });
}

/** Starts the supervisor as a detached process, in its own session, with its output in run/voice.log. */
function spawnSupervisor(dir: string): ChildProcess {
  const here = fileURLToPath(import.meta.url);
  const module = join(dirname(here), extname(here) === '.ts' ? 'supervisor.ts' : 'supervisor.js');
  const script = `import(${JSON.stringify(pathToFileURL(module).href)})`
    + '.then(m => m.runVoiceSupervisor({ driver: m.connectDriver() }))'
    + ".catch(error => { console.error('[phone] the voice supervisor failed:', error instanceof Error ? error.message : 'unknown error'); process.exit(1); });";
  const paths = phonePaths();
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const log = openSync(join(paths.runDir, 'voice.log'), 'a', 0o600);
  try {
    return spawn(process.execPath, ['--input-type=module', '-e', script], {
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

/**
 * Starts the voice process unless one runs. Writes runtime.json first, so the process reads the settings as they are now.
 * Refused when external models are disabled. Rejects when the supervisor exits inside the start window.
 */
export async function startVoice(): Promise<{ pid: number; alreadyRunning: boolean }> {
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
    const dir = installedVersionDir();
    writeRuntimeFile(readPhoneConfig());
    const child = spawnSupervisor(dir);
    if (child.pid === undefined || !(await survivesStart(child))) {
      throw new Error('The voice process did not start.');
    }
    // A failed child is not an error the parent can act on any more; keep it from crashing the command.
    child.on('error', () => {});
    child.unref();
    recordPid(child.pid);
    return { pid: child.pid, alreadyRunning: false };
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
    rmSync(phonePaths().pidFile, { force: true });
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
  rmSync(phonePaths().pidFile, { force: true });
}

/** True while a supervisor the pid file names is running. */
export function voiceRunning(): boolean {
  return runningRecord() !== null;
}

/** True while the bridge's `call` file names a live process: a call is in progress. */
export function callActive(): boolean {
  let text: string;
  try {
    text = readFileSync(join(phonePaths().bridgeDir, 'call'), 'utf8');
  } catch {
    return false;
  }
  const pid = Number(text.trim());
  return Number.isInteger(pid) && pid > 0 && isProcessAlive(pid);
}

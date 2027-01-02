/**
 * The voice process of the phone and the checks the rest of the phone makes on it. startVoice starts a detached
 * supervisor (supervisor.ts), which is this CLI run as `phone supervise`; the supervisor runs `agent.py start`. The pid
 * file holds the supervisor's pid, its start identity and the version folder it runs, so a pid that was reused never
 * counts as running. callActive reads the bridge's `call` and `incoming-call` files the way bridge.py reads `call`.
 * Provider keys reach a child only through its environment, never through its arguments.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { UNIT_MARKER } from '../features/service/units.js';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../lib/atomic-write.js';
import { acquireFileLockSync, releaseFileLockSync } from '../lib/file-lock.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { getRuntimePackageVersion } from '../lib/version.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../platform/index.js';
import { readPhoneConfig, type PhoneConfig } from './config.js';
import { phonePaths, type PhonePaths } from './paths.js';
import { INCOMING_PIN_NAME } from './secrets.js';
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
/** The longest a stop waits in all. systemd's stop timeout for the phone unit is the same, so systemd never kills first. */
export const STOP_LIMIT_MS = STOP_WAIT_MS + STOP_MARGIN_MS;
const STOP_POLL_MS = 1_000;
/** A start waits this long for the voice process to register with LiveKit, looking for its mark every READY_POLL_MS. */
const READY_WAIT_MS = 30_000;
const READY_POLL_MS = 250;
/**
 * A start checks the voice process again for this long after it registers. The supervisor removes the mark when the voice
 * process exits, so a process that registers and dies inside the window makes the start fail.
 */
const READY_SETTLE_MS = 6_000;
/**
 * A voice log over this size moves aside to voice.log.old when a voice process starts. A run that writes more keeps growing
 * until its next start.
 */
export const VOICE_LOG_MAX_BYTES = 1024 * 1024;

/** The exit status of a supervisor that cannot run at all. The phone unit does not restart after it (RestartPreventExitStatus). */
export const SUPERVISOR_REFUSED_EXIT = 78;

const NOT_INSTALLED = 'The phone is not installed. Run omc phone setup.';
export const EXTERNAL_REFUSED = 'External models are disabled for OMC. The phone uses OpenAI and Fish Audio.';
const BASE_VARIABLES = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR'] as const;
/** Variables the voice process gets from its supervisor when they are set: the config folders and the coordinator roots. */
const CONTRACT_VARIABLES = [
  'CLAUDE_CONFIG_DIR',
  'OMC_HOME',
  'OMC_STATE_DIR',
  'XDG_CONFIG_HOME',
  'OMC_COORDINATOR_MCP_ROOTS',
] as const;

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

/** The key the missed-call receiver reads. The voice process does not use it, so it is never passed on. */
const TWILIO_TOKEN = 'OMC_TWILIO_AUTH_TOKEN';

/**
 * The environment of the voice process: OMC_PHONE=1, the contract variables that are set, the runtime file, the bridge inbox,
 * LiveKit and the keys it is given. The incoming-call PIN goes only when incomingCall is on; a PIN in the base environment
 * wins over the one in keys, as the incoming-call setup reads it.
 */
export function voiceEnvironment(
  config: PhoneConfig,
  keys: Record<string, string>,
  paths: PhonePaths,
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const voiceKeys: Record<string, string> = { ...keys };
  delete voiceKeys[TWILIO_TOKEN];
  const pin = base[INCOMING_PIN_NAME]?.trim();
  if (config.incomingCall && pin) voiceKeys[INCOMING_PIN_NAME] = pin;
  if (!config.incomingCall) delete voiceKeys[INCOMING_PIN_NAME];
  const env: NodeJS.ProcessEnv = {
    ...childBaseEnvironment(base),
    OMC_PHONE: '1',
    ...voiceKeys,
    LIVEKIT_URL: config.livekitUrl,
    OMC_PHONE_RUNTIME: paths.runtimeFile,
    OMC_PHONE_BRIDGE_DIR: paths.bridgeDir,
  };
  for (const name of CONTRACT_VARIABLES) {
    const value = base[name];
    if (value !== undefined && value !== '') env[name] = value;
  }
  return env;
}

/** The mark the voice process writes once LiveKit has registered its worker; a start waits for it. */
export function voiceReadyPath(): string {
  return join(phonePaths().runDir, 'voice-ready');
}

/** The environment a session driver gets: a copy of the shell's, without the Twilio token and the incoming-call PIN. */
function driverEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  delete env[TWILIO_TOKEN];
  delete env[INCOMING_PIN_NAME];
  return env;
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
    env: driverEnvironment(process.env),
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
 * The voice process a supervisor started. It keeps running if the supervisor dies without ending it, so its pid and start
 * identity are kept in run/voice-child.json until it exits.
 */
interface VoiceChild {
  pid: number;
  /** Start identity of the process when it was recorded; null when the platform could not read it. */
  start: string | null;
}

function voiceChildPath(): string {
  return join(phonePaths().runDir, 'voice-child.json');
}

function readVoiceChild(): VoiceChild | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(voiceChildPath(), 'utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { pid, start } = value as Record<string, unknown>;
  if (!Number.isInteger(pid) || (pid as number) <= 0) return null;
  if (start !== null && typeof start !== 'string') return null;
  return { pid: pid as number, start: start as string | null };
}

function recordVoiceChild(pid: number): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(voiceChildPath(), { pid, start: getProcessStartIdentitySync(pid) }, undefined, undefined, true);
}

/** Removes the record; with a pid, only when the record still names that process. */
function forgetVoiceChild(pid?: number): void {
  if (pid !== undefined && readVoiceChild()?.pid !== pid) return;
  rmSync(voiceChildPath(), { force: true });
}

/** gone: exited, or its pid now belongs to another process; ours: the recorded process; unknown: alive, identity unreadable. */
type VoiceChildState = 'gone' | 'ours' | 'unknown';

function voiceChildState(child: VoiceChild): VoiceChildState {
  if (!isProcessAlive(child.pid) || isZombie(child.pid)) return 'gone';
  const now = getProcessStartIdentitySync(child.pid);
  // A process whose identity cannot be proven is never signalled: its pid may belong to another process now.
  if (child.start === null || now === null) return 'unknown';
  return now === child.start ? 'ours' : 'gone';
}

function signalVoiceChild(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** The error for a voice process left by a dead supervisor whose identity cannot be proven. Removing the record lets a start go on. */
function unknownVoiceChild(pid: number): string {
  return `The voice process of a dead supervisor (pid ${pid}) cannot be identified, so it was not stopped. Stop it by hand; if pid ${pid} is not the voice process, removing run/voice-child.json is enough.`;
}

/**
 * Ends the voice process a dead supervisor left running. SIGTERM lets the call in progress finish, as a stop of the supervisor
 * does; after STOP_WAIT_MS it is killed. Returns at once when the recorded process is gone or is another one now.
 */
async function endOrphanVoice(stop?: AbortSignal): Promise<void> {
  const child = readVoiceChild();
  if (child === null) return;
  let state = voiceChildState(child);
  if (state === 'unknown') throw new Error(unknownVoiceChild(child.pid));
  if (state === 'gone') {
    forgetVoiceChild();
    return;
  }
  signalVoiceChild(child.pid, 'SIGTERM');
  const began = Date.now();
  let killed = false;
  while (state === 'ours') {
    if (stop?.aborted) return;
    if (!killed && Date.now() - began >= STOP_WAIT_MS) {
      signalVoiceChild(child.pid, 'SIGKILL');
      killed = true;
    }
    if (Date.now() - began >= STOP_LIMIT_MS) throw new Error('The voice process did not stop.');
    await sleep(STOP_POLL_MS);
    state = voiceChildState(child);
  }
  if (state === 'unknown') throw new Error(unknownVoiceChild(child.pid));
  forgetVoiceChild();
}

/**
 * Clears what a dead supervisor or a finished call left: the voice process it left running is ended first (see endOrphanVoice),
 * then the call files of the bridge inbox are removed. Runs before a voice process starts, so no two run at once.
 */
export async function clearVoiceLeftovers(stop?: AbortSignal): Promise<void> {
  await endOrphanVoice(stop);
  if (stop?.aborted) return;
  clearBridgeInbox(phonePaths().bridgeDir);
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
 * wait runs out. The mark is looked for every pollMs. With no child (a unit) only the mark and the wait decide.
 */
async function awaitRegistration(child: ChildProcess | undefined, waitMs: number, pollMs: number): Promise<boolean> {
  let exited = false;
  const onEnd = (): void => {
    exited = true;
  };
  child?.once('exit', onEnd);
  child?.once('error', onEnd);
  const deadline = Date.now() + waitMs;
  try {
    for (;;) {
      if (exited) return false;
      if (existsSync(voiceReadyPath())) return true;
      if (Date.now() >= deadline) return false;
      await sleep(pollMs);
    }
  } finally {
    child?.off('exit', onEnd);
    child?.off('error', onEnd);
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

/**
 * Moves the voice log aside to voice.log.old when it is over VOICE_LOG_MAX_BYTES, so one earlier copy is kept. A missing
 * log or a failed move leaves the log where it is; the start goes on either way.
 */
function rotateVoiceLog(path: string): void {
  try {
    if (statSync(path).size <= VOICE_LOG_MAX_BYTES) return;
    rmSync(`${path}.old`, { force: true });
    renameSync(path, `${path}.old`);
  } catch {
    // The log stays where it is and the supervisor appends to it.
  }
}

/** Opens run/voice.log for a process about to start, after an oversized log has moved aside. The caller closes the descriptor. */
function voiceLogFd(): number {
  const paths = phonePaths();
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const voiceLog = join(paths.runDir, 'voice.log');
  rotateVoiceLog(voiceLog);
  return openSync(voiceLog, 'a', 0o600);
}

/** Where the voice process writes its log: the journal under the phone unit, run/voice.log otherwise. */
export function voiceLogPlace(): string {
  if (phoneUnitInstalled()) return `the journal (journalctl --user -u ${PHONE_UNIT_NAME})`;
  return join(phonePaths().runDir, 'voice.log');
}

/** What `omc phone stop` adds when the service is installed: systemd starts it again at a login. Null without the service. */
export function serviceStopNote(): string | null {
  if (!phoneUnitInstalled()) return null;
  return 'The phone service is installed, so it starts again at your next login (at boot when lingering is on). To turn it off for good, run: omc phone service uninstall';
}

/**
 * Starts the voice process of `dir` (agent.py start) with `env`. Under the phone unit its output goes to the journal; otherwise
 * to run/voice.log. The process is recorded as the voice child of its supervisor until it exits.
 */
export function spawnVoiceProcess(dir: string, env: NodeJS.ProcessEnv): ChildProcess {
  const command = venvPythonOf(dir);
  const args = ['agent.py', 'start'];
  const child = phoneUnitInstalled()
    ? spawn(command, args, { cwd: dir, env, stdio: ['ignore', 'inherit', 'inherit'] })
    : spawnIntoVoiceLog(command, args, { cwd: dir, env });
  if (child.pid !== undefined) {
    const pid = child.pid;
    recordVoiceChild(pid);
    child.once('exit', () => forgetVoiceChild(pid));
  }
  return child;
}

/** Starts a child with its output in run/voice.log, opened for this start. */
function spawnIntoVoiceLog(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
  const log = voiceLogFd();
  try {
    return spawn(command, args, { ...options, stdio: ['ignore', log, log] });
  } finally {
    closeSync(log);
  }
}

/** Starts the supervisor as a detached process, in its own session, with its output in run/voice.log. */
function spawnSupervisor(dir: string, program: string): ChildProcess {
  const log = voiceLogFd();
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

/**
 * Files a call leaves in the bridge inbox: bridge.py writes them, the session driver writes `incoming`, and the voice agent
 * writes `incoming-call` for a call it takes from the owner's number. `incoming-claim` holds the pid of the process that
 * took the claim: an incoming call, or an outgoing call with a direct model.
 */
const CALL_FILES = /^(call|incoming-call|incoming-claim|blocked|agent-waiting|incoming|later-.+|part-.+|answer-.+)$/;
const INCOMING_CLAIM = 'incoming-claim';
const TURN_FILE = /^turn-\d+$/;

/**
 * Clears the bridge inbox after a call that ended. The call's own files are removed; turn files are emptied, not
 * removed, because bridge.py counts the next turn from the highest turn number it finds. A claim whose pid is still
 * running is kept, so no other call can take the claim while the first one runs.
 */
function clearBridgeInbox(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === INCOMING_CLAIM && callPidAlive(path)) continue;
    if (CALL_FILES.test(name)) rmSync(path, { force: true });
    else if (TURN_FILE.test(name)) atomicWriteFileSync(path, '');
  }
}

/** The systemd user unit of the phone, which `omc phone service install` writes. */
export const PHONE_UNIT_NAME = 'omc-phone.service';
const UNIT_COMMAND_TIMEOUT_MS = 30_000;
const execFileAsync = promisify(execFile);

/** Where the phone unit is written: the user's systemd directory, as omc service writes its units. */
export function phoneUnitPath(): string {
  return join(homedir(), '.config', 'systemd', 'user', PHONE_UNIT_NAME);
}

/** True when the unit file exists and carries the OMC marker. A unit omc did not write is never started or stopped. */
export function phoneUnitInstalled(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    return readFileSync(phoneUnitPath(), 'utf8').split('\n', 3).some((line) => line.includes(UNIT_MARKER));
  } catch {
    return false;
  }
}

/** True when the two program paths name one file. Each side is compared by its real path; a path that does not exist is compared as written. */
function sameProgram(unitProgram: string, current: string): boolean {
  const real = (path: string): string => {
    try {
      return realpathSync.native(path);
    } catch {
      return path;
    }
  };
  return real(unitProgram) === real(current);
}

/** The words of the ExecStart line of a unit, as systemd reads them: plain words, and quoted words with \ escapes and $ and % doubled. */
export function execWordsOf(unit: string): string[] {
  const line = unit.split('\n').find((item) => item.startsWith('ExecStart='));
  if (line === undefined) return [];
  return [...line.slice('ExecStart='.length).matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map(([, quoted, plain]) =>
    quoted === undefined
      ? (plain ?? '')
      : quoted.replace(/\\(.)|\$\$|%%/g, (token: string, escaped?: string) => escaped ?? token[0]),
  );
}

/**
 * Why the installed unit cannot start this voice process, or null. A unit of an older install names a node or a program that may
 * be gone, or another CLI than this one; `omc phone service install` writes it again.
 */
function unitProblem(): string | null {
  const [node, program] = execWordsOf(readFileSync(phoneUnitPath(), 'utf8'));
  const stale =
    node === undefined ||
    program === undefined ||
    !sameProgram(program, resolve(supervisorProgram())) ||
    !existsSync(node) ||
    !existsSync(program);
  return stale
    ? 'The phone service runs another program than this OMC, or one that is gone. Run omc phone service install, then start again.'
    : null;
}

/** Runs systemctl as the user. A missing systemctl or a failed command throws, so the caller changes nothing it cannot undo. */
export async function systemctlUser(args: readonly string[], timeoutMs = UNIT_COMMAND_TIMEOUT_MS): Promise<void> {
  try {
    await execFileAsync('systemctl', ['--user', ...args], { timeout: timeoutMs, windowsHide: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('systemctl is not available; the phone service needs systemd user units.');
    }
    throw new Error(`systemctl --user ${args.join(' ')} failed: ${(error as Error).message}`);
  }
}

/** Starts the phone unit. The supervisor it runs records its own pid, so the caller waits for the registration. */
async function startPhoneUnit(): Promise<void> {
  await systemctlUser(['start', PHONE_UNIT_NAME]);
}

/** Stops the phone unit and returns once systemd reports it stopped: the supervisor ends after the call in progress. */
async function stopPhoneUnit(): Promise<void> {
  await systemctlUser(['stop', PHONE_UNIT_NAME], STOP_LIMIT_MS);
}

/** Records this process as the voice supervisor, as startVoice records the one it spawns. A unit starts its supervisor itself, so it calls this. */
export function recordOwnPid(): void {
  recordPid(process.pid, voiceVersionDir());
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
    if (phoneUnitInstalled()) {
      const problem = unitProblem();
      if (problem !== null) throw new Error(problem);
    }
    const dir = await installOwnVersion(options.run ?? runProgram);
    // A voice process a dead supervisor left is ended first, and what its call left is cleared, so none of them runs on.
    await clearVoiceLeftovers();
    // A mark an earlier run left does not count: only the voice process this start starts can write one.
    rmSync(voiceReadyPath(), { force: true });
    writeRuntimeFile(readPhoneConfig());
    // A unit omc installed runs the supervisor, which records its own pid; systemd restarts it, so no child is watched.
    let child: ChildProcess | undefined;
    if (phoneUnitInstalled()) {
      await startPhoneUnit();
    } else {
      child = spawnSupervisor(dir, program);
      // A failed child is not an error the parent can act on any more; keep it from crashing the command.
      child.on('error', () => {});
      // Recorded at once, so a stop finds the supervisor even while the registration wait is open.
      if (child.pid !== undefined) recordPid(child.pid, dir);
    }
    const waitMs = options.readyWaitMs ?? READY_WAIT_MS;
    const pollMs = options.readyPollMs ?? READY_POLL_MS;
    const settleMs = options.readySettleMs ?? READY_SETTLE_MS;
    const spawned = child === undefined || child.pid !== undefined;
    const registered = spawned && (await awaitRegistration(child, waitMs, pollMs));
    const record = registered ? runningRecord() : null;
    if (record === null || !(await staysRegistered(settleMs, pollMs))) {
      // Stopped, so the supervisor restarts nothing; a supervisor that already exited has nothing to stop.
      await stopVoice();
      const log = voiceLogPlace();
      throw new Error(
        registered
          ? `The voice process stopped after it registered with LiveKit; its log is ${log}.`
          : `The voice process did not register with LiveKit; its log is ${log}.`,
      );
    }
    child?.unref();
    return { pid: record.pid, alreadyRunning: false };
  } finally {
    releaseFileLockSync(lock);
  }
}

/**
 * Stops the voice process and waits until it is gone. The supervisor passes the stop on to the call in progress and ends
 * after it, so this can take up to STOP_WAIT_MS.
 */
export async function stopVoice(): Promise<void> {
  // A unit omc installed is stopped by systemd: its stop is final, where a SIGTERM to its supervisor would be restarted.
  if (phoneUnitInstalled()) await stopPhoneUnit();
  const record = runningRecord();
  if (record !== null) {
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    const deadline = Date.now() + STOP_LIMIT_MS;
    while (runningRecord() !== null) {
      if (Date.now() >= deadline) throw new Error('The voice process did not stop.');
      await sleep(STOP_POLL_MS);
    }
  }
  // A supervisor that died may have left its voice process running; the stop ends that one too.
  await endOrphanVoice();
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

/** The bridge files that hold the pid of the voice process of a call in progress: an outgoing call and an incoming one. */
const CALL_PID_FILES = ['call', 'incoming-call'] as const;

/**
 * True while a bridge file in `bridgeDir` names a process that can be signalled: a call is in progress. A pid of another user
 * (EPERM) is not a call, as in bridge.py. The session driver asks the same question of the bridge folder it runs with.
 */
export function callActiveIn(bridgeDir: string): boolean {
  return CALL_PID_FILES.some((name) => callPidAlive(join(bridgeDir, name)));
}

/** True while a call is in progress on the phone's bridge folder. */
export function callActive(): boolean {
  return callActiveIn(phonePaths().bridgeDir);
}

/** True when the file holds a pid that can be signalled. A missing or unreadable file is no call. */
function callPidAlive(file: string): boolean {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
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

/**
 * State of the OMC services installed by `omc service install`: the unit file that the service manager runs, and the record
 * the program start (scripts/service-launch.mjs) keeps in <home>/.omc/services/<name>.json.
 *
 * serviceOwns() answers the session-start hook: a service that runs a daemon owns it, so the hook does not start a second one.
 * Every read failure answers as if the service did not exist, which is the behaviour before services existed.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { currentProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../team/team-owner-epoch.js';
import { UNIT_MARKER } from './units.js';
import { taskInstalled, taskPath } from './windows-task.js';

/** A program start that exited this recently still counts as owning its service: the next child is about to start. */
const RECENT_EXIT_MS = 60_000;

export type ServiceStateName = 'running' | 'done' | 'exited' | 'gave up' | 'not installed' | 'unknown';

export interface ServiceState {
  pid: number | null;
  start_identity: string | null;
  started_at: string | null;
  version: string | null;
  failures: string[];
  last_exit: number | null;
  last_exit_at: string | null;
  stopped_at: string | null;
  gave_up_at: string | null;
  reason: string | null;
}

export interface ServiceStatus {
  state: ServiceStateName;
  reason: string | null;
  log: string | null;
}

/** The user's home directory as the environment names it: USERPROFILE then HOME on Windows, HOME elsewhere. Mirrors getUserHomeDir() in src/utils/paths.ts. */
function userHomeDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') return env.USERPROFILE || env.HOME || homedir();
  return env.HOME || homedir();
}

/** The directory of the service records and logs: <home>/.omc/services, whatever OMC_STATE_DIR says. */
export function servicesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(userHomeDir(env), '.omc', 'services');
}

export function serviceStatePath(name: string): string {
  return join(servicesDir(), `${name}.json`);
}

function unitPath(name: string): string | null {
  if (process.platform === 'linux') return join(homedir(), '.config', 'systemd', 'user', `omc-${name}.service`);
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'LaunchAgents', `com.oh-my-claudecode.${name}.plist`);
  return null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** null when the record does not exist; throws when it exists but cannot be read or parsed. */
function readServiceState(name: string): ServiceState | null {
  const path = serviceStatePath(name);
  if (!existsSync(path)) return null;
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${path} is not a JSON object`);
  const record = raw as Record<string, unknown>;
  return {
    pid: numberOrNull(record.pid),
    start_identity: stringOrNull(record.start_identity),
    started_at: stringOrNull(record.started_at),
    version: stringOrNull(record.version),
    failures: Array.isArray(record.failures) ? record.failures.filter((item): item is string => typeof item === 'string') : [],
    last_exit: numberOrNull(record.last_exit),
    last_exit_at: stringOrNull(record.last_exit_at),
    stopped_at: stringOrNull(record.stopped_at),
    gave_up_at: stringOrNull(record.gave_up_at),
    reason: stringOrNull(record.reason),
  };
}

/** True when the recorded program start is still the live process: same pid and same start identity. */
function programAlive(state: ServiceState): boolean {
  if (state.pid === null || state.start_identity === null) return false;
  return currentProcessStartIdentity(state.pid, PROCESS_START_PROBE_TIMEOUT_MS) === state.start_identity;
}

function exitedRecently(lastExitAt: string | null): boolean {
  if (lastExitAt === null) return false;
  const age = Date.now() - Date.parse(lastExitAt);
  return age >= 0 && age < RECENT_EXIT_MS;
}

/** True when the unit file of this service exists and carries the OMC marker in its first lines. */
export function serviceInstalled(name: string): boolean {
  if (process.platform === 'win32') return taskInstalled(name);
  const path = unitPath(name);
  if (path === null) return false;
  try {
    return readFileSync(path, 'utf8').split('\n', 3).some((line) => line.includes(UNIT_MARKER));
  } catch {
    return false;
  }
}

/**
 * True when the service program owns its daemon: it has not given up or been stopped, and either the recorded program start
 * is alive or it exited less than a minute ago (between a code-75 exit and the next child). Any read failure returns false.
 */
export function serviceOwns(name: string): boolean {
  try {
    const state = readServiceState(name);
    if (state === null || state.gave_up_at !== null || state.stopped_at !== null) return false;
    return programAlive(state) || exitedRecently(state.last_exit_at);
  } catch {
    return false;
  }
}

/** The command or file that shows the log of a service. Linux has a journal, Windows writes a log file next to the records, elsewhere the state record lists the failures. */
function logOf(name: string): string {
  if (process.platform === 'linux') return `journalctl --user -u omc-${name}`;
  if (process.platform === 'win32') return join(servicesDir(), `${name}.log`);
  return serviceStatePath(name);
}

export function serviceStatus(name: string): ServiceStatus {
  const log = logOf(name);
  let installed: boolean;
  try {
    installed = serviceInstalled(name);
  } catch (error) {
    return { state: 'unknown', reason: `cannot query ${taskPath(name)}: ${(error as Error).message}`, log };
  }
  if (!installed) return { state: 'not installed', reason: `no unit file for ${name}`, log: null };
  let state: ServiceState | null;
  try {
    state = readServiceState(name);
  } catch {
    return { state: 'unknown', reason: `cannot read ${serviceStatePath(name)}`, log };
  }
  if (state === null) return { state: 'unknown', reason: 'the service has not recorded a start yet', log };
  if (state.gave_up_at !== null) {
    return { state: 'gave up', reason: state.reason ?? `gave up at ${state.gave_up_at}`, log };
  }
  if (state.stopped_at !== null) return { state: 'exited', reason: `stopped at ${state.stopped_at}`, log };
  if (programAlive(state)) return { state: 'running', reason: null, log };
  if (state.last_exit === null) {
    if (state.last_exit_at === null) return { state: 'unknown', reason: 'no exit recorded', log };
    return { state: 'exited', reason: `stopped by a signal or a start error at ${state.last_exit_at}`, log };
  }
  if (name === 'recover' && state.last_exit === 0) return { state: 'done', reason: null, log };
  return { state: 'exited', reason: `last exit code ${state.last_exit} at ${state.last_exit_at ?? 'unknown time'}`, log };
}

/**
 * The phone as a systemd user service on Linux. `omc-phone.service` runs the supervisor (`phone supervise`), so the voice
 * process starts at login (at boot with linger) and the supervisor starts again 5 s after it exits. The unit is written the
 * way `omc service` writes its units (src/features/service/units.ts): the same directory and the OMC marker, and only a file
 * that carries the marker is ever replaced or removed. The unit holds no keys; the supervisor reads secrets.env itself.
 * A stop waits for the call in progress, and a restart signals the supervisor only (KillMode=process).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, resolve } from 'node:path';
import { stableNodePath, UNIT_MARKER } from '../features/service/units.js';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { phoneEnabled, readPhoneConfig } from './config.js';
import { servicePinProblem } from './incoming-call.js';
import {
  EXTERNAL_REFUSED,
  PHONE_UNIT_NAME,
  STOP_LIMIT_MS,
  SUPERVISOR_REFUSED_EXIT,
  execWordsOf,
  phoneUnitInstalled,
  phoneUnitPath,
  systemctlUser,
  voiceRunning,
  voiceVersionDir,
} from './process.js';
import { RESTART_DELAY_MS } from './supervisor.js';

const UNSUPPORTED =
  'The phone service is a systemd user service and runs on Linux only. On macOS and Windows, start the phone with omc phone start.';
const QUERY_TIMEOUT_MS = 30_000;
const SAFE_WORD = /^[A-Za-z0-9_./:=@+,-]+$/;
/**
 * Shell variables the unit carries: the ones the voice process and the session read through their environment. The secrets
 * switches and the folder names are not secrets: the helper reads its command from the config folder, and 1Password reads its
 * token file from OMC_HOME. No secret value belongs in this list.
 */
const CARRIED_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'OMC_HOME',
  'OMC_STATE_DIR',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR',
  'OMC_CLAUDE_CONFIG_DIR',
  'OMC_SECRETS_HELPER',
  'OMC_SECRETS_OP',
  'OMC_COORDINATOR_MCP_ROOTS',
] as const;

export interface EnableResult {
  unit: string;
  /** False when the unit file already held this content. */
  changed: boolean;
  /** True when the running service was asked to restart: its call, if any, ends first. */
  restarting: boolean;
  /** True when lingering is on, so the service also starts at boot; otherwise it starts at login. */
  startsAtBoot: boolean;
  /** Set when the incoming calls are on and the PIN the service reads is missing from secrets.env; null otherwise. */
  warning: string | null;
}

export interface DisableResult {
  unit: string;
  removed: boolean;
  reason: string | null;
}

export interface PhoneServiceStatus {
  state: 'not installed' | 'not written by omc' | 'running' | 'stopped' | 'unknown';
  unit: string;
  enabled: boolean;
  /** Why the state needs a word: a program the unit starts is gone, a query failed, or the unit is not ours. */
  reason: string | null;
}

function assertLinux(): void {
  if (process.platform !== 'linux') throw new Error(UNSUPPORTED);
}

function assertOneLine(value: string): void {
  if (/[\r\n]/.test(value)) throw new Error('phone service unit values must be a single line');
}

/** One ExecStart word. Quoted when it is not plain; `$` and `%` are doubled so systemd does not expand them. */
function execWord(value: string): string {
  assertOneLine(value);
  if (SAFE_WORD.test(value)) return value;
  return `"${value.replace(/[\\"$%]/g, (c) => (c === '$' || c === '%' ? c + c : `\\${c}`))}"`;
}

/** One Environment= assignment, always quoted so spaces survive; `%` is doubled. */
function environmentLine([key, value]: [string, string]): string {
  const assignment = `${key}=${value}`;
  assertOneLine(assignment);
  return `Environment="${assignment.replace(/[\\"%]/g, (c) => (c === '%' ? '%%' : `\\${c}`))}"`;
}

/** The environment of the unit: OMC_PHONE=1, which `phone supervise` requires, and the carried shell variables. */
function unitEnvironment(shell: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = { OMC_PHONE: '1' };
  for (const name of CARRIED_ENV) {
    const value = shell[name];
    if (value !== undefined && value !== '') env[name] = value;
  }
  return env;
}

function unitText(node: string, program: string, env: Readonly<Record<string, string>>): string {
  const execStart = [node, program, 'phone', 'supervise'].map(execWord).join(' ');
  const lines = [
    `# ${UNIT_MARKER}`,
    '[Unit]',
    'Description=OMC phone (voice supervisor)',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execStart}`,
    ...Object.entries(env).map(environmentLine),
    // Only the supervisor is signalled on a stop or restart. It passes the stop on to the call in progress, so the call
    // ends first; the sessions and the command sends are not signalled.
    'KillMode=process',
    // The supervisor kills the voice process when the stop limit runs out; systemd gives up on the supervisor only after
    // that, so the voice process is never left running. A voice process that a dead supervisor left is ended by the next
    // supervisor before it starts its own (clearVoiceLeftovers).
    `TimeoutStopSec=${STOP_LIMIT_MS / 1000}`,
    'Restart=always',
    `RestartSec=${RESTART_DELAY_MS / 1000}`,
    // The supervisor exits with 78 when it cannot run at all (the phone is off, external models are disabled, no version is
    // installed); systemd then stops the unit instead of starting it again every few seconds.
    `RestartPreventExitStatus=${SUPERVISOR_REFUSED_EXIT}`,
    '',
    '[Install]',
    'WantedBy=default.target',
  ];
  return `${lines.join('\n')}\n`;
}

/** True when loginctl reads Linger=yes. Any failure reads as off, which only changes the note about boot. */
function lingerOn(): boolean {
  const result = spawnSync('loginctl', ['show-user', userInfo().username, '--property=Linger', '--value'], {
    encoding: 'utf8',
    timeout: QUERY_TIMEOUT_MS,
    windowsHide: true,
  });
  return result.status === 0 && result.stdout.trim() === 'yes';
}

/** Puts back what an install replaced; a first install leaves no unit and no enable link behind. */
async function undoInstall(path: string, previous: string | null): Promise<void> {
  if (previous === null) {
    await systemctlUser(['disable', PHONE_UNIT_NAME]).catch(() => undefined);
    rmSync(path, { force: true });
  } else {
    atomicWriteFileSync(path, previous);
  }
  await systemctlUser(['daemon-reload']).catch(() => undefined);
}

/** The reason when the unit starts a program that is gone, as after an update that moved the CLI. Null when both exist. */
function staleProgramOf(unit: string): string | null {
  const [node, program] = execWordsOf(unit);
  for (const path of [node, program]) {
    if (path !== undefined && !existsSync(path)) {
      return `The program in the unit does not exist: ${path}. Run omc phone service install again.`;
    }
  }
  return null;
}

/**
 * Writes the unit, reloads systemd, enables the unit and starts it. A unit with the same content is only started; a changed
 * unit is restarted, and the restart returns at once while the call in progress, if any, ends first. Refused on macOS and
 * Windows, when the phone is off, when external models are disabled, when the phone is not installed, when a voice process
 * from omc phone start runs (it would run twice), and when the unit path holds a file that omc did not write. A failure
 * puts back the file it replaced. With the incoming calls on, the result carries a warning when secrets.env has no PIN.
 */
export async function enablePhoneService(): Promise<EnableResult> {
  assertLinux();
  if (!phoneEnabled()) throw new Error('The phone is off. Set OMC_PHONE=1 and run omc phone service install again.');
  if (isExternalLLMDisabled()) throw new Error(EXTERNAL_REFUSED);
  // The supervisor needs an installed version; refusing here keeps the unit from restarting every 5 s without one.
  voiceVersionDir();
  // A voice process from omc phone start would run twice beside the unit. The unit's own supervisor is replaced by a restart.
  if (voiceRunning() && !phoneUnitInstalled()) {
    throw new Error('A voice process that omc phone start runs is still running. Run omc phone stop, then install the service.');
  }
  const program = process.argv[1];
  if (program === undefined || program === '') {
    throw new Error('The phone service cannot be written: the program path is missing from the process arguments.');
  }
  const path = phoneUnitPath();
  if (existsSync(path) && !phoneUnitInstalled()) {
    throw new Error(`${path} was not written by omc; left as it is.`);
  }
  const warning = readPhoneConfig().incomingCall ? servicePinProblem() : null;
  const text = unitText(stableNodePath(), resolve(program), unitEnvironment(process.env));
  const previous = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const changed = previous !== text;
  const restarting = changed && previous !== null;
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, text);
  try {
    await systemctlUser(['daemon-reload']);
    await systemctlUser(['enable', PHONE_UNIT_NAME]);
    if (restarting) await systemctlUser(['restart', '--no-block', PHONE_UNIT_NAME]);
    else await systemctlUser(['start', PHONE_UNIT_NAME]);
  } catch (error) {
    await undoInstall(path, previous);
    throw error;
  }
  return { unit: path, changed, restarting, startsAtBoot: lingerOn(), warning };
}

/**
 * Disables the unit, stops it and removes the file, in that order, so the stop happens while the file still exists. The stop
 * waits for the call in progress: the supervisor ends after it. A unit that omc did not write is left as it is.
 */
export async function disablePhoneService(): Promise<DisableResult> {
  assertLinux();
  const path = phoneUnitPath();
  if (!existsSync(path)) return { unit: path, removed: false, reason: 'not installed' };
  if (!phoneUnitInstalled()) return { unit: path, removed: false, reason: 'not written by omc; left as it is' };
  await systemctlUser(['disable', PHONE_UNIT_NAME]);
  await systemctlUser(['stop', PHONE_UNIT_NAME], STOP_LIMIT_MS);
  rmSync(path, { force: true });
  await systemctlUser(['daemon-reload']);
  return { unit: path, removed: true, reason: null };
}

/** The state of the unit: whether omc wrote it, whether systemd runs it, whether it starts at login, and whether its program exists. */
export async function phoneServiceStatus(): Promise<PhoneServiceStatus> {
  assertLinux();
  const unit = phoneUnitPath();
  if (!existsSync(unit)) return { state: 'not installed', unit, enabled: false, reason: null };
  if (!phoneUnitInstalled()) return { state: 'not written by omc', unit, enabled: false, reason: 'left as it is' };
  const stale = staleProgramOf(readFileSync(unit, 'utf8'));
  const options = { encoding: 'utf8' as const, timeout: QUERY_TIMEOUT_MS, windowsHide: true };
  const active = spawnSync('systemctl', ['--user', 'is-active', PHONE_UNIT_NAME], options);
  if (active.error) return { state: 'unknown', unit, enabled: false, reason: stale ?? 'systemctl is not available' };
  const enabled = spawnSync('systemctl', ['--user', 'is-enabled', PHONE_UNIT_NAME], options).stdout.trim() === 'enabled';
  const word = active.stdout.trim();
  if (word === 'active' || word === 'reloading') return { state: 'running', unit, enabled, reason: stale };
  if (word === 'inactive' || word === 'failed') return { state: 'stopped', unit, enabled, reason: stale };
  return { state: 'unknown', unit, enabled, reason: stale ?? (active.stderr.trim() || `unit state: ${word}`) };
}

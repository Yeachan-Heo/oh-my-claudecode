/**
 * Which omc code the background daemons should run. An installed package announces its root here; a running daemon
 * compares that announcement with the code it runs and may hand off to the newer code. Everything here is off unless
 * OMC_DAEMON_HANDOFF=1, so with the variable unset, 0 or any other value the behaviour is the pre-handoff one. Both callers
 * of unversionedDaemons check the switch first, so its restart notes are off too. The one exception is a service run
 * (OMC_SERVICE=1): serviceUpdate also reports this process's own code when the OMC_* block of settings.json changed.
 *
 * Imports: atomicWriteJsonSync from the same layer; compareVersions, getGlobalOmcStatePath, getPackageDir and
 * userSettingsEnv from src/utils (allowed from src/lib); isProcessAlive and getProcessStartIdentitySync from src/platform (allowed). None of them loads a
 * higher layer.
 */
import { execFile, type ChildProcess } from 'child_process';
import { existsSync, readFileSync, realpathSync } from 'fs';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { getProcessStartIdentitySync, isProcessAlive } from '../platform/process-utils.js';
import { getPackageDir } from '../utils/package-dir.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { compareVersions } from '../utils/semver-compare.js';
import { userSettingsEnv } from '../utils/user-settings-env.js';
import { atomicWriteJsonSync } from './atomic-write.js';

export interface DaemonCode {
  version: string;
  root: string;
  source: string;
  announcedAt: string;
}

/** Exit status of a service-run process that stops so the service starts the newer code. */
export const SERVICE_RESTART_EXIT = 75;

/** Exit status of a service-run foreground process that finds its daemon already running; the service waits and tries again. */
export const SERVICE_BUSY_EXIT = 76;

const UNKNOWN = 'unknown';
const PLUGIN_PREFIX = 'plugin:';
const PLUGIN_PACKAGE_KEY = 'oh-my-claudecode@omc';
const REJECT_MS = 10 * 60_000;
const SERVICE_PROBE_INTERVAL_MS = 60_000;
const SERVICE_PROBE_LIMIT_MS = 5_000;
const LOAD_LIMIT_MS = 30_000;
const SUCCESSOR_WAIT_MS = 5_000;
const PACKAGE_SEARCH_DEPTH = 6;

function handoffOn(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_DAEMON_HANDOFF === '1';
}

function daemonCodeFile(): string {
  return getGlobalOmcStatePath('daemon-code.json');
}

function readPackageVersion(root: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.length > 0 ? parsed.version : null;
  } catch {
    return null;
  }
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Version of the code this process runs; read once at load. */
export const RUNNING_VERSION: string = readPackageVersion(getPackageDir()) ?? UNKNOWN;

/**
 * The string values of the OMC_* block of the user's settings.json as JSON, with the names sorted so that a reordered file
 * keeps the same block. Values that are not strings are left out, as service-launch.mjs leaves them out. Null when the file
 * cannot be read.
 */
function settingsFingerprint(): string | null {
  const { env, problem } = userSettingsEnv();
  if (problem !== undefined) return null;
  const block: Record<string, string> = {};
  for (const name of Object.keys(env).sort()) {
    const value = env[name];
    if (name.startsWith('OMC_') && typeof value === 'string') block[name] = value;
  }
  return JSON.stringify(block);
}

/**
 * The settings fingerprint when a service run started; null otherwise, so nothing reads settings.json outside a service. An
 * unreadable file gives the empty block, the form settingsFingerprint gives for a file with no OMC_* text values.
 */
const SETTINGS_AT_START: string | null = process.env.OMC_SERVICE === '1' ? (settingsFingerprint() ?? '{}') : null;

/**
 * Where a code root came from. A root in the plugin cache layout <plugins>/cache/<marketplace>/<plugin>/<version>
 * belongs to the plugin registry <plugins>/installed_plugins.json; any other root is a package.
 */
export function codeSource(root: string): string {
  const real = realOrResolved(root);
  const cacheDir = dirname(dirname(dirname(real)));
  if (basename(cacheDir) === 'cache') {
    return `${PLUGIN_PREFIX}${join(dirname(cacheDir), 'installed_plugins.json')}`;
  }
  return `package:${real}`;
}

interface PluginEntry {
  version: string;
  installPath: string;
}

function isPluginEntry(value: unknown): value is PluginEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<PluginEntry>;
  return typeof entry.version === 'string' && typeof entry.installPath === 'string';
}

/** The oh-my-claudecode@omc entries of an installed-plugins registry; an unreadable registry has none. */
function pluginEntries(registry: string): PluginEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(registry, 'utf8')) as { plugins?: unknown };
    const plugins = (parsed.plugins ?? parsed) as Record<string, unknown>;
    const entries = plugins[PLUGIN_PACKAGE_KEY];
    return Array.isArray(entries) ? entries.filter(isPluginEntry) : [];
  } catch {
    return [];
  }
}

/** True when `real` is the install path of an entry whose version is the newest in the registry. */
function isNewestPluginRoot(registry: string, real: string): boolean {
  const entries = pluginEntries(registry);
  if (entries.length === 0) return false;
  const newest = entries.map((entry) => entry.version).reduce((best, version) => (compareVersions(version, best) > 0 ? version : best));
  return entries.some((entry) => compareVersions(entry.version, newest) === 0 && realOrResolved(entry.installPath) === real);
}

function readDaemonCode(): DaemonCode | null {
  try {
    const parsed = JSON.parse(readFileSync(daemonCodeFile(), 'utf8')) as Partial<DaemonCode> | null;
    if (
      parsed !== null &&
      typeof parsed.version === 'string' &&
      typeof parsed.root === 'string' &&
      typeof parsed.source === 'string' &&
      typeof parsed.announcedAt === 'string'
    ) {
      return parsed as DaemonCode;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Record the code at `root` as the one to run. Skipped unless OMC_DAEMON_HANDOFF=1 in `env`, when the root has no
 * version, or when a plugin root is not the newest entry of its registry. A record from another source is replaced only
 * by a higher version or when its own root no longer has the recorded version. Throws if the state file cannot be
 * written with private mode; callers catch that.
 */
export function announceDaemonCode(root: string, env: NodeJS.ProcessEnv = process.env): 'written' | 'unchanged' | 'skipped' {
  if (!handoffOn(env)) return 'skipped';
  const version = readPackageVersion(root);
  if (version === null) return 'skipped';
  const real = realOrResolved(root);
  const source = codeSource(real);
  if (source.startsWith(PLUGIN_PREFIX) && !isNewestPluginRoot(source.slice(PLUGIN_PREFIX.length), real)) return 'skipped';
  const saved = readDaemonCode();
  if (saved !== null && saved.version === version && saved.root === real && saved.source === source) return 'unchanged';
  if (
    saved !== null &&
    saved.source !== source &&
    compareVersions(version, saved.version) <= 0 &&
    readPackageVersion(saved.root) === saved.version
  ) {
    return 'skipped';
  }
  const next: DaemonCode = { version, root: real, source, announcedAt: new Date().toISOString() };
  atomicWriteJsonSync(daemonCodeFile(), next, undefined, undefined, true);
  return 'written';
}

const rejectedAt = new Map<string, number>();

/** Hide `version` from nextDaemonCode and serviceUpdate for 10 minutes. */
export function rejectDaemonCode(version: string): void {
  rejectedAt.set(version, Date.now());
}

function isRejected(version: string): boolean {
  const at = rejectedAt.get(version);
  return at !== undefined && Date.now() - at < REJECT_MS;
}

/**
 * The announced code this process should move to, or null. `running` defaults to the code and start time of this
 * process. A higher version is always taken. A lower one is taken only when the running code's source announced it after
 * this process started, or when the running code's directory has disappeared.
 */
export function nextDaemonCode(running?: { version: string; root: string; startedAtMs: number }): DaemonCode | null {
  if (!handoffOn(process.env)) return null;
  const saved = readDaemonCode();
  if (saved === null) return null;
  const current = running ?? {
    version: RUNNING_VERSION,
    root: getPackageDir(),
    startedAtMs: Date.now() - process.uptime() * 1000,
  };
  if (saved.version === UNKNOWN || current.version === UNKNOWN || saved.version === current.version) return null;
  if (!isAbsolute(saved.root) || readPackageVersion(saved.root) !== saved.version) return null;
  if (isRejected(saved.version)) return null;
  if (compareVersions(saved.version, current.version) > 0) return saved;
  const announcedAfterStart = Date.parse(saved.announcedAt) > current.startedAtMs;
  const fromRunningSource = saved.source === codeSource(current.root) && announcedAfterStart;
  return fromRunningSource || !existsSync(current.root) ? saved : null;
}

interface ServiceProbe {
  at: number;
  key: string;
  result: Promise<{ version: string; root: string } | null>;
}

let serviceProbe: ServiceProbe | null = null;

/** Ask the service's launcher which code it would start now; asks at most once per 60 s. */
function probeService(launcher: string, name: string): Promise<{ version: string; root: string } | null> {
  return new Promise((resolveProbe) => {
    execFile(
      process.execPath,
      [launcher, name, '--which'],
      { env: process.env, encoding: 'utf8', timeout: SERVICE_PROBE_LIMIT_MS, windowsHide: true },
      (error, stdout) => {
        if (error) return resolveProbe(null);
        try {
          const parsed = JSON.parse(stdout.trim().split('\n')[0] ?? '') as { version?: unknown; root?: unknown };
          if (typeof parsed.version === 'string' && typeof parsed.root === 'string') {
            resolveProbe({ version: parsed.version, root: parsed.root });
          } else {
            resolveProbe(null);
          }
        } catch {
          resolveProbe(null);
        }
      },
    );
  });
}

/**
 * The code the service would run now, when it differs from this process and is not rejected. Only for OMC_SERVICE=1
 * with the launcher named by OMC_SERVICE_LAUNCHER and OMC_SERVICE_NAME; any failure gives null. When the OMC_* block of
 * settings.json changed since this service run started, it gives this process's own version and root, so the service
 * starts the process again and it reads the new values. That needs no OMC_DAEMON_HANDOFF.
 */
export async function serviceUpdate(): Promise<{ version: string; root: string } | null> {
  const env = process.env;
  if (env.OMC_SERVICE !== '1') return null;
  const settings = settingsFingerprint();
  if (SETTINGS_AT_START !== null && settings !== null && settings !== SETTINGS_AT_START) {
    return { version: RUNNING_VERSION, root: getPackageDir() };
  }
  if (!handoffOn(env)) return null;
  const launcher = env.OMC_SERVICE_LAUNCHER;
  const name = env.OMC_SERVICE_NAME;
  if (!launcher || !name) return null;
  const key = `${launcher}\0${name}`;
  if (serviceProbe === null || serviceProbe.key !== key || Date.now() - serviceProbe.at >= SERVICE_PROBE_INTERVAL_MS) {
    serviceProbe = { at: Date.now(), key, result: probeService(launcher, name) };
  }
  const found = await serviceProbe.result;
  if (found === null || found.version === UNKNOWN || found.version === RUNNING_VERSION) return null;
  return isRejected(found.version) ? null : found;
}

/** The version in the nearest package.json at or above `start`, searched a few levels up. */
function nearestPackageVersion(start: string): string | null {
  let dir = resolve(start);
  for (let depth = 0; depth < PACKAGE_SEARCH_DEPTH; depth++) {
    const version = readPackageVersion(dir);
    if (version !== null) return version;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const loadedModules = new Set<string>();

/**
 * Whether `modulePath` imports in a fresh node process. A success is remembered per path and package version; a failure
 * is not, so a fixed module is checked again. The child runs with OMC_CLI_SKIP_PARSE=1 so importing starts nothing.
 */
export function loadsInChild(modulePath: string, timeoutMs: number = LOAD_LIMIT_MS): Promise<boolean> {
  const version = nearestPackageVersion(dirname(modulePath));
  const key = version === null ? null : `${modulePath}\0${version}`;
  if (key !== null && loadedModules.has(key)) return Promise.resolve(true);
  const url = pathToFileURL(resolve(modulePath)).href;
  const script = `import(${JSON.stringify(url)}).then(()=>process.exit(0),()=>process.exit(1))`;
  return new Promise((resolveLoad) => {
    execFile(
      process.execPath,
      ['-e', script],
      { env: { ...process.env, OMC_CLI_SKIP_PARSE: '1' }, timeout: timeoutMs, windowsHide: true },
      (error) => {
        const loaded = error === null;
        if (loaded && key !== null) loadedModules.add(key);
        resolveLoad(loaded);
      },
    );
  });
}

type SuccessorState = 'up' | 'stopped' | 'failed';

function exitState(code: number | null, signal: NodeJS.Signals | null): SuccessorState {
  return code === 0 || signal === 'SIGTERM' ? 'stopped' : 'failed';
}

/**
 * Judge a successor started with the handoff. 'up': still running after `waitMs`. 'stopped': exited 0 or was terminated
 * with SIGTERM, which means someone stopped it on purpose. 'failed': any other exit or a spawn error.
 */
export function watchSuccessor(child: ChildProcess, waitMs: number = SUCCESSOR_WAIT_MS): Promise<SuccessorState> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(exitState(child.exitCode, child.signalCode));
  }
  return new Promise((resolveWatch) => {
    let settled = false;
    const finish = (state: SuccessorState): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolveWatch(state);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => finish(exitState(code, signal));
    const timer = setTimeout(() => finish('up'), waitMs);
    child.on('exit', onExit);
    // Kept attached after settling, so a later spawn error is not an unhandled 'error' event.
    child.on('error', () => finish('failed'));
  });
}

function jsonRecord(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The start identity the record, or its PID file, gives for `pid`: the record's own processStartIdentity (event-watch),
 * else the second line of the PID file (omc wait) when that file names the same PID. Null when neither has one.
 */
function recordedStartIdentity(record: Record<string, unknown>, pid: number, pidFile: string | null): string | null {
  const own = record.processStartIdentity;
  if (typeof own === 'string') return own;
  if (pidFile === null) return null;
  try {
    const [pidLine = '', identityLine = ''] = readFileSync(pidFile, 'utf8').split('\n');
    return parseInt(pidLine.trim(), 10) === pid && identityLine.trim() !== '' ? identityLine.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Whether the record names a process that is alive now. A PID alone can be reused by another process, so when the record
 * or its PID file names a start identity, the process holding the PID must have it. If either identity is unknown, the
 * PID alone decides.
 */
function isLiveRecord(record: Record<string, unknown> | null, pidFile: string | null = null): boolean {
  if (record === null) return false;
  const pid = record.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return false;
  const recorded = recordedStartIdentity(record, pid, pidFile);
  if (recorded === null) return true;
  const current = getProcessStartIdentitySync(pid);
  return current === null || current === recorded;
}

/**
 * The restart note for a live background daemon, or null. A record without a version field runs code whose version cannot
 * be determined; it never moves, so it is always named. A record that names a version is never named: with the switch
 * on, that daemon moves itself to the installed code.
 */
function restartNote(
  record: Record<string, unknown> | null,
  daemon: string,
  restart: string,
  pidFile: string | null = null,
): string | null {
  if (record === null || record.version !== undefined || !isLiveRecord(record, pidFile)) return null;
  return `${daemon} runs code whose version cannot be determined. Check that omc on PATH is the updated one and that OMC_DAEMON_HANDOFF=1 is set in this shell, then restart it once: ${restart}`;
}

/**
 * The restart line for event-watch. The switch OMC_EVENT_WATCH=1 is part of each command, in the syntax of `platform`: a
 * command without it stops with "is off", so a copied restart would fail. `rules` is the record's mode: 'only' restarts a
 * rules-only watcher with its own flag.
 */
function eventWatchRestart(rules: unknown, platform: NodeJS.Platform): string {
  const start = rules === 'only' ? 'start --rules-only' : 'start with the same options';
  if (platform !== 'win32') {
    return `OMC_EVENT_WATCH=1 omc event-watch stop, then OMC_EVENT_WATCH=1 omc event-watch ${start}`;
  }
  return `in cmd: set "OMC_EVENT_WATCH=1" && omc event-watch stop, then set "OMC_EVENT_WATCH=1" && omc event-watch ${start}; in PowerShell: $env:OMC_EVENT_WATCH='1'; omc event-watch stop, then $env:OMC_EVENT_WATCH='1'; omc event-watch ${start}`;
}

/**
 * One sentence per live background daemon whose record has no version field, so its code version is unknown and it needs
 * a manual restart; empty when none does. Empty unless OMC_DAEMON_HANDOFF=1.
 */
export function unversionedDaemons(): string[] {
  if (!handoffOn(process.env)) return [];
  const eventWatchRecord = jsonRecord(getGlobalOmcStatePath('event-watch', 'daemon.json'));
  return [
    restartNote(
      jsonRecord(getGlobalOmcStatePath('rate-limit-daemon.json')),
      'omc wait',
      'omc wait --stop, then omc wait --start',
      getGlobalOmcStatePath('rate-limit-daemon.pid'),
    ),
    restartNote(eventWatchRecord, 'omc event-watch', eventWatchRestart(eventWatchRecord?.rules, process.platform)),
    restartNote(
      jsonRecord(getGlobalOmcStatePath('pr-watch', 'daemon.pid')),
      'omc pr-watch daemon',
      'omc pr-watch daemon stop, then omc pr-watch daemon start',
    ),
  ].filter((note): note is string => note !== null);
}

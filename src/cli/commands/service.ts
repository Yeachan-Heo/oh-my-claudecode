/**
 * `omc service`: runs the background OMC processes as user services. Linux writes systemd user units and macOS launchd
 * agents, and Windows writes Task Scheduler tasks; the unit files come from src/features/service/units.ts and
 * src/features/service/windows-task.ts, and the program start they run is scripts/service-launch.mjs.
 * Only unit files that carry the OMC marker are ever removed.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { globalStateRoot } from '../../../scripts/lib/session-recover.mjs';
import { applyChanges, loadPanel } from '../../features/feature-panel/panel.js';
import { serviceInstalled, serviceStatePath, serviceStatus } from '../../features/service/status.js';
import { renderUnit, type ServiceName, UNIT_MARKER } from '../../features/service/units.js';
import { installTask, queryTaskXml, taskPath, uninstallTask } from '../../features/service/windows-task.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getPackageDir } from '../../utils/package-dir.js';

const NAMES: readonly ServiceName[] = ['wait', 'recover', 'event-watch', 'reply-listener'];
const COMMAND_TIMEOUT_MS = 30_000;
const UNSUPPORTED = 'omc service supports Linux (systemd), macOS (launchd) and Windows (Task Scheduler).';
const USAGE = [
  'Usage:',
  '  omc service install <name...> [-- <event-watch arguments>]',
  '  omc service uninstall <name...>',
  '  omc service status [--json]',
  `Names: ${NAMES.join(', ')}`,
].join('\n');

type UnitPlatform = 'linux' | 'darwin';
type Platform = UnitPlatform | 'win32';

function currentPlatform(): Platform | null {
  if (process.platform === 'linux') return 'linux';
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'win32') return 'win32';
  return null;
}

function isServiceName(value: string): value is ServiceName {
  return (NAMES as readonly string[]).includes(value);
}

function unitPathOf(name: ServiceName, platform: UnitPlatform): string {
  if (platform === 'linux') return join(homedir(), '.config', 'systemd', 'user', `omc-${name}.service`);
  return join(homedir(), 'Library', 'LaunchAgents', `com.oh-my-claudecode.${name}.plist`);
}

function unitLabel(name: ServiceName, platform: UnitPlatform): string {
  return platform === 'linux' ? `omc-${name}.service` : `com.oh-my-claudecode.${name}`;
}

function servicesDir(): string {
  return join(globalStateRoot(), 'services');
}

/** The Claude Code plugin cache: a package installed there is not recorded for the services. */
function pluginBase(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || process.env.OMC_CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
  return join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
}

function run(file: string, args: string[]): void {
  execFileSync(file, args, { stdio: 'pipe', timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
}

/** True only when loginctl reads Linger=no: the user's services then start at login, not at boot. */
function lingerOff(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const value = execFileSync('loginctl', ['show-user', userInfo().username, '--property=Linger', '--value'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: COMMAND_TIMEOUT_MS,
      windowsHide: true,
    }).trim();
    return value === 'no';
  } catch {
    return false;
  }
}

function sessionRecordingOn(): boolean {
  try {
    return loadPanel().features.find((view) => view.id === 'recover')?.state === 'on';
  } catch {
    return false;
  }
}

/**
 * `install recover` turns session recording on first, through the feature panel, the same way `omc features enable recover`
 * does. Returns false, after printing why, when recording is still off, so that no unit is written.
 */
async function enableSessionRecording(): Promise<boolean> {
  const before = loadPanel().features.find((view) => view.id === 'recover');
  if (before === undefined) {
    console.error('The recover feature is not in the feature panel.');
    return false;
  }
  if (before.state !== 'on') {
    const [result] = await applyChanges([{ target: { feature: 'recover' }, to: 'on', expected: before.revision }]);
    if (result.status === 'refused' || result.status === 'failed' || result.status === 'skipped') {
      console.error(result.message);
      return false;
    }
  }
  if (!sessionRecordingOn()) {
    console.error('Session recording is still off here, so recover will find nothing. See: omc features show recover');
    return false;
  }
  console.log('Session recording is on (OMC_RECOVER=1 in settings.json). Sessions that are already open are covered after you restart them.');
  return true;
}

/** Stops the background process of the same name, so that the service starts the only one. */
async function stopRunning(name: ServiceName): Promise<void> {
  if (name === 'wait') {
    const { stopDaemon } = await import('../../features/rate-limit-wait/daemon.js');
    stopDaemon();
  } else if (name === 'event-watch') {
    const { stopBackground } = await import('../../features/event-watch/daemon.js');
    stopBackground();
  } else if (name === 'reply-listener') {
    const { stopReplyListener } = await import('../../notifications/reply-listener.js');
    await stopReplyListener();
  }
}

function activate(name: ServiceName, platform: UnitPlatform, unitPath: string): void {
  if (platform === 'linux') {
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', '--now', `omc-${name}.service`]);
    return;
  }
  const domain = `gui/${process.getuid?.() ?? 0}`;
  try {
    run('launchctl', ['bootout', `${domain}/com.oh-my-claudecode.${name}`]);
  } catch {
    // Not loaded yet: nothing to replace.
  }
  run('launchctl', ['bootstrap', domain, unitPath]);
}

function deactivate(name: ServiceName, platform: UnitPlatform): void {
  try {
    if (platform === 'linux') {
      run('systemctl', ['--user', 'disable', '--now', `omc-${name}.service`]);
    } else {
      run('launchctl', ['bootout', `gui/${process.getuid?.() ?? 0}/com.oh-my-claudecode.${name}`]);
    }
  } catch {
    // Not loaded: the unit file is removed all the same.
  }
}

/** The unit file or Windows task of a service when one exists and omc service did not write it: its path or task name. */
function foreignUnitOf(name: ServiceName, platform: Platform): string | null {
  if (platform === 'win32') {
    const xml = queryTaskXml(name);
    return xml !== null && !xml.includes(UNIT_MARKER) ? taskPath(name) : null;
  }
  const path = unitPathOf(name, platform);
  return existsSync(path) && !serviceInstalled(name) ? path : null;
}

async function installServices(names: ServiceName[], childArgs: string[]): Promise<number> {
  const platform = currentPlatform();
  if (platform === null) {
    console.error(UNSUPPORTED);
    return 1;
  }
  const other = names.find((name) => name !== 'event-watch');
  if (childArgs.length > 0 && other !== undefined) {
    console.error(`${other} takes no arguments after its name`);
    return 2;
  }
  // Every name is checked before anything is stopped, written or switched on, so a refusal changes nothing.
  for (const name of names) {
    const foreign = foreignUnitOf(name, platform);
    if (foreign !== null) {
      console.error(`${foreign} was not written by omc service. Nothing was changed: move it aside, then install again.`);
      return 2;
    }
  }
  if (names.includes('recover') && !(await enableSessionRecording())) return 2;

  const source = join(getPackageDir(), 'scripts', 'service-launch.mjs');
  if (!existsSync(source)) {
    console.error(`cannot find the service launcher: ${source}`);
    return 1;
  }
  const dir = servicesDir();
  mkdirSync(dir, { recursive: true });
  const launcher = join(dir, 'launch.mjs');
  copyFileSync(source, launcher);

  const packageDir = getPackageDir();
  for (const name of names) {
    await stopRunning(name);
    // A new install starts with no failures on record.
    rmSync(serviceStatePath(name), { force: true });
    const recordPath = join(dir, `${name}.install.json`);
    if (packageDir.startsWith(pluginBase())) {
      rmSync(recordPath, { force: true });
    } else {
      writeFileSync(recordPath, `${JSON.stringify({ npmRoot: packageDir }, null, 2)}\n`);
    }

    if (platform === 'win32') {
      try {
        installTask({
          name,
          dir,
          node: process.execPath,
          launcher,
          args: name === 'event-watch' ? childArgs : [],
          env: process.env,
        });
      } catch (error) {
        console.error(`cannot start ${taskPath(name)}: ${(error as Error).message}`);
        return 1;
      }
      console.log(`Installed ${taskPath(name)}`);
      continue;
    }

    const unit = renderUnit({
      name,
      platform,
      node: process.execPath,
      launcher,
      env: process.env,
      args: name === 'event-watch' ? childArgs : [],
    });
    mkdirSync(dirname(unit.path), { recursive: true });
    writeFileSync(unit.path, unit.content);
    try {
      activate(name, platform, unit.path);
    } catch (error) {
      console.error(`cannot start ${unitLabel(name, platform)}: ${(error as Error).message}`);
      return 1;
    }
    console.log(`Installed ${unitLabel(name, platform)}: ${unit.path}`);
  }
  if (lingerOff()) {
    console.log(`Services start at login. To start them at boot, run: loginctl enable-linger ${userInfo().username}`);
  }
  return 0;
}

function uninstallServices(names: ServiceName[]): number {
  const platform = currentPlatform();
  if (platform === null) {
    console.error(UNSUPPORTED);
    return 1;
  }
  for (const name of names) {
    if (platform === 'win32') {
      try {
        const removal = uninstallTask(name, servicesDir());
        if (removal === 'absent') {
          console.log(`${taskPath(name)} is not installed`);
        } else if (removal === 'foreign') {
          console.log(`${taskPath(name)} was not written by omc service; left as it is`);
        } else {
          console.log(`Removed ${taskPath(name)}`);
          if (name === 'recover') console.log('Session recording stays on. Turn it off with: omc features disable recover');
        }
      } catch (error) {
        console.error(`cannot remove ${taskPath(name)}: ${(error as Error).message}`);
        return 1;
      }
      continue;
    }
    const path = unitPathOf(name, platform);
    if (!existsSync(path)) {
      console.log(`${unitLabel(name, platform)} is not installed`);
      continue;
    }
    if (!serviceInstalled(name)) {
      console.log(`${path} was not written by omc service; left as it is`);
      continue;
    }
    deactivate(name, platform);
    rmSync(path, { force: true });
    if (platform === 'linux') {
      try {
        run('systemctl', ['--user', 'daemon-reload']);
      } catch {
        // The unit file is gone; the next daemon-reload picks that up.
      }
    }
    console.log(`Removed ${unitLabel(name, platform)}`);
    if (name === 'recover') console.log('Session recording stays on. Turn it off with: omc features disable recover');
  }
  return 0;
}

function statusServices(json: boolean): number {
  const recording = sessionRecordingOn();
  const rows = NAMES.map((name) => {
    const status = serviceStatus(name);
    if (name === 'recover' && status.state !== 'not installed' && !recording) {
      return { name, ...status, reason: 'session recording is off; run omc features enable recover' };
    }
    return { name, ...status };
  });
  if (json) {
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }
  for (const row of rows) {
    console.log(`${row.name}: ${row.state}${row.reason ? ` (${row.reason})` : ''}`);
    if (row.log !== null && row.state !== 'not installed') console.log(`  log: ${row.log}`);
  }
  if (rows.some((row) => row.state !== 'not installed') && lingerOff()) {
    console.log(`Services start at login. To start them at boot, run: loginctl enable-linger ${userInfo().username}`);
  }
  return 0;
}

/** The env block of settings.json in the config directory; {} when the file is missing or cannot be read. */
function settingsEnvBlock(): Record<string, unknown> {
  const path = join(getClaudeConfigDir(), 'settings.json');
  try {
    if (!statSync(path).isFile()) return {};
    const data: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    const env = typeof data === 'object' && data !== null ? (data as { env?: unknown }).env : undefined;
    return typeof env === 'object' && env !== null && !Array.isArray(env) ? (env as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Sets in process.env each string value of the settings.json env block that `wanted` accepts and that the shell does not set. A
 * service child gets these from the program start, and a listener that a hook starts gets them from the session, since Claude Code
 * passes the settings.json env to hooks.
 */
function loadSettingsEnv(wanted: (name: string) => boolean): void {
  for (const [name, value] of Object.entries(settingsEnvBlock())) {
    if (wanted(name) && typeof value === 'string' && process.env[name] === undefined) process.env[name] = value;
  }
}

/** The variables that name the state root. A unit file carries them, so the services and the hooks see the same state root. */
const STATE_ROOT_ENV = ['OMC_STATE_DIR', 'OMC_HOME'];

/**
 * Before install, uninstall or status picks the state root, sets OMC_STATE_DIR and OMC_HOME from settings.json when the shell does
 * not set them. The unit files and the Windows task then carry them.
 */
function loadStateRootFromSettings(): void {
  loadSettingsEnv((name) => STATE_ROOT_ENV.includes(name));
}

/** Hidden: the reply listener's service child. A run that finds a live listener exits with SERVICE_BUSY_EXIT. */
async function runReplyListener(): Promise<number> {
  loadSettingsEnv((name) => name.startsWith('OMC_'));
  const { runReplyListenerForeground } = await import('../../notifications/reply-listener.js');
  return runReplyListenerForeground();
}

/** Hidden: the program start calls this once when it gives up, so that the user hears about it. */
async function notifyGaveUp(name: string): Promise<number> {
  if (!isServiceName(name)) {
    console.error(`unknown service: ${name}`);
    return 2;
  }
  const { getNotificationConfig } = await import('../../notifications/config.js');
  const config = getNotificationConfig();
  if (config === null) return 0;
  const { dispatchNotifications } = await import('../../notifications/dispatcher.js');
  const log = serviceStatus(name).log ?? serviceStatePath(name);
  await dispatchNotifications(config, 'script-message', {
    event: 'script-message',
    sessionId: `omc-${name}`,
    message: `Service omc-${name} gave up after repeated failures. See: ${log}`,
    timestamp: new Date().toISOString(),
  });
  return 0;
}

/** Splits `install event-watch -- --git <dir>`: the words before `--` name services, the words after it go to event-watch. */
function splitAtDash(words: readonly string[]): { names: string[]; childArgs: string[] } {
  const dash = words.indexOf('--');
  if (dash === -1) return { names: [...words], childArgs: [] };
  return { names: words.slice(0, dash), childArgs: words.slice(dash + 1) };
}

function namesOf(words: readonly string[]): ServiceName[] | null {
  if (words.length === 0) {
    console.error(USAGE);
    return null;
  }
  const names = words.filter(isServiceName);
  if (names.length !== words.length) {
    console.error(`unknown service: ${words.filter((word) => !isServiceName(word)).join(', ')}\n${USAGE}`);
    return null;
  }
  return [...new Set(names)];
}

export async function serviceCommand(args: readonly string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined) {
    console.log(USAGE);
    return 2;
  }
  switch (sub) {
    case 'help':
    case '--help':
    case '-h':
      console.log(USAGE);
      return 0;
    case 'install': {
      loadStateRootFromSettings();
      const { names: words, childArgs } = splitAtDash(rest);
      const names = namesOf(words);
      if (names === null) return 2;
      return installServices(names, childArgs);
    }
    case 'uninstall': {
      loadStateRootFromSettings();
      const names = namesOf(rest);
      if (names === null) return 2;
      return uninstallServices(names);
    }
    case 'status':
      if (rest.some((word) => word !== '--json')) {
        console.error(USAGE);
        return 2;
      }
      loadStateRootFromSettings();
      return statusServices(rest.includes('--json'));
    case 'run-reply-listener':
      return runReplyListener();
    case 'notify-gave-up':
      return notifyGaveUp(rest[0] ?? '');
    default:
      console.error(`unknown subcommand: ${sub}\n${USAGE}`);
      return 2;
  }
}

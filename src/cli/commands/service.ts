/**
 * `omc service`: runs the background OMC processes as user services. Linux writes systemd user units and macOS launchd
 * agents, and Windows writes Task Scheduler tasks; the unit files come from src/features/service/units.ts and
 * src/features/service/windows-task.ts, and the program start they run is scripts/service-launch.mjs.
 * Only unit files that carry the OMC marker are ever removed.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { applyChangesWith, loadPanelWith, withoutOldSessionValues } from '../../features/feature-panel/panel.js';
import { recordedEnv, type RecordedEnv } from '../../features/service/environment.js';
import { serviceInstalled, serviceStatePath, serviceStatus, type ServiceStatus, servicesDir } from '../../features/service/status.js';
import { renderUnit, type ServiceName, UNIT_MARKER } from '../../features/service/units.js';
import { endTask, installTask, queryTaskXml, runSchtasks, taskPath, uninstallTask } from '../../features/service/windows-task.js';
import type { NotificationPayload } from '../../notifications/types.js';
import { getPackageDir } from '../../utils/package-dir.js';
import { getPluginCacheBase } from '../../utils/paths.js';
import { userSettingsEnv } from '../../utils/user-settings-env.js';
import { commandDeps } from './features.js';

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

/** The switch of each service that has one. install turns it on in settings.json, the only file the service reads at every start. */
const SWITCHES: Partial<Record<ServiceName, { variable: string; on: string }>> = {
  recover: {
    variable: 'OMC_RECOVER',
    on: 'Session recording is on (OMC_RECOVER=1 in settings.json). Sessions that are already open are covered after you restart them.',
  },
  'event-watch': { variable: 'OMC_EVENT_WATCH', on: 'event-watch is on (OMC_EVENT_WATCH=1 in settings.json).' },
};

/**
 * Turns the switch of a service on in settings.json, through the feature panel, the same way `omc features enable` does. The shell
 * and the project files do not count: the variable is left out of the deps, and the home directory stands in for the project. Returns
 * false, after printing why, when settings.json does not hold `1` afterwards, so that no unit is written.
 */
async function enableSwitch(name: ServiceName, { variable, on }: { variable: string; on: string }): Promise<boolean> {
  const base = withoutOldSessionValues(commandDeps()).deps;
  const env = { ...base.env };
  delete env[variable];
  const deps = { ...base, env, cwd: homedir() };
  const before = loadPanelWith(deps).features.find((view) => view.id === name);
  if (before === undefined) {
    console.error(`The ${name} feature is not in the feature panel.`);
    return false;
  }
  if (before.state !== 'on') {
    const [result] = await applyChangesWith(deps, [{ target: { feature: name }, to: 'on', expected: before.revision }]);
    if (result.status === 'refused' || result.status === 'failed' || result.status === 'skipped') {
      console.error(result.message);
      return false;
    }
  }
  // The file is read again: the value that the service will see is the one that was written.
  if (userSettingsEnv().env[variable] !== '1') {
    console.error(`settings.json does not hold ${variable}=1, so ${name} would not run. See: omc features show ${name}`);
    return false;
  }
  console.log(on);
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

/** Stops the installed service of this name, so that the unit or task written next starts the only process. Nothing happens when none is installed. */
function stopService(name: ServiceName, platform: Platform): void {
  if (!serviceInstalled(name)) return;
  if (platform === 'win32') {
    endTask(taskPath(name));
  } else if (platform === 'linux') {
    run('systemctl', ['--user', 'stop', `omc-${name}.service`]);
  } else {
    try {
      run('launchctl', ['bootout', `gui/${process.getuid?.() ?? 0}/com.oh-my-claudecode.${name}`]);
    } catch {
      // Not loaded: nothing is running under this label.
    }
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

/** True when launchd has the label loaded in the domain of `target`. */
function launchdLoaded(target: string): boolean {
  try {
    run('launchctl', ['print', target]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stops and disables the service. A service that is not loaded is not an error; any other failure of the service manager throws,
 * so the caller keeps the unit file.
 */
function deactivate(name: ServiceName, platform: UnitPlatform): void {
  if (platform === 'linux') {
    run('systemctl', ['--user', 'disable', '--now', `omc-${name}.service`]);
    return;
  }
  const target = `gui/${process.getuid?.() ?? 0}/com.oh-my-claudecode.${name}`;
  try {
    run('launchctl', ['bootout', target]);
  } catch (error) {
    if (launchdLoaded(target)) throw error;
    // Not loaded: nothing is running under this label.
  }
}

/**
 * The unit file or Windows task of a service when one exists and omc service did not write it: its path or task name.
 * Throws when the Windows task cannot be read, so the caller stops before it changes anything.
 */
function foreignUnitOf(name: ServiceName, platform: Platform): string | null {
  if (platform === 'win32') {
    const xml = queryTaskXml(name);
    return xml !== null && !xml.includes(UNIT_MARKER) ? taskPath(name) : null;
  }
  const path = unitPathOf(name, platform);
  return existsSync(path) && !serviceInstalled(name) ? path : null;
}

/** The settings.json env block that install reads: its problem stops install, so that nothing is written from a broken file. */
function settingsForInstall(): { env: Record<string, unknown> } | null {
  const { env, problem } = userSettingsEnv();
  if (problem !== undefined) {
    console.error(problem);
    return null;
  }
  return { env };
}

/** What each name records, from the shell and from settings.json as it is now. */
function plansFor(names: readonly ServiceName[], launcher: string, settings: Record<string, unknown>): { name: ServiceName; env: RecordedEnv }[] {
  return names.map((name) => ({ name, env: recordedEnv(name, launcher, process.env, settings) }));
}

/** settings.json holds OMC_EVENT_WATCH with a value other than 1: the switch is off, and the service would not run. */
function eventWatchOffIn(settings: Record<string, unknown>): boolean {
  return settings.OMC_EVENT_WATCH !== undefined && settings.OMC_EVENT_WATCH !== '1';
}

/** Asks the service manager for an answer. It throws when the manager cannot be reached, so install stops before it stops a daemon. */
function checkServiceManager(platform: Platform): void {
  if (platform === 'win32') {
    runSchtasks(['/Query']);
  } else if (platform === 'linux') {
    run('systemctl', ['--user', 'show-environment']);
  } else {
    run('launchctl', ['print', `gui/${process.getuid?.() ?? 0}`]);
  }
}

/**
 * The node binary the services run: a PATH entry whose realpath is the running binary, so a Homebrew upgrade to a new
 * version directory keeps the unit valid. The entry may reach the binary through a directory link (Homebrew's opt/node@22).
 * Directories of fnm's per-shell multishells are skipped: they are removed when their shell ends, and the running binary
 * is then the stable choice.
 */
function stableNodePath(): string {
  const running = process.execPath;
  let real: string;
  try {
    real = realpathSync.native(running);
  } catch {
    return running;
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir) || dir.includes('fnm_multishells')) continue;
    const candidate = join(dir, basename(running));
    try {
      if (realpathSync.native(candidate) === real) return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return running;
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
    let foreign: string | null;
    try {
      foreign = foreignUnitOf(name, platform);
    } catch (error) {
      const where = platform === 'win32' ? taskPath(name) : unitPathOf(name, platform);
      console.error(`cannot read ${where}: ${(error as Error).message}. Nothing was changed.`);
      return 1;
    }
    if (foreign !== null) {
      console.error(`${foreign} was not written by omc service. Nothing was changed: move it aside, then install again.`);
      return 2;
    }
  }
  const source = join(getPackageDir(), 'scripts', 'service-launch.mjs');
  if (!existsSync(source)) {
    console.error(`cannot find the service launcher: ${source}. Nothing was changed.`);
    return 1;
  }
  const launcher = join(servicesDir(), 'launch.mjs');
  const before = settingsForInstall();
  if (before === null) return 2;
  const fromShell = [...new Set(plansFor(names, launcher, before.env).flatMap(({ env }) => env.fromShell))];
  if (process.env.CLAUDECODE === '1' && fromShell.length > 0) {
    console.error(
      `This is a Claude Code session, so the source of these values is not known: ${fromShell.join(', ')}. Nothing was changed. Put them in env of settings.json, or run the command in a terminal.`,
    );
    return 2;
  }
  if (names.includes('event-watch') && eventWatchOffIn(before.env)) {
    console.error('event-watch is turned off in settings.json. Nothing was changed. Run: omc features enable event-watch');
    return 2;
  }
  // In a Claude Code session the shell value may come from settings.json, so it is not a refusal there; the check below decides.
  if (names.includes('recover') && process.env.CLAUDECODE !== '1' && commandDeps().env.OMC_RECOVER === '0') {
    console.error(
      'Session recording is still off here, so recover will find nothing. OMC_RECOVER=0 is set in this shell: unset it, then install again.',
    );
    return 2;
  }
  try {
    checkServiceManager(platform);
  } catch (error) {
    console.error(`cannot reach the service manager: ${(error as Error).message}. Nothing was changed.`);
    return 1;
  }
  for (const name of names) {
    const switchOf = SWITCHES[name];
    if (switchOf !== undefined && !(await enableSwitch(name, switchOf))) return 2;
  }
  // A switch may have just been written to settings.json, so the values are read again.
  const after = settingsForInstall();
  if (after === null) return 2;
  const plans = plansFor(names, launcher, after.env);
  const node = stableNodePath();

  const dir = servicesDir();
  mkdirSync(dir, { recursive: true });
  copyFileSync(source, launcher);

  const packageDir = getPackageDir();
  for (const { name, env } of plans) {
    try {
      stopService(name, platform);
    } catch (error) {
      console.error(`cannot stop the running ${name} service: ${(error as Error).message}`);
      return 1;
    }
    await stopRunning(name);
    // A new install starts with no failures on record.
    rmSync(serviceStatePath(name), { force: true });
    const recordPath = join(dir, `${name}.install.json`);
    if (packageDir.startsWith(getPluginCacheBase())) {
      rmSync(recordPath, { force: true });
    } else {
      writeFileSync(recordPath, `${JSON.stringify({ npmRoot: packageDir }, null, 2)}\n`);
    }

    if (platform === 'win32') {
      try {
        installTask({
          name,
          dir,
          node,
          launcher,
          args: name === 'event-watch' ? childArgs : [],
          env: env.values,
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
      node,
      launcher,
      env: env.values,
      args: name === 'event-watch' ? childArgs : [],
    });
    mkdirSync(dirname(unit.path), { recursive: true });
    rmSync(unit.path, { force: true });
    writeFileSync(unit.path, unit.content, { mode: 0o600 });
    try {
      activate(name, platform, unit.path);
    } catch (error) {
      console.error(`cannot start ${unitLabel(name, platform)}: ${(error as Error).message}`);
      return 1;
    }
    console.log(`Installed ${unitLabel(name, platform)}: ${unit.path}`);
  }

  // Names only: install never prints a value. A value that settings.json sets wins, so the shell value is only reported.
  const overridden = new Set(plans.flatMap(({ env }) => env.overridden));
  const notSaved = new Set(plans.flatMap(({ env }) => env.notSaved));
  if (overridden.size > 0) console.log(`settings.json wins over this shell for: ${[...overridden].join(', ')}.`);
  if (notSaved.size > 0) {
    console.log(`Not copied from this shell: ${[...notSaved].join(', ')}. Put them in env of settings.json; the service reads it at every start.`);
    console.log('Secrets are not copied into the service. Keep notification settings in .omc-config.json.');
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
  // Every task is read before one is removed, so a failed read changes nothing. Units are removed only after the service
  // manager answers, so a dead manager cannot leave a running process whose unit file is already gone.
  if (platform === 'win32') {
    for (const name of names) {
      try {
        queryTaskXml(name);
      } catch (error) {
        console.error(`cannot read ${taskPath(name)}: ${(error as Error).message}. Nothing was changed.`);
        return 1;
      }
    }
  } else if (names.some((name) => serviceInstalled(name))) {
    try {
      checkServiceManager(platform);
    } catch (error) {
      console.error(`cannot reach the service manager: ${(error as Error).message}. Nothing was changed.`);
      return 1;
    }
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
    try {
      deactivate(name, platform);
    } catch (error) {
      console.error(`cannot stop ${unitLabel(name, platform)}: ${(error as Error).message}. Its unit file is left as it is.`);
      return 1;
    }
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

/**
 * The note for a switch that is off. A failed query or read keeps its own reason in front of the note, so the error stays
 * visible. Any other state shows only the note.
 */
function withOffNote(status: ServiceStatus, note: string): string {
  if (status.state === 'unknown' && status.reason !== null && status.reason.startsWith('cannot ')) {
    return `${status.reason}; ${note}`;
  }
  return note;
}

function statusServices(json: boolean): number {
  const settings = userSettingsEnv().env;
  const rows = NAMES.map((name) => {
    const status = serviceStatus(name);
    if (name === 'recover' && status.state !== 'not installed' && settings.OMC_RECOVER !== '1') {
      return { name, ...status, reason: withOffNote(status, 'session recording is off; run omc features enable recover') };
    }
    if (name === 'event-watch' && status.state !== 'not installed' && settings.OMC_EVENT_WATCH !== '1') {
      return {
        name,
        ...status,
        reason: withOffNote(status, 'event-watch is off in settings.json; run omc features enable event-watch'),
      };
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

/** Hidden: the reply listener's service child. A run that finds a live listener exits with SERVICE_BUSY_EXIT. */
async function runReplyListener(): Promise<number> {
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
  const payload: NotificationPayload = {
    event: 'script-message',
    sessionId: `omc-${name}`,
    message: `Service omc-${name} gave up after repeated failures. See: ${log}`,
    timestamp: new Date().toISOString(),
  };
  const result = await dispatchNotifications(config, 'script-message', payload);
  const chatQueue = await import('../../notifications/chat-outbox.js');
  if (chatQueue.chatOutboxEnabled()) {
    chatQueue.queueFailedChats(config, 'script-message', payload, undefined, result.results);
    chatQueue.ensureChatWorker();
  }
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
      const { names: words, childArgs } = splitAtDash(rest);
      const names = namesOf(words);
      if (names === null) return 2;
      return installServices(names, childArgs);
    }
    case 'uninstall': {
      const names = namesOf(rest);
      if (names === null) return 2;
      return uninstallServices(names);
    }
    case 'status':
      if (rest.some((word) => word !== '--json')) {
        console.error(USAGE);
        return 2;
      }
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

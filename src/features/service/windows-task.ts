/**
 * The Windows service of `omc service`: a Task Scheduler task `\OMC\<name>` that runs the program start
 * (scripts/service-launch.mjs, copied to <home>/.omc/services/launch.mjs) when the current user logs on. The task runs
 * without elevation and has no time limit; the program start keeps running and restarts its child itself (--restart-self).
 *
 * A task has no environment of its own, so the variables that the unit files carry on Linux and macOS go to
 * <home>/.omc/services/<name>.env.json. The task passes that file with --env-file, and the program start merges it before
 * it picks the code or the state directory.
 */

import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { type ServiceName, UNIT_MARKER } from './units.js';

/** Runs schtasks with the given arguments and returns its output as bytes; throws when it exits non-zero. */
export type Schtasks = (args: readonly string[]) => Buffer;

const COMMAND_TIMEOUT_MS = 30_000;

/** The console host that runs the program start without a window, so closing a console cannot end the service. */
const HEADLESS_HOST = '%SystemRoot%\\System32\\conhost.exe';

export function runSchtasks(args: readonly string[]): Buffer {
  return execFileSync('schtasks', [...args], {
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: COMMAND_TIMEOUT_MS,
    windowsHide: true,
  });
}

const XML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

export function taskPath(name: string): string {
  return `\\OMC\\${name}`;
}

function assertOneLine(value: string): void {
  if (/[\r\n]/.test(value)) throw new Error('service task values must be a single line');
}

function xmlText(value: string): string {
  assertOneLine(value);
  return value.replace(/[&<>"']/g, (c) => XML_ENTITIES[c]);
}

/** One word of the task's command line, quoted the way the Microsoft C runtime reads it. */
function windowsArg(value: string): string {
  assertOneLine(value);
  if (/^[^\s"]+$/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** The account the task runs as: the current user, with the domain when the environment names one. */
export function taskUser(env: NodeJS.ProcessEnv): string {
  const { username } = userInfo();
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${username}` : username;
}

/** The environment file the program start reads for a service: the variables it is given, written as JSON. */
export function renderTaskEnv(env: Readonly<Record<string, string>>): string {
  return `${JSON.stringify(env, null, 2)}\n`;
}

export interface TaskXmlInput {
  name: ServiceName;
  /** The account the task logs on as, as schtasks reads it: DOMAIN\user or user. */
  user: string;
  /** node.exe that runs the program start. */
  node: string;
  /** Path of the program start, <home>/.omc/services/launch.mjs. */
  launcher: string;
  /** Path of the environment file the program start merges first, <home>/.omc/services/<name>.env.json. */
  envFile: string;
  /** Arguments after the service name; only event-watch takes any. */
  args: readonly string[];
}

/** The task definition for schtasks /Create /XML. The description carries UNIT_MARKER, so only OMC tasks are removed. */
export function renderTaskXml(input: TaskXmlInput): string {
  const user = xmlText(input.user);
  // Not checked on a live Windows host: that Task Scheduler expands %SystemRoot% in Command, that conhost.exe --headless
  // behaves as expected (the flag is undocumented), and whether schtasks /End also ends the node child.
  const commandArgs = [
    '--headless',
    windowsArg(input.node),
    windowsArg(input.launcher),
    input.name,
    '--restart-self',
    '--env-file',
    windowsArg(input.envFile),
    ...input.args.map(windowsArg),
  ].join(' ');
  const lines = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${UNIT_MARKER}</Description>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${user}</UserId>`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${user}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${HEADLESS_HOST}</Command>`,
    `      <Arguments>${xmlText(commandArgs)}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
  ];
  return `${lines.join('\r\n')}\r\n`;
}

/** schtasks reads the task file as UTF-16 with a byte order mark, as the XML declaration says. */
function utf16File(text: string): Buffer {
  return Buffer.concat([Buffer.from('\uFEFF', 'utf16le'), Buffer.from(text, 'utf16le')]);
}

/** Ends the running instance of the task; a task that is not running is not an error. */
export function endTask(path: string, schtasks: Schtasks = runSchtasks): void {
  try {
    schtasks(['/End', '/TN', path]);
  } catch {
    // Not running.
  }
}

/** schtasks writes UTF-16 with a byte order mark, UTF-16 without one, or UTF-8; this reads all three as text. */
function decodeSchtasksOutput(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  if (bytes[1] === 0x00) return bytes.toString('utf16le');
  return bytes.toString('utf8');
}

/** True when the task list, which names every task by its full path, contains the path. */
function listsTask(path: string, schtasks: Schtasks): boolean {
  const target = path.toLowerCase();
  return decodeSchtasksOutput(schtasks(['/Query', '/FO', 'CSV', '/NH']))
    .split(/\r?\n/)
    .some((line) => {
      const name = /^"([^"]*)"/.exec(line);
      return name !== null && name[1].toLowerCase() === target;
    });
}

/**
 * The XML of the task, or null when the task is not in the task list. schtasks fails the same way for a missing task and
 * for a timeout or denied access, so a failed query is reported as missing only when the list confirms it.
 */
export function queryTaskXml(name: string, schtasks: Schtasks = runSchtasks): string | null {
  try {
    return decodeSchtasksOutput(schtasks(['/Query', '/TN', taskPath(name), '/XML']));
  } catch (error) {
    if (listsTask(taskPath(name), schtasks)) throw error;
    return null;
  }
}

/** True when the task exists and was written by omc service. */
export function taskInstalled(name: string, schtasks: Schtasks = runSchtasks): boolean {
  return queryTaskXml(name, schtasks)?.includes(UNIT_MARKER) === true;
}

export interface TaskInstall {
  name: ServiceName;
  /** <home>/.omc/services: where the environment file and the task file are written. */
  dir: string;
  node: string;
  launcher: string;
  args: readonly string[];
  /** The variables the task carries, written as given to <home>/.omc/services/<name>.env.json. */
  env: Readonly<Record<string, string>>;
}

/**
 * Writes the environment file, registers the task and starts it. An older task is replaced only when omc service wrote it;
 * another task of the same name is never ended or overwritten.
 */
export function installTask(input: TaskInstall, schtasks: Schtasks = runSchtasks): void {
  const path = taskPath(input.name);
  const existing = queryTaskXml(input.name, schtasks);
  if (existing !== null && !existing.includes(UNIT_MARKER)) {
    throw new Error(`${path} was not written by omc service`);
  }
  const envFile = join(input.dir, `${input.name}.env.json`);
  rmSync(envFile, { force: true });
  writeFileSync(envFile, renderTaskEnv(input.env), { mode: 0o600 });
  const xmlPath = join(input.dir, `${input.name}.task.xml`);
  writeFileSync(
    xmlPath,
    utf16File(
      renderTaskXml({
        name: input.name,
        user: taskUser(process.env),
        node: input.node,
        launcher: input.launcher,
        envFile,
        args: input.args,
      }),
    ),
  );
  try {
    if (existing !== null) endTask(path, schtasks);
    schtasks(['/Create', '/TN', path, '/XML', xmlPath, ...(existing === null ? [] : ['/F'])]);
    schtasks(['/Run', '/TN', path]);
  } finally {
    rmSync(xmlPath, { force: true });
  }
}

export type TaskRemoval = 'removed' | 'absent' | 'foreign';

/** Ends and deletes the task when it was written by omc service, with its environment file. Other tasks stay as they are. */
export function uninstallTask(name: ServiceName, dir: string, schtasks: Schtasks = runSchtasks): TaskRemoval {
  const xml = queryTaskXml(name, schtasks);
  if (xml === null) return 'absent';
  if (!xml.includes(UNIT_MARKER)) return 'foreign';
  endTask(taskPath(name), schtasks);
  schtasks(['/Delete', '/TN', taskPath(name), '/F']);
  rmSync(join(dir, `${name}.env.json`), { force: true });
  return 'removed';
}

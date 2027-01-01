import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serviceCommand } from '../../../cli/commands/service.js';
import { serviceStatus } from '../status.js';

const schtasks = vi.hoisted(() => ({ run: (_args: readonly string[]): Buffer => Buffer.alloc(0) }));

// schtasks is a stand-in: every other program keeps its real execFileSync.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: (file: string, args: readonly string[], options: object) =>
      file === 'schtasks' ? schtasks.run(args) : actual.execFileSync(file, args as string[], options as never),
  };
});

/*
 * A Windows task whose query fails (a timeout, or access denied) is an error, not a missing task. The commands run as win32
 * with a temporary home, so they run on every platform and never touch Task Scheduler.
 */

const MARKED_TASK = '<Task><RegistrationInfo><Description>Installed by omc service</Description></RegistrationInfo></Task>';
/** The error of execFileSync when schtasks runs past its time limit. */
const TIMEOUT = Object.assign(new Error('spawnSync schtasks ETIMEDOUT'), { code: 'ETIMEDOUT' });
const MISSING = new Error('ERROR: The system cannot find the file specified.');

interface FakeTasks {
  /** Every schtasks call, by its arguments. */
  calls: string[][];
  /** Names of the tasks in \OMC\. */
  registered: Set<string>;
  /** Names whose XML query times out. The task list still names them when they are registered. */
  failing: Set<string>;
}

function taskName(args: readonly string[]): string {
  return (args[args.indexOf('/TN') + 1] ?? '').split('\\').pop() ?? '';
}

/** Answers schtasks from the fake: the XML query, the task list, and the verbs that change a task. */
function answer(fake: FakeTasks, args: readonly string[]): Buffer {
  fake.calls.push([...args]);
  if (args[0] === '/Query' && args.includes('/XML')) {
    const name = taskName(args);
    if (fake.failing.has(name)) throw TIMEOUT;
    if (!fake.registered.has(name)) throw MISSING;
    return Buffer.from(MARKED_TASK, 'utf8');
  }
  if (args[0] === '/Query') {
    const listed = [...fake.registered].map((name) => `"\\OMC\\${name}","N/A","Ready"\r\n`).join('');
    return Buffer.from(`"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","N/A","Ready"\r\n${listed}`, 'utf8');
  }
  if (args[0] === '/End') throw new Error('ERROR: The task is not running.');
  return Buffer.alloc(0);
}

const CHANGES = ['/Create', '/Run', '/End', '/Delete'];

let fake: FakeTasks;
let root: string;
let home: string;
let savedEnv: Record<string, string | undefined>;
let savedPlatform: PropertyDescriptor | undefined;
let logSpy: MockInstance;
let errorSpy: MockInstance;

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_STATE_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE'] as const;

function printed(spy: MockInstance): string {
  return spy.mock.calls.map((call) => String(call[0])).join('\n');
}

function changingCalls(): string[][] {
  return fake.calls.filter((call) => CHANGES.includes(call[0]));
}

function servicesDir(): string {
  return join(home, '.omc', 'services');
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-svc-errors-')));
  home = join(root, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), '{"env":{}}\n');
  fake = { calls: [], registered: new Set(), failing: new Set() };
  schtasks.run = (args) => answer(fake, args);
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(root, 'omc-home');
  process.env.OMC_STATE_DIR = join(root, 'state');
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  delete process.env.CLAUDECODE;
  savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
  if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform);
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('omc service install when a task query fails', () => {
  it('exits 1 with a message, and writes and changes nothing, when the query times out', async () => {
    fake.registered.add('wait');
    fake.failing.add('wait');

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(1);
    expect(printed(errorSpy)).toContain('cannot read \\OMC\\wait: spawnSync schtasks ETIMEDOUT. Nothing was changed.');
    expect(changingCalls()).toEqual([]);
    expect(existsSync(servicesDir())).toBe(false);
  });

  it('changes no name when a later name cannot be read', async () => {
    fake.registered.add('recover');
    fake.failing.add('recover');

    const code = await serviceCommand(['install', 'wait', 'recover']);

    expect(code).toBe(1);
    expect(printed(errorSpy)).toContain('cannot read \\OMC\\recover');
    expect(changingCalls()).toEqual([]);
    expect(existsSync(servicesDir())).toBe(false);
  });
});

describe('omc service uninstall when a task query fails', () => {
  it('exits 1 and removes nothing when the query of a task times out', async () => {
    fake.registered.add('wait');
    fake.failing.add('wait');

    const code = await serviceCommand(['uninstall', 'wait']);

    expect(code).toBe(1);
    expect(printed(errorSpy)).toContain('cannot read \\OMC\\wait: spawnSync schtasks ETIMEDOUT. Nothing was changed.');
    expect(changingCalls()).toEqual([]);
  });

  it('removes no task when a later task cannot be read', async () => {
    fake.registered.add('wait');
    fake.registered.add('recover');
    fake.failing.add('recover');

    const code = await serviceCommand(['uninstall', 'wait', 'recover']);

    expect(code).toBe(1);
    expect(printed(errorSpy)).toContain('cannot read \\OMC\\recover: spawnSync schtasks ETIMEDOUT. Nothing was changed.');
    expect(changingCalls()).toEqual([]);
  });

  it('says a task is not installed only when the task list confirms it', async () => {
    fake.failing.add('wait');

    const code = await serviceCommand(['uninstall', 'wait']);

    expect(code).toBe(0);
    expect(printed(logSpy)).toContain('\\OMC\\wait is not installed');
    expect(changingCalls()).toEqual([]);
  });
});

describe('omc service status when a task query fails', () => {
  it('shows the task as unknown, with the reason, and still exits 0', async () => {
    fake.registered.add('wait');
    fake.failing.add('wait');

    const code = await serviceCommand(['status', '--json']);

    expect(code).toBe(0);
    const rows = JSON.parse(printed(logSpy)) as { name: string; state: string; reason: string | null }[];
    expect(rows.find((row) => row.name === 'wait')).toMatchObject({
      state: 'unknown',
      reason: 'cannot query \\OMC\\wait: spawnSync schtasks ETIMEDOUT',
    });
    expect(rows.find((row) => row.name === 'recover')).toMatchObject({ state: 'not installed' });
  });

  it('keeps the query error as the reason when session recording is off', async () => {
    fake.registered.add('recover');
    fake.failing.add('recover');

    const code = await serviceCommand(['status', '--json']);

    expect(code).toBe(0);
    const rows = JSON.parse(printed(logSpy)) as { name: string; state: string; reason: string | null }[];
    const recover = rows.find((row) => row.name === 'recover');
    expect(recover).toMatchObject({
      state: 'unknown',
      reason: expect.stringContaining('cannot query \\OMC\\recover: spawnSync schtasks ETIMEDOUT'),
    });
    expect(recover?.reason).toContain('session recording is off');
  });

  it('reports the failed query from serviceStatus, not as a missing service', () => {
    fake.registered.add('wait');
    fake.failing.add('wait');

    expect(serviceStatus('wait')).toMatchObject({
      state: 'unknown',
      reason: expect.stringContaining('ETIMEDOUT'),
    });
  });
});

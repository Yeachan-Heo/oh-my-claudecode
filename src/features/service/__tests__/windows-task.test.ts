import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  installTask,
  renderTaskEnv,
  renderTaskXml,
  type Schtasks,
  taskInstalled,
  taskPath,
  taskUser,
  uninstallTask,
} from '../windows-task.js';

/*
 * The Windows task of `omc service`. schtasks is replaced by a stand-in that records its calls, so the tests run on every
 * platform and never touch Task Scheduler.
 */

const MARKED_TASK = '<Task><RegistrationInfo><Description>Installed by omc service</Description></RegistrationInfo></Task>';
const FOREIGN_TASK = '<Task><RegistrationInfo><Description>Made by hand</Description></RegistrationInfo></Task>';

/** The three forms schtasks output can take. */
const OUTPUT_FORMS: Record<string, (text: string) => Buffer> = {
  'UTF-16 with a byte order mark': (text) =>
    Buffer.concat([Buffer.from('\uFEFF', 'utf16le'), Buffer.from(text, 'utf16le')]),
  'UTF-16 without a byte order mark': (text) => Buffer.from(text, 'utf16le'),
  'UTF-8': (text) => Buffer.from(text, 'utf8'),
};

interface FakeTasks {
  calls: string[][];
  /** The bytes of each task file that was handed to /Create /XML while the call ran. */
  created: Buffer[];
  schtasks: Schtasks;
}

/** A schtasks stand-in: /Query answers with queryOutput (or fails when it is null); /End fails, as for a task not running. */
function fakeTasks(queryOutput: Buffer | null): FakeTasks {
  const fake: FakeTasks = { calls: [], created: [], schtasks: () => Buffer.alloc(0) };
  fake.schtasks = (args) => {
    fake.calls.push([...args]);
    if (args[0] === '/Query') {
      if (queryOutput === null) throw new Error('ERROR: The system cannot find the file specified.');
      return queryOutput;
    }
    if (args[0] === '/End') throw new Error('ERROR: The task is not running.');
    if (args[0] === '/Create') fake.created.push(readFileSync(args[args.indexOf('/XML') + 1]));
    return Buffer.alloc(0);
  };
  return fake;
}

let dir: string;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-svc-task-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('taskPath', () => {
  it('names the task in the OMC folder of Task Scheduler', () => {
    expect(taskPath('wait')).toBe('\\OMC\\wait');
  });
});

describe('renderTaskXml', () => {
  it('writes the task definition exactly', () => {
    const xml = renderTaskXml({
      name: 'wait',
      user: 'DESK\\anna',
      node: 'C:\\Program Files\\nodejs\\node.exe',
      launcher: 'C:\\Users\\anna\\.omc\\services\\launch.mjs',
      envFile: 'C:\\Users\\anna\\.omc\\services\\wait.env.json',
      args: [],
    });
    const expected = [
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      '  <RegistrationInfo>',
      '    <Description>Installed by omc service</Description>',
      '  </RegistrationInfo>',
      '  <Triggers>',
      '    <LogonTrigger>',
      '      <Enabled>true</Enabled>',
      '      <UserId>DESK\\anna</UserId>',
      '    </LogonTrigger>',
      '  </Triggers>',
      '  <Principals>',
      '    <Principal id="Author">',
      '      <UserId>DESK\\anna</UserId>',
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
      '      <Command>%SystemRoot%\\System32\\conhost.exe</Command>',
      '      <Arguments>--headless &quot;C:\\Program Files\\nodejs\\node.exe&quot; C:\\Users\\anna\\.omc\\services\\launch.mjs wait --restart-self --env-file C:\\Users\\anna\\.omc\\services\\wait.env.json</Arguments>',
      '    </Exec>',
      '  </Actions>',
      '</Task>',
    ];
    expect(xml).toBe(`${expected.join('\r\n')}\r\n`);
  });

  it('quotes arguments the way the C runtime reads them, and escapes XML', () => {
    const xml = renderTaskXml({
      name: 'event-watch',
      user: 'anna',
      node: 'node.exe',
      launcher: 'C:\\My Apps\\launch.mjs',
      envFile: 'C:\\State\\event-watch.env.json',
      args: ['--git', 'C:\\Repo Dir\\', 'a&b'],
    });
    expect(xml).toContain(
      String.raw`<Arguments>--headless node.exe &quot;C:\My Apps\launch.mjs&quot; event-watch --restart-self --env-file C:\State\event-watch.env.json --git &quot;C:\Repo Dir\\&quot; a&amp;b</Arguments>`,
    );
  });

  it('runs at logon without elevation and with no time limit', () => {
    const xml = renderTaskXml({
      name: 'recover',
      user: 'anna',
      node: 'node.exe',
      launcher: 'launch.mjs',
      envFile: 'recover.env.json',
      args: [],
    });
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
  });

  it('refuses a value with a line break', () => {
    expect(() =>
      renderTaskXml({ name: 'wait', user: 'anna', node: 'node.exe', launcher: 'a\nb', envFile: 'env.json', args: [] }),
    ).toThrow('single line');
  });
});

describe('renderTaskEnv', () => {
  const markers = { OMC_SERVICE: '1', OMC_SERVICE_NAME: 'recover', OMC_SERVICE_LAUNCHER: 'launch.mjs' };

  it('keeps the variables of the unit only, with the markers and the service switch', () => {
    const env = renderTaskEnv('recover', 'launch.mjs', {
      PATH: '/bin',
      OMC_STATE_DIR: '/state',
      OMC_NOTIFY: '1',
      OMC_TELEGRAM: '1',
      OMC_DISCORD: '0',
      SECRET_TOKEN: 'x',
    });
    expect(JSON.parse(env)).toEqual({
      ...markers,
      PATH: '/bin',
      OMC_STATE_DIR: '/state',
      OMC_TELEGRAM: '1',
      OMC_RECOVER: '1',
    });
  });

  it('gives reply-listener the notification variables and no switch', () => {
    const env = renderTaskEnv('reply-listener', 'launch.mjs', { OMC_NOTIFY: '1', OMC_RECOVER: '1' });
    expect(JSON.parse(env)).toEqual({
      OMC_SERVICE: '1',
      OMC_SERVICE_NAME: 'reply-listener',
      OMC_SERVICE_LAUNCHER: 'launch.mjs',
      OMC_NOTIFY: '1',
    });
  });

  it('skips empty values', () => {
    expect(JSON.parse(renderTaskEnv('wait', 'launch.mjs', { OMC_STATE_DIR: '' }))).toEqual({
      OMC_SERVICE: '1',
      OMC_SERVICE_NAME: 'wait',
      OMC_SERVICE_LAUNCHER: 'launch.mjs',
    });
  });
});

describe('taskUser', () => {
  it('takes the domain from USERDOMAIN when it is set', () => {
    expect(taskUser({ USERDOMAIN: 'DESK' })).toBe(`DESK\\${userInfo().username}`);
    expect(taskUser({})).toBe(userInfo().username);
  });
});

describe('installTask', () => {
  it('writes the environment file, registers the task from an XML file and starts it', () => {
    const fake = fakeTasks(null);

    installTask(
      {
        name: 'recover',
        dir,
        node: 'node.exe',
        launcher: 'launch.mjs',
        args: [],
        env: { PATH: 'C:\\bin', OMC_STATE_DIR: dir, SECRET_TOKEN: 'x' },
      },
      fake.schtasks,
    );

    expect(fake.calls).toContainEqual(['/Create', '/TN', '\\OMC\\recover', '/XML', expect.any(String)]);
    expect(fake.calls).toContainEqual(['/Run', '/TN', '\\OMC\\recover']);
    const [bytes] = fake.created;
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xfe);
    const xml = bytes.subarray(2).toString('utf16le');
    expect(xml).toContain('<Command>%SystemRoot%\\System32\\conhost.exe</Command>');
    expect(xml).toContain('<Arguments>--headless node.exe launch.mjs recover --restart-self --env-file ');
    expect(xml).toContain(join(dir, 'recover.env.json'));
    expect(xml).toContain('<Description>Installed by omc service</Description>');
    expect(existsSync(join(dir, 'recover.task.xml'))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'recover.env.json'), 'utf8'))).toEqual({
      OMC_SERVICE: '1',
      OMC_SERVICE_NAME: 'recover',
      OMC_SERVICE_LAUNCHER: 'launch.mjs',
      PATH: 'C:\\bin',
      OMC_STATE_DIR: dir,
      OMC_RECOVER: '1',
    });
  });

  it('replaces a task that omc service wrote: ends it, then overwrites it', () => {
    const fake = fakeTasks(Buffer.from(MARKED_TASK));

    installTask({ name: 'wait', dir, node: 'node.exe', launcher: 'launch.mjs', args: [], env: {} }, fake.schtasks);

    expect(fake.calls.map((call) => call[0])).toEqual(['/Query', '/End', '/Create', '/Run']);
    expect(fake.calls).toContainEqual(['/End', '/TN', '\\OMC\\wait']);
    expect(fake.calls).toContainEqual(['/Create', '/TN', '\\OMC\\wait', '/XML', expect.any(String), '/F']);
  });

  it('refuses to replace a task that omc service did not write, and changes nothing', () => {
    const fake = fakeTasks(Buffer.from(FOREIGN_TASK));

    expect(() =>
      installTask({ name: 'wait', dir, node: 'node.exe', launcher: 'launch.mjs', args: [], env: {} }, fake.schtasks),
    ).toThrow('was not written by omc service');

    expect(fake.calls.map((call) => call[0])).toEqual(['/Query']);
    expect(existsSync(join(dir, 'wait.env.json'))).toBe(false);
  });
});

describe('uninstallTask', () => {
  it('deletes a task that omc service wrote, with its environment file', () => {
    const fake = fakeTasks(Buffer.from(MARKED_TASK));
    writeFileSync(join(dir, 'wait.env.json'), '{}');

    expect(uninstallTask('wait', dir, fake.schtasks)).toBe('removed');

    expect(fake.calls).toContainEqual(['/Delete', '/TN', '\\OMC\\wait', '/F']);
    expect(existsSync(join(dir, 'wait.env.json'))).toBe(false);
  });

  it('leaves a task that omc service did not write', () => {
    const fake = fakeTasks(Buffer.from(FOREIGN_TASK));

    expect(uninstallTask('wait', dir, fake.schtasks)).toBe('foreign');

    expect(fake.calls.filter((call) => call[0] === '/Delete')).toEqual([]);
  });

  it('reports a missing task and deletes nothing', () => {
    const fake = fakeTasks(null);

    expect(uninstallTask('wait', dir, fake.schtasks)).toBe('absent');

    expect(fake.calls.filter((call) => call[0] === '/Delete')).toEqual([]);
  });
});

describe('taskInstalled', () => {
  it.each(Object.entries(OUTPUT_FORMS))('reads the OMC marker in %s output', (_form, encode) => {
    expect(taskInstalled('wait', fakeTasks(encode(MARKED_TASK)).schtasks)).toBe(true);
    expect(taskInstalled('wait', fakeTasks(encode(FOREIGN_TASK)).schtasks)).toBe(false);
  });

  it('is false when there is no task', () => {
    expect(taskInstalled('wait', fakeTasks(null).schtasks)).toBe(false);
  });
});

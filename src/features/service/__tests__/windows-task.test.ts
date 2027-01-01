import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  installTask,
  queryTaskXml,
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
/** The error of execFileSync when schtasks runs past its time limit. */
const TIMEOUT = Object.assign(new Error('spawnSync schtasks ETIMEDOUT'), { code: 'ETIMEDOUT' });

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

interface FakeFailures {
  /** Makes /Query /TN ... /XML fail with this error. */
  query?: Error;
  /** Makes the task list query (/Query /FO CSV /NH) fail with this error. */
  list?: Error;
}

/**
 * A schtasks stand-in. /Query /XML answers with queryOutput and fails as for a missing task when it is null; the task list
 * names the task only when queryOutput is set. /End fails, as for a task not running.
 */
function fakeTasks(queryOutput: Buffer | null, failures: FakeFailures = {}): FakeTasks {
  const fake: FakeTasks = { calls: [], created: [], schtasks: () => Buffer.alloc(0) };
  fake.schtasks = (args) => {
    fake.calls.push([...args]);
    if (args[0] === '/Query' && args.includes('/XML')) {
      if (failures.query !== undefined) throw failures.query;
      if (queryOutput === null) throw new Error('ERROR: The system cannot find the file specified.');
      return queryOutput;
    }
    if (args[0] === '/Query') {
      if (failures.list !== undefined) throw failures.list;
      const listed = queryOutput === null ? '' : '"\\OMC\\wait","N/A","Ready"\r\n';
      return Buffer.from(`"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","N/A","Ready"\r\n${listed}`, 'utf8');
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
  it('writes the variables it is given as JSON, in order, and adds none', () => {
    expect(renderTaskEnv({ OMC_SERVICE: '1', PATH: '/bin', OMC_STATE_DIR: '/state' })).toBe(
      '{\n  "OMC_SERVICE": "1",\n  "PATH": "/bin",\n  "OMC_STATE_DIR": "/state"\n}\n',
    );
    expect(renderTaskEnv({})).toBe('{}\n');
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
        env: { PATH: 'C:\\bin', OMC_STATE_DIR: dir },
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
    expect(JSON.parse(readFileSync(join(dir, 'recover.env.json'), 'utf8'))).toEqual({ PATH: 'C:\\bin', OMC_STATE_DIR: dir });
  });

  it('takes the account domain from the USERDOMAIN of this process', () => {
    const saved = process.env.USERDOMAIN;
    process.env.USERDOMAIN = 'DESK';
    try {
      const fake = fakeTasks(null);
      installTask({ name: 'wait', dir, node: 'node.exe', launcher: 'launch.mjs', args: [], env: {} }, fake.schtasks);
      const xml = fake.created[0].subarray(2).toString('utf16le');
      expect(xml).toContain(`<UserId>DESK\\${userInfo().username}</UserId>`);
    } finally {
      if (saved === undefined) delete process.env.USERDOMAIN;
      else process.env.USERDOMAIN = saved;
    }
  });

  it.runIf(process.platform !== 'win32')('writes the environment file readable by its owner only', () => {
    installTask({ name: 'wait', dir, node: 'node.exe', launcher: 'launch.mjs', args: [], env: {} }, fakeTasks(null).schtasks);
    expect(statSync(join(dir, 'wait.env.json')).mode & 0o777).toBe(0o600);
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

  it('stops when the query of an existing task times out, and changes nothing', () => {
    const fake = fakeTasks(Buffer.from(MARKED_TASK), { query: TIMEOUT });

    expect(() =>
      installTask({ name: 'wait', dir, node: 'node.exe', launcher: 'launch.mjs', args: [], env: {} }, fake.schtasks),
    ).toThrow('ETIMEDOUT');

    expect(fake.calls.filter((call) => call[0] === '/Create' || call[0] === '/End')).toEqual([]);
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

  it('keeps the task and its environment file when the query times out', () => {
    const fake = fakeTasks(Buffer.from(MARKED_TASK), { query: TIMEOUT });
    writeFileSync(join(dir, 'wait.env.json'), '{}');

    expect(() => uninstallTask('wait', dir, fake.schtasks)).toThrow('ETIMEDOUT');

    expect(fake.calls.filter((call) => call[0] === '/Delete')).toEqual([]);
    expect(existsSync(join(dir, 'wait.env.json'))).toBe(true);
  });
});

describe('queryTaskXml', () => {
  it('returns null when the task list does not name the task', () => {
    expect(queryTaskXml('wait', fakeTasks(null).schtasks)).toBeNull();
  });

  it('returns null for a failed query when the task list does not name the task', () => {
    expect(queryTaskXml('wait', fakeTasks(null, { query: TIMEOUT }).schtasks)).toBeNull();
  });

  it('passes on a failed query when the task list names the task', () => {
    const fake = fakeTasks(Buffer.from(MARKED_TASK), { query: TIMEOUT });

    expect(() => queryTaskXml('wait', fake.schtasks)).toThrow('ETIMEDOUT');
  });

  it('passes on the failure of the task list when the query failed too', () => {
    const fake = fakeTasks(null, { query: TIMEOUT, list: new Error('ERROR: Access is denied.') });

    expect(() => queryTaskXml('wait', fake.schtasks)).toThrow('Access is denied');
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

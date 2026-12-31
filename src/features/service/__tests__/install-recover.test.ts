import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serviceCommand } from '../../../cli/commands/service.js';
import { runReplyListenerForeground } from '../../../notifications/reply-listener.js';
import { stopDaemon } from '../../rate-limit-wait/daemon.js';

vi.mock('../../rate-limit-wait/daemon.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../rate-limit-wait/daemon.js')>()),
  stopDaemon: vi.fn(),
}));
vi.mock('../../../notifications/reply-listener.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../notifications/reply-listener.js')>()),
  runReplyListenerForeground: vi.fn(async () => 0),
}));

/*
 * `omc service install recover` and its neighbours, on Linux. Every command runs against a temporary home, state root and
 * config directory; `systemctl` and `loginctl` are stand-ins on PATH that record their calls and print the Linger value.
 */

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'PATH',
  'OMC_STATE_DIR',
  'CLAUDE_CONFIG_DIR',
  'OMC_RECOVER',
  'OMC_EVENT_WATCH',
  'OMC_TELEGRAM',
  'OMC_REPLY_ENABLED',
  'FAKE_LOG',
  'FAKE_LINGER',
] as const;
const UNIT_MARKER_LINE = '# Installed by omc service';

let root: string;
let home: string;
let stateDir: string;
let configDir: string;
let callLog: string;
let savedEnv: Record<string, string | undefined>;
let logSpy: MockInstance;
let errorSpy: MockInstance;

function writeSettings(env: Record<string, string>): void {
  writeFileSync(join(configDir, 'settings.json'), `${JSON.stringify({ env }, null, 2)}\n`);
}

function unitPath(name: string): string {
  return join(home, '.config', 'systemd', 'user', `omc-${name}.service`);
}

function calls(): string[] {
  return existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function printed(spy: MockInstance): string {
  return spy.mock.calls.map((call) => String(call[0])).join('\n');
}

/** A stand-in on PATH: records its arguments, then prints `output` when given. */
function fakeProgram(name: string, output?: string): void {
  const body = [
    '#!/bin/sh',
    `echo "${name} $*" >> "$FAKE_LOG"`,
    ...(output === undefined ? [] : [`echo "${output}"`]),
    'exit 0',
  ];
  const path = join(root, 'bin', name);
  writeFileSync(path, `${body.join('\n')}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-svc-install-')));
  home = join(root, 'home');
  stateDir = join(root, 'state');
  configDir = join(home, '.claude');
  callLog = join(root, 'calls.log');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(root, 'bin'), { recursive: true });
  fakeProgram('systemctl');
  fakeProgram('loginctl', 'no');
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PATH = `${join(root, 'bin')}:${process.env.PATH ?? ''}`;
  process.env.OMC_STATE_DIR = stateDir;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.FAKE_LOG = callLog;
  process.env.FAKE_LINGER = 'no';
  delete process.env.OMC_RECOVER;
  delete process.env.OMC_EVENT_WATCH;
  delete process.env.OMC_TELEGRAM;
  delete process.env.OMC_REPLY_ENABLED;
  vi.mocked(stopDaemon).mockClear();
  writeSettings({});
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform === 'linux')('omc service install recover', () => {
  it('turns session recording on, writes the unit and starts it', async () => {
    const code = await serviceCommand(['install', 'recover']);

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env.OMC_RECOVER).toBe('1');
    const unit = readFileSync(unitPath('recover'), 'utf8');
    expect(unit).toContain(UNIT_MARKER_LINE);
    expect(unit).toContain('Type=oneshot');
    expect(unit).toContain('OMC_RECOVER=1');
    expect(existsSync(join(stateDir, 'services', 'launch.mjs'))).toBe(true);
    expect(calls()).toContain('systemctl --user daemon-reload');
    expect(calls()).toContain('systemctl --user enable --now omc-recover.service');
    expect(printed(logSpy)).toContain('Session recording is on (OMC_RECOVER=1 in settings.json).');
  });

  it('writes no unit and exits 2 when the settings write is refused', async () => {
    writeFileSync(join(configDir, 'settings.json'), '{');

    const code = await serviceCommand(['install', 'recover']);

    expect(code).toBe(2);
    expect(existsSync(unitPath('recover'))).toBe(false);
    expect(calls().filter((line) => line.startsWith('systemctl'))).toEqual([]);
  });

  it('writes no unit and exits 2 when the shell sets OMC_RECOVER=0', async () => {
    process.env.OMC_RECOVER = '0';

    const code = await serviceCommand(['install', 'recover']);

    expect(code).toBe(2);
    expect(existsSync(unitPath('recover'))).toBe(false);
    expect(printed(errorSpy)).toContain('Session recording is still off here, so recover will find nothing.');
  });

  it('keeps recording on after uninstall and says how to turn it off', async () => {
    await serviceCommand(['install', 'recover']);
    logSpy.mockClear();

    const code = await serviceCommand(['uninstall', 'recover']);

    expect(code).toBe(0);
    expect(existsSync(unitPath('recover'))).toBe(false);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env.OMC_RECOVER).toBe('1');
    expect(printed(logSpy)).toContain('Session recording stays on. Turn it off with: omc features disable recover');
  });

  it('reports the recover switch as the reason when recording is off', async () => {
    await serviceCommand(['install', 'recover']);
    writeSettings({ OMC_RECOVER: '0' });
    logSpy.mockClear();

    const code = await serviceCommand(['status', '--json']);

    expect(code).toBe(0);
    const rows = JSON.parse(printed(logSpy)) as { name: string; reason: string | null }[];
    expect(rows.find((row) => row.name === 'recover')?.reason).toBe(
      'session recording is off; run omc features enable recover',
    );
  });
});

describe.runIf(process.platform === 'linux')('omc service install over a unit that omc service did not write', () => {
  const foreign = '[Unit]\nDescription=written by hand\n';

  beforeEach(() => {
    mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(unitPath('wait'), foreign);
  });

  it('leaves the file as it is, stops no daemon and exits 2', async () => {
    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(2);
    expect(readFileSync(unitPath('wait'), 'utf8')).toBe(foreign);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(calls()).toEqual([]);
    expect(existsSync(join(stateDir, 'services', 'launch.mjs'))).toBe(false);
    expect(printed(errorSpy)).toContain(`${unitPath('wait')} was not written by omc service`);
  });

  it('checks every name before it writes anything, so a refused name changes no other name either', async () => {
    const code = await serviceCommand(['install', 'recover', 'wait']);

    expect(code).toBe(2);
    expect(existsSync(unitPath('recover'))).toBe(false);
    expect(readFileSync(unitPath('wait'), 'utf8')).toBe(foreign);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env).toEqual({});
  });
});

describe.runIf(process.platform === 'linux')('omc service platform switches', () => {
  it('copies a platform switch that the shell sets to 1 into the unit', async () => {
    process.env.OMC_TELEGRAM = '1';

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(0);
    expect(readFileSync(unitPath('wait'), 'utf8')).toContain('Environment="OMC_TELEGRAM=1"\n');
  });
});

describe.runIf(process.platform === 'linux')('omc service run-reply-listener', () => {
  it('starts the listener with OMC_REPLY_ENABLED that only settings.json sets', async () => {
    writeSettings({ OMC_REPLY_ENABLED: '1' });
    let seen: string | undefined;
    vi.mocked(runReplyListenerForeground).mockImplementationOnce(async () => {
      seen = process.env.OMC_REPLY_ENABLED;
      return 0;
    });

    const code = await serviceCommand(['run-reply-listener']);

    expect(code).toBe(0);
    expect(seen).toBe('1');
  });

  it('keeps the value the shell sets over the one in settings.json', async () => {
    writeSettings({ OMC_REPLY_ENABLED: '1' });
    process.env.OMC_REPLY_ENABLED = '0';
    let seen: string | undefined;
    vi.mocked(runReplyListenerForeground).mockImplementationOnce(async () => {
      seen = process.env.OMC_REPLY_ENABLED;
      return 0;
    });

    await serviceCommand(['run-reply-listener']);

    expect(seen).toBe('0');
  });
});

describe.runIf(process.platform === 'linux')('omc service Linger', () => {
  it('prints the enable-linger command when Linger=no', async () => {
    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(0);
    expect(printed(logSpy)).toContain('Services start at login. To start them at boot, run: loginctl enable-linger');
  });

  it('prints nothing about linger when Linger=yes', async () => {
    process.env.FAKE_LINGER = 'yes';
    fakeProgram('loginctl', 'yes');

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(0);
    expect(printed(logSpy)).not.toContain('enable-linger');
  });
});

describe.runIf(process.platform === 'linux')('omc service uninstall', () => {
  it('removes only units that carry the OMC marker', async () => {
    await serviceCommand(['install', 'wait']);
    const foreign = join(home, '.config', 'systemd', 'user', 'omc-event-watch.service');
    writeFileSync(foreign, '[Unit]\nDescription=written by hand\n');

    const code = await serviceCommand(['uninstall', 'wait', 'event-watch']);

    expect(code).toBe(0);
    expect(existsSync(unitPath('wait'))).toBe(false);
    expect(readFileSync(foreign, 'utf8')).toContain('written by hand');
    expect(calls()).toContain('systemctl --user disable --now omc-wait.service');
  });
});

describe.runIf(process.platform === 'linux')('omc service event-watch arguments', () => {
  it('passes the arguments after -- into the unit, after the service name', async () => {
    const code = await serviceCommand(['install', 'event-watch', '--', '--git', '/srv/app', '--gh-status']);

    expect(code).toBe(0);
    const unit = readFileSync(unitPath('event-watch'), 'utf8');
    expect(unit).toContain('event-watch --git /srv/app --gh-status');
    expect(unit).toContain('OMC_EVENT_WATCH=1');
  });

  it('refuses arguments for any other service and writes no unit', async () => {
    const code = await serviceCommand(['install', 'wait', '--', '--git', '/srv/app']);

    expect(code).toBe(2);
    expect(existsSync(unitPath('wait'))).toBe(false);
    expect(printed(errorSpy)).toContain('wait takes no arguments after its name');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { serviceCommand } from '../../../cli/commands/service.js';
import { stopDaemon } from '../../rate-limit-wait/daemon.js';
import { servicesDir } from '../status.js';

vi.mock('../../rate-limit-wait/daemon.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../rate-limit-wait/daemon.js')>()),
  stopDaemon: vi.fn(),
}));
// The real module would read the settings.json of the machine running the tests when it loads.
vi.mock('../../../cli/settings-env.js', () => ({ loadedFromSettings: new Map<string, string>() }));

/*
 * `omc service install recover` and its neighbours, on Linux. Every command runs against a temporary home, state root and
 * config directory; `systemctl` and `loginctl` are stand-ins on PATH that record their calls and print the Linger value.
 */

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'PATH',
  'OMC_STATE_DIR',
  'OMC_HOME',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_DATA_HOME',
  'CLAUDECODE',
  'CLAUDE_CONFIG_DIR',
  'OMC_RECOVER',
  'OMC_EVENT_WATCH',
  'OMC_TELEGRAM',
  'OMC_PANEL_QUOTA_WAIT',
  'HTTPS_PROXY',
  'FAKE_LOG',
  'FAKE_LINGER',
  'FAKE_LOADED',
  'FAKE_BOOTOUT',
  'OMC_TEAM_PREFLIGHT',
  'OMC_AGENT_CLI_UPDATE_CHECK',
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
  for (const key of ['OMC_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'CLAUDECODE', 'OMC_RECOVER', 'OMC_EVENT_WATCH', 'OMC_TELEGRAM', 'OMC_PANEL_QUOTA_WAIT', 'OMC_TEAM_PREFLIGHT', 'OMC_AGENT_CLI_UPDATE_CHECK']) {
    delete process.env[key];
  }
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
    // The switch lives in settings.json, which the program start reads at every start; the unit never stores it.
    expect(unit).not.toContain('OMC_RECOVER');
    expect(existsSync(join(home, '.omc', 'services', 'launch.mjs'))).toBe(true);
    expect(calls()).toContain('systemctl --user daemon-reload');
    expect(calls()).toContain('systemctl --user enable --now omc-recover.service');
    expect(printed(logSpy)).toContain('Session recording is on (OMC_RECOVER=1 in settings.json).');
  });

  it('writes OMC_RECOVER=1 to settings.json when only the shell sets it, and the unit does not carry it', async () => {
    process.env.OMC_RECOVER = '1';

    const code = await serviceCommand(['install', 'recover']);

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env.OMC_RECOVER).toBe('1');
    expect(existsSync(unitPath('recover'))).toBe(true);
    expect(readFileSync(unitPath('recover'), 'utf8')).not.toContain('OMC_RECOVER');
  });

  it('writes the shell proxy into the unit when settings.json sets another, since recover takes no proxy from settings.json', async () => {
    writeSettings({ OMC_RECOVER: '1', HTTPS_PROXY: 'http://settings:3128' });
    process.env.HTTPS_PROXY = 'http://shell:3128';

    const code = await serviceCommand(['install', 'recover']);

    expect(code).toBe(0);
    expect(readFileSync(unitPath('recover'), 'utf8')).toContain('Environment="HTTPS_PROXY=http://shell:3128"');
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

  it('warns in status when settings.json lacks OMC_RECOVER=1, even if the shell sets it', async () => {
    await serviceCommand(['install', 'recover']);
    writeSettings({});
    process.env.OMC_RECOVER = '1';
    logSpy.mockClear();

    const code = await serviceCommand(['status', '--json']);

    expect(code).toBe(0);
    const rows = JSON.parse(printed(logSpy)) as { name: string; reason: string | null }[];
    expect(rows.find((row) => row.name === 'recover')?.reason).toBe('session recording is off; run omc features enable recover');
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
    expect(existsSync(join(home, '.omc', 'services', 'launch.mjs'))).toBe(false);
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

describe.runIf(process.platform === 'linux')('omc service unit file mode', () => {
  it('writes the unit as 0600 even when an earlier install left it 0644', async () => {
    expect(await serviceCommand(['install', 'wait'])).toBe(0);
    chmodSync(unitPath('wait'), 0o644);

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(0);
    expect(statSync(unitPath('wait')).mode & 0o777).toBe(0o600);
  });
});

describe.runIf(process.platform === 'linux')('omc service plist file mode', () => {
  // The launchd path is taken by presenting Linux as darwin; launchctl is a stand-in on PATH, as systemctl is for the unit.
  let platform: PropertyDescriptor | undefined;

  function plistPath(name: string): string {
    return join(home, 'Library', 'LaunchAgents', `com.oh-my-claudecode.${name}.plist`);
  }

  beforeEach(() => {
    platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    fakeProgram('launchctl');
  });

  afterEach(() => {
    if (platform) Object.defineProperty(process, 'platform', platform);
  });

  it('writes the plist as 0600 even when an earlier install left it 0644', async () => {
    expect(await serviceCommand(['install', 'wait'])).toBe(0);
    chmodSync(plistPath('wait'), 0o644);

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(0);
    expect(statSync(plistPath('wait')).mode & 0o777).toBe(0o600);
  });
});

describe.runIf(process.platform === 'linux')('omc service uninstall on launchd', () => {
  // The launchd path is taken by presenting Linux as darwin. launchctl answers `print` of a label from FAKE_LOADED, and fails
  // `bootout` with status 113 when FAKE_BOOTOUT is fail.
  let platform: PropertyDescriptor | undefined;

  function plistPath(name: string): string {
    return join(home, 'Library', 'LaunchAgents', `com.oh-my-claudecode.${name}.plist`);
  }

  beforeEach(async () => {
    platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const launchctl = join(root, 'bin', 'launchctl');
    writeFileSync(
      launchctl,
      [
        '#!/bin/sh',
        'echo "launchctl $*" >> "$FAKE_LOG"',
        'case "$1" in',
        '  bootout) if [ "$FAKE_BOOTOUT" = fail ]; then echo "Boot-out failed: 113" >&2; exit 113; fi; exit 0 ;;',
        '  print) case "$2" in *com.oh-my-claudecode.*) [ "$FAKE_LOADED" = yes ] && exit 0; exit 113 ;; esac; exit 0 ;;',
        'esac',
        'exit 0',
      ].join('\n') + '\n',
    );
    chmodSync(launchctl, 0o755);
    expect(await serviceCommand(['install', 'wait'])).toBe(0);
  });

  afterEach(() => {
    if (platform) Object.defineProperty(process, 'platform', platform);
  });

  it('removes the plist when launchd does not have the service loaded, and exits 0', async () => {
    process.env.FAKE_BOOTOUT = 'fail';

    const code = await serviceCommand(['uninstall', 'wait']);

    expect(code).toBe(0);
    expect(existsSync(plistPath('wait'))).toBe(false);
  });

  it('keeps the plist, names the reason and exits 1 when launchd has the service loaded and will not stop it', async () => {
    process.env.FAKE_BOOTOUT = 'fail';
    process.env.FAKE_LOADED = 'yes';

    const code = await serviceCommand(['uninstall', 'wait']);

    expect(code).toBe(1);
    expect(existsSync(plistPath('wait'))).toBe(true);
    expect(printed(errorSpy)).toContain('cannot stop com.oh-my-claudecode.wait');
    expect(printed(errorSpy)).toContain('Boot-out failed: 113');
  });
});

describe.runIf(process.platform === 'linux')('omc service install in a Claude Code session', () => {
  it('does not refuse OMC_RECOVER=0 from the shell, and settings.json decides', async () => {
    // beforeEach sets OMC_STATE_DIR in the shell. settings.json holds the same value, so OMC_RECOVER is the only shell-only value here.
    writeSettings({ OMC_STATE_DIR: stateDir });
    process.env.CLAUDECODE = '1';
    process.env.OMC_RECOVER = '0';

    const code = await serviceCommand(['install', 'recover']);

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env.OMC_RECOVER).toBe('1');
    expect(existsSync(unitPath('recover'))).toBe(true);
    expect(printed(errorSpy)).not.toContain('OMC_RECOVER=0 is set in this shell');
  });

  it('refuses a shell switch that settings.json does not set, and changes nothing', async () => {
    process.env.CLAUDECODE = '1';
    process.env.OMC_TELEGRAM = '1';

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(2);
    expect(existsSync(unitPath('wait'))).toBe(false);
    expect(calls()).toEqual([]);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(printed(errorSpy)).toContain('OMC_TELEGRAM');
  });

  it('installs when settings.json sets that switch', async () => {
    process.env.CLAUDECODE = '1';
    process.env.OMC_TELEGRAM = '1';
    writeSettings({ OMC_TELEGRAM: '1', OMC_STATE_DIR: stateDir });

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(0);
    expect(existsSync(unitPath('wait'))).toBe(true);
  });
});

describe.runIf(process.platform === 'linux')('omc service install and settings.json', () => {
  it('refuses before it writes any switch when the shell sets OMC_RECOVER=0, even if event-watch comes first', async () => {
    process.env.OMC_RECOVER = '0';

    const code = await serviceCommand(['install', 'event-watch', 'recover']);

    expect(code).toBe(2);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env).toEqual({});
    expect(existsSync(unitPath('event-watch'))).toBe(false);
    expect(existsSync(unitPath('recover'))).toBe(false);
    expect(calls()).toEqual([]);
    expect(printed(errorSpy)).toContain('Session recording is still off here');
  });

  it('sets OMC_RECOVER to 1 in settings.json when it holds 0, and installs recover', async () => {
    writeSettings({ OMC_RECOVER: '0' });

    const code = await serviceCommand(['install', 'recover']);

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env.OMC_RECOVER).toBe('1');
    expect(existsSync(unitPath('recover'))).toBe(true);
  });

  it('refuses event-watch when settings.json turns OMC_EVENT_WATCH off, and stops nothing', async () => {
    writeSettings({ OMC_EVENT_WATCH: '0' });

    const code = await serviceCommand(['install', 'event-watch']);

    expect(code).toBe(2);
    expect(existsSync(unitPath('event-watch'))).toBe(false);
    expect(calls()).toEqual([]);
    expect(printed(errorSpy)).toContain('omc features enable event-watch');
  });

  it('writes no unit when settings.json cannot be read', async () => {
    writeFileSync(join(configDir, 'settings.json'), '{');

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(2);
    expect(existsSync(unitPath('wait'))).toBe(false);
    expect(calls()).toEqual([]);
    expect(printed(errorSpy)).toContain('settings.json is not valid JSON');
  });
});

describe.runIf(process.platform === 'linux')('omc service install over an installed service', () => {
  it('stops the installed unit before it enables the new one, and clears its failures', async () => {
    await serviceCommand(['install', 'wait']);
    const record = join(home, '.omc', 'services', 'wait.json');
    writeFileSync(record, `${JSON.stringify({ failures: ['2026-01-01T00:00:00.000Z'] })}\n`);
    rmSync(callLog, { force: true });

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(0);
    const log = calls();
    const stop = log.indexOf('systemctl --user stop omc-wait.service');
    const enable = log.indexOf('systemctl --user enable --now omc-wait.service');
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(stop).toBeLessThan(enable);
    expect(existsSync(record)).toBe(false);
  });
});

describe.runIf(process.platform === 'linux')('omc service install when the service manager cannot be reached', () => {
  it('stops no daemon and writes nothing', async () => {
    // The service manager stand-in fails, so install must stop at its first check, before any switch, stop or write.
    const systemctl = join(root, 'bin', 'systemctl');
    writeFileSync(systemctl, '#!/bin/sh\necho "systemctl $*" >> "$FAKE_LOG"\nexit 1\n');
    chmodSync(systemctl, 0o755);

    const code = await serviceCommand(['install', 'recover', 'wait']);

    expect(code).toBe(1);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(calls()).toEqual(['systemctl --user show-environment']);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env).toEqual({});
    expect(existsSync(unitPath('recover'))).toBe(false);
    expect(existsSync(unitPath('wait'))).toBe(false);
    expect(existsSync(join(servicesDir(), 'launch.mjs'))).toBe(false);
    expect(printed(errorSpy)).toContain('cannot reach the service manager');
  });
});

describe.runIf(process.platform === 'linux')('omc service install with the node binary', () => {
  it('runs the node binary that PATH links to, not the version directory of the running one', async () => {
    const link = join(root, 'bin', basename(process.execPath));
    symlinkSync(process.execPath, link);

    const code = await serviceCommand(['install', 'wait']);

    expect(code).toBe(0);
    expect(readFileSync(unitPath('wait'), 'utf8')).toContain(`ExecStart=${link} `);
  });

  it('runs the node binary through a directory link on PATH (Homebrew opt), so an upgrade keeps the unit valid', async () => {
    const versionDir = join(root, 'cellar', 'node@22', '22.0.0');
    mkdirSync(join(versionDir, 'bin'), { recursive: true });
    const running = join(versionDir, 'bin', 'node');
    writeFileSync(running, '#!/bin/sh\nexit 0\n');
    chmodSync(running, 0o755);
    mkdirSync(join(root, 'opt'), { recursive: true });
    symlinkSync(versionDir, join(root, 'opt', 'node@22'));
    const linked = join(root, 'opt', 'node@22', 'bin', 'node');
    process.env.PATH = `${join(root, 'opt', 'node@22', 'bin')}:${process.env.PATH ?? ''}`;
    const execPath = process.execPath;
    process.execPath = running;
    try {
      const code = await serviceCommand(['install', 'wait']);

      expect(code).toBe(0);
      expect(readFileSync(unitPath('wait'), 'utf8')).toContain(`ExecStart=${linked} `);
    } finally {
      process.execPath = execPath;
    }
  });

  it('runs the running binary, not a directory link on PATH into its fnm per-shell multishell', async () => {
    // fnm puts a per-shell directory link first on PATH; its bin/node is the running binary, and the link is removed when
    // its shell ends. The unit must name the version directory instead.
    const versionDir = join(root, 'fnm', 'node-versions', 'v22.0.0');
    mkdirSync(join(versionDir, 'bin'), { recursive: true });
    const running = join(versionDir, 'bin', 'node');
    writeFileSync(running, '#!/bin/sh\nexit 0\n');
    chmodSync(running, 0o755);
    symlinkSync(versionDir, join(root, 'fnm_multishells'));
    process.env.PATH = `${join(root, 'fnm_multishells', 'bin')}:${process.env.PATH ?? ''}`;
    const execPath = process.execPath;
    process.execPath = running;
    try {
      const code = await serviceCommand(['install', 'wait']);

      expect(code).toBe(0);
      const unit = readFileSync(unitPath('wait'), 'utf8');
      expect(unit).toContain(`ExecStart=${running} `);
      // The recorded PATH still lists the per-shell link; only the ExecStart line must not name it.
      expect(unit).not.toMatch(/^ExecStart=.*fnm_multishell/m);
    } finally {
      process.execPath = execPath;
    }
  });
});

describe.runIf(process.platform === 'linux')('omc service start with the unit environment', () => {
  it('keeps a switch that settings.json sets out of the unit, and the next start reads the new value from settings.json', async () => {
    process.env.OMC_PANEL_QUOTA_WAIT = '1';
    writeSettings({ OMC_PANEL_QUOTA_WAIT: '1' });
    // The plugin cache is the code root the start runs: its bridge only writes the value it was started with.
    const pluginDir = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.0.0');
    mkdirSync(join(pluginDir, 'bridge'), { recursive: true });
    writeFileSync(join(pluginDir, 'package.json'), '{"name":"oh-my-claudecode","version":"9.0.0"}\n');
    const seen = join(root, 'child-value.txt');
    writeFileSync(
      join(pluginDir, 'bridge', 'cli.cjs'),
      `require('node:fs').writeFileSync(${JSON.stringify(seen)}, process.env.OMC_PANEL_QUOTA_WAIT ?? 'unset');\n`,
    );

    expect(await serviceCommand(['install', 'wait'])).toBe(0);
    const unit = readFileSync(unitPath('wait'), 'utf8');
    expect(unit).not.toContain('OMC_PANEL_QUOTA_WAIT');

    // Install recorded the npm package it ran from; this test runs the plugin cache copy instead.
    rmSync(join(home, '.omc', 'services', 'wait.install.json'), { force: true });
    writeSettings({ OMC_PANEL_QUOTA_WAIT: '0' });
    const unitEnv = Object.fromEntries([...unit.matchAll(/^Environment="([^=]+)=(.*)"$/gm)].map((match) => [match[1], match[2]]));
    const started = spawnSync(process.execPath, [join(home, '.omc', 'services', 'launch.mjs'), 'wait'], {
      env: { ...unitEnv, HOME: home },
      encoding: 'utf8',
      timeout: 20_000,
    });

    expect(started.status).toBe(0);
    expect(readFileSync(seen, 'utf8')).toBe('0');
  });

  it('gives recover the TMUX_TMPDIR that settings.json sets, which install keeps out of the unit', async () => {
    writeSettings({ OMC_RECOVER: '1', TMUX_TMPDIR: '/srv/tmux' });
    const pluginDir = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.0.0');
    mkdirSync(join(pluginDir, 'bridge'), { recursive: true });
    writeFileSync(join(pluginDir, 'package.json'), '{"name":"oh-my-claudecode","version":"9.0.0"}\n');
    const seen = join(root, 'recover-tmux.txt');
    writeFileSync(
      join(pluginDir, 'bridge', 'cli.cjs'),
      `require('node:fs').writeFileSync(${JSON.stringify(seen)}, process.env.TMUX_TMPDIR ?? 'unset');\n`,
    );

    expect(await serviceCommand(['install', 'recover'])).toBe(0);
    const unit = readFileSync(unitPath('recover'), 'utf8');
    expect(unit).not.toContain('TMUX_TMPDIR');

    // Install recorded the npm package it ran from; this test runs the plugin cache copy instead.
    rmSync(join(home, '.omc', 'services', 'recover.install.json'), { force: true });
    const unitEnv = Object.fromEntries([...unit.matchAll(/^Environment="([^=]+)=(.*)"$/gm)].map((match) => [match[1], match[2]]));
    const started = spawnSync(process.execPath, [join(home, '.omc', 'services', 'launch.mjs'), 'recover'], {
      env: { ...unitEnv, HOME: home },
      encoding: 'utf8',
      timeout: 20_000,
    });

    expect(started.status).toBe(0);
    expect(readFileSync(seen, 'utf8')).toBe('/srv/tmux');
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

  it('removes no unit when the service manager cannot be reached, and exits 1', async () => {
    await serviceCommand(['install', 'wait']);
    const systemctl = join(root, 'bin', 'systemctl');
    writeFileSync(systemctl, '#!/bin/sh\necho "systemctl $*" >> "$FAKE_LOG"\nexit 1\n');
    chmodSync(systemctl, 0o755);
    rmSync(callLog, { force: true });

    const code = await serviceCommand(['uninstall', 'wait']);

    expect(code).toBe(1);
    expect(existsSync(unitPath('wait'))).toBe(true);
    expect(calls()).toEqual(['systemctl --user show-environment']);
    expect(printed(errorSpy)).toContain('cannot reach the service manager');
    expect(printed(errorSpy)).toContain('Nothing was changed.');
  });

  it('keeps the unit file, names the reason and exits 1 when the service manager refuses to stop the service', async () => {
    await serviceCommand(['install', 'wait']);
    const systemctl = join(root, 'bin', 'systemctl');
    writeFileSync(
      systemctl,
      '#!/bin/sh\necho "systemctl $*" >> "$FAKE_LOG"\nif [ "$2" = disable ]; then echo "Failed to disable unit: Access denied" >&2; exit 1; fi\nexit 0\n',
    );
    chmodSync(systemctl, 0o755);

    const code = await serviceCommand(['uninstall', 'wait']);

    expect(code).toBe(1);
    expect(existsSync(unitPath('wait'))).toBe(true);
    expect(printed(errorSpy)).toContain('cannot stop omc-wait.service');
    expect(printed(errorSpy)).toContain('Access denied');
  });

  it('uninstalls a service that was never installed, without asking the service manager', async () => {
    const systemctl = join(root, 'bin', 'systemctl');
    writeFileSync(systemctl, '#!/bin/sh\necho "systemctl $*" >> "$FAKE_LOG"\nexit 1\n');
    chmodSync(systemctl, 0o755);

    const code = await serviceCommand(['uninstall', 'wait']);

    expect(code).toBe(0);
    expect(printed(logSpy)).toContain('omc-wait.service is not installed');
    expect(calls()).toEqual([]);
  });
});

describe.runIf(process.platform === 'linux')('omc service event-watch arguments', () => {
  it('passes the arguments after -- into the unit, after the service name', async () => {
    const code = await serviceCommand(['install', 'event-watch', '--', '--git', '/srv/app', '--gh-status']);

    expect(code).toBe(0);
    const unit = readFileSync(unitPath('event-watch'), 'utf8');
    expect(unit).toContain('event-watch --git /srv/app --gh-status');
    // The switch is not in the unit: settings.json holds it, and the program start reads it there at every start.
    expect(unit).not.toContain('OMC_EVENT_WATCH');
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env.OMC_EVENT_WATCH).toBe('1');
  });

  it('writes OMC_EVENT_WATCH=1 to settings.json when settings.json does not set it', async () => {
    const code = await serviceCommand(['install', 'event-watch']);

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).env.OMC_EVENT_WATCH).toBe('1');
    expect(existsSync(unitPath('event-watch'))).toBe(true);
  });

  it('warns in status when settings.json does not set OMC_EVENT_WATCH=1, even if the shell does', async () => {
    await serviceCommand(['install', 'event-watch']);
    writeSettings({});
    process.env.OMC_EVENT_WATCH = '1';
    logSpy.mockClear();

    const code = await serviceCommand(['status', '--json']);

    expect(code).toBe(0);
    const rows = JSON.parse(printed(logSpy)) as { name: string; reason: string | null }[];
    expect(rows.find((row) => row.name === 'event-watch')?.reason).toBe(
      'event-watch is off in settings.json; run omc features enable event-watch',
    );
  });

  it('refuses arguments for any other service and writes no unit', async () => {
    const code = await serviceCommand(['install', 'wait', '--', '--git', '/srv/app']);

    expect(code).toBe(2);
    expect(existsSync(unitPath('wait'))).toBe(false);
    expect(printed(errorSpy)).toContain('wait takes no arguments after its name');
  });
});

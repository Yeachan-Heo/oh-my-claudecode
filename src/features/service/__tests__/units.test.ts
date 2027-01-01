import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { serviceCommand } from '../../../cli/commands/service.js';
import { stopDaemon } from '../../rate-limit-wait/daemon.js';
import { renderUnit, type UnitInput } from '../units.js';

vi.mock('../../rate-limit-wait/daemon.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../rate-limit-wait/daemon.js')>()),
  stopDaemon: vi.fn(),
}));
// The real module would read the settings.json of the machine running the tests when it loads.
vi.mock('../../../cli/settings-env.js', () => ({ loadedFromSettings: new Map<string, string>() }));

const NODE = '/opt/node 22/bin/node';
const LAUNCHER = '/srv/omc tools/services/launch.mjs';

function unit(overrides: Partial<UnitInput> & Pick<UnitInput, 'name' | 'platform'>): UnitInput {
  return { node: NODE, launcher: LAUNCHER, env: { PATH: '/usr/bin:/bin' }, args: [], ...overrides };
}

function lines(...values: string[]): string {
  return `${values.join('\n')}\n`;
}

let home = '';
let savedHome: string | undefined;
let savedUserProfile: string | undefined;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-service-units-')));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  rmSync(home, { recursive: true, force: true });
});

describe('renderUnit systemd', () => {
  it('writes the exact user unit for wait, with quoted paths that contain spaces', () => {
    const rendered = renderUnit(unit({ name: 'wait', platform: 'linux' }));
    expect(rendered.path).toBe(join(home, '.config', 'systemd', 'user', 'omc-wait.service'));
    expect(rendered.content).toBe(
      lines(
        '# Installed by omc service',
        '[Unit]',
        'Description=OMC wait',
        '',
        '[Service]',
        'ExecStart="/opt/node 22/bin/node" "/srv/omc tools/services/launch.mjs" wait',
        'Environment="PATH=/usr/bin:/bin"',
        'Restart=on-failure',
        'RestartSec=10',
        '',
        '[Install]',
        'WantedBy=default.target',
      ),
    );
  });

  it('writes the variables it is given, in order', () => {
    const env = { PATH: '/usr/bin', OMC_HOME: '/srv/omc', OMC_TELEGRAM: '1' };
    const { content } = renderUnit(unit({ name: 'wait', platform: 'linux', env }));
    expect(content).toContain('Environment="PATH=/usr/bin"\nEnvironment="OMC_HOME=/srv/omc"\nEnvironment="OMC_TELEGRAM=1"\nRestart=on-failure');
  });

  it('makes recover a oneshot unit with no restart', () => {
    const { content } = renderUnit(unit({ name: 'recover', platform: 'linux' }));
    expect(content).toContain('Type=oneshot\nRemainAfterExit=yes\nKillMode=process\n');
    expect(content).not.toContain('Restart=');
    expect(content).toContain('WantedBy=default.target\n');
  });

  it('passes the event-watch arguments after the service name', () => {
    const { content } = renderUnit(unit({ name: 'event-watch', platform: 'linux', args: ['--rules-only'] }));
    expect(content).toContain('ExecStart="/opt/node 22/bin/node" "/srv/omc tools/services/launch.mjs" event-watch --rules-only\n');
  });

  it('doubles $ and % in ExecStart and escapes quotes and backslashes', () => {
    const { content } = renderUnit(unit({ name: 'wait', platform: 'linux', args: ['a$b%c"d\\e'] }));
    expect(content).toContain('ExecStart="/opt/node 22/bin/node" "/srv/omc tools/services/launch.mjs" wait "a$$b%%c\\"d\\\\e"\n');
  });

  it('quotes an environment value that contains a space', () => {
    const { content } = renderUnit(unit({ name: 'wait', platform: 'linux', env: { OMC_HOME: '/srv/omc home' } }));
    expect(content).toContain('Environment="OMC_HOME=/srv/omc home"\n');
  });

  it('rejects a value with a line break', () => {
    expect(() => renderUnit(unit({ name: 'wait', platform: 'linux', args: ['a\nb'] }))).toThrow('single line');
    expect(() => renderUnit(unit({ name: 'wait', platform: 'linux', env: { OMC_HOME: 'a\nb' } }))).toThrow('single line');
  });
});

describe('renderUnit launchd', () => {
  it('writes the exact LaunchAgent plist for wait, with paths that contain spaces', () => {
    const rendered = renderUnit(unit({ name: 'wait', platform: 'darwin' }));
    expect(rendered.path).toBe(join(home, 'Library', 'LaunchAgents', 'com.oh-my-claudecode.wait.plist'));
    expect(rendered.content).toBe(
      lines(
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<!-- Installed by omc service -->',
        '<plist version="1.0">',
        '<dict>',
        '  <key>Label</key>',
        '  <string>com.oh-my-claudecode.wait</string>',
        '  <key>ProgramArguments</key>',
        '  <array>',
        '    <string>/opt/node 22/bin/node</string>',
        '    <string>/srv/omc tools/services/launch.mjs</string>',
        '    <string>wait</string>',
        '  </array>',
        '  <key>EnvironmentVariables</key>',
        '  <dict>',
        '    <key>PATH</key>',
        '    <string>/usr/bin:/bin</string>',
        '  </dict>',
        '  <key>RunAtLoad</key>',
        '  <true/>',
        '  <key>KeepAlive</key>',
        '  <dict>',
        '    <key>SuccessfulExit</key>',
        '    <false/>',
        '  </dict>',
        '  <key>ThrottleInterval</key>',
        '  <integer>10</integer>',
        '</dict>',
        '</plist>',
      ),
    );
  });

  it('writes each variable as a key and a string, in order', () => {
    const { content } = renderUnit(unit({ name: 'wait', platform: 'darwin', env: { PATH: '/usr/bin', OMC_TELEGRAM: '1' } }));
    expect(content).toContain(
      '    <key>PATH</key>\n    <string>/usr/bin</string>\n    <key>OMC_TELEGRAM</key>\n    <string>1</string>\n  </dict>',
    );
  });

  it('gives recover no KeepAlive and sets AbandonProcessGroup', () => {
    const { content } = renderUnit(unit({ name: 'recover', platform: 'darwin' }));
    expect(content).not.toContain('KeepAlive');
    expect(content).toContain('  <key>AbandonProcessGroup</key>\n  <true/>\n');
  });

  it('escapes XML characters in arguments', () => {
    const { content } = renderUnit(unit({ name: 'event-watch', platform: 'darwin', args: ['a&b<c>"d\'e'] }));
    expect(content).toContain('    <string>a&amp;b&lt;c&gt;&quot;d&apos;e</string>\n  </array>');
  });
});

describe('renderUnit writes no switch or state directory of its own', () => {
  it.each(['linux', 'darwin'] as const)('leaves OMC_RECOVER, OMC_EVENT_WATCH, OMC_STATE_DIR and OMC_HOME out (%s)', (platform) => {
    for (const name of ['wait', 'recover', 'event-watch', 'reply-listener'] as const) {
      const { content } = renderUnit(unit({ name, platform }));
      expect(content).not.toContain('OMC_RECOVER');
      expect(content).not.toContain('OMC_EVENT_WATCH');
      expect(content).not.toContain('OMC_STATE_DIR');
      expect(content).not.toContain('OMC_HOME');
    }
  });
});

describe.runIf(process.platform === 'linux')('omc service install keeps the state root out of the unit', () => {
  const SAVED = ['PATH', 'OMC_STATE_DIR', 'OMC_HOME', 'CLAUDECODE', 'CLAUDE_CONFIG_DIR', 'FAKE_LOG'] as const;
  let saved: Record<string, string | undefined>;
  let logs: MockInstance[];
  let stateFromSettings: string;
  let homeFromSettings: string;
  let unitFile: string;

  /** A stand-in on PATH: records its arguments and exits 0. */
  function fakeProgram(name: string, output?: string): void {
    const body = [
      '#!/bin/sh',
      `echo "${name} $*" >> "$FAKE_LOG"`,
      ...(output === undefined ? [] : [`echo "${output}"`]),
      'exit 0',
    ];
    const path = join(home, 'bin', name);
    writeFileSync(path, `${body.join('\n')}\n`);
    chmodSync(path, 0o755);
  }

  beforeEach(() => {
    saved = Object.fromEntries(SAVED.map((key) => [key, process.env[key]]));
    const configDir = join(home, 'claude');
    stateFromSettings = join(home, 'settings-state');
    homeFromSettings = join(home, 'settings-omc-home');
    unitFile = join(home, '.config', 'systemd', 'user', 'omc-wait.service');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(home, 'bin'), { recursive: true });
    fakeProgram('systemctl');
    fakeProgram('loginctl', 'no');
    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({ env: { OMC_STATE_DIR: stateFromSettings, OMC_HOME: homeFromSettings } }),
    );
    process.env.PATH = `${join(home, 'bin')}:${process.env.PATH ?? ''}`;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.FAKE_LOG = join(home, 'calls.log');
    delete process.env.CLAUDECODE;
    delete process.env.OMC_STATE_DIR;
    delete process.env.OMC_HOME;
    vi.mocked(stopDaemon).mockClear();
    logs = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
  });

  afterEach(() => {
    for (const spy of logs) spy.mockRestore();
    for (const key of SAVED) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('leaves OMC_STATE_DIR and OMC_HOME that settings.json sets out of the unit, and keeps the launcher under the home directory', async () => {
    expect(await serviceCommand(['install', 'wait'])).toBe(0);

    const unit = readFileSync(unitFile, 'utf8');
    expect(unit).not.toContain('OMC_STATE_DIR');
    expect(unit).not.toContain('OMC_HOME');
    expect(existsSync(join(home, '.omc', 'services', 'launch.mjs'))).toBe(true);
    expect(existsSync(join(stateFromSettings, 'services', 'launch.mjs'))).toBe(false);
  });

  it('does not write a shell OMC_STATE_DIR that settings.json overrides, and names it in the output', async () => {
    const shellState = join(home, 'shell-state');
    process.env.OMC_STATE_DIR = shellState;

    expect(await serviceCommand(['install', 'wait'])).toBe(0);

    const unit = readFileSync(unitFile, 'utf8');
    expect(unit).not.toContain(shellState);
    expect(unit).not.toContain('OMC_STATE_DIR');
    const printed = logs[0].mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).toContain('settings.json wins over this shell for: OMC_STATE_DIR.');
    expect(printed).not.toContain(shellState);
  });
});

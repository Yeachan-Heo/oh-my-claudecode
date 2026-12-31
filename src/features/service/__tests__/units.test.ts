import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderUnit, type UnitInput } from '../units.js';

const NODE = '/opt/node 22/bin/node';
const LAUNCHER = '/srv/omc tools/services/launch.mjs';
const TOKEN = 'token-value-from-environment-123';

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
        'Environment="OMC_SERVICE=1"',
        'Environment="OMC_SERVICE_NAME=wait"',
        'Environment="OMC_SERVICE_LAUNCHER=/srv/omc tools/services/launch.mjs"',
        'Environment="PATH=/usr/bin:/bin"',
        'Restart=on-failure',
        'RestartSec=10',
        '',
        '[Install]',
        'WantedBy=default.target',
      ),
    );
  });

  it('makes recover a oneshot unit with no restart', () => {
    const { content } = renderUnit(unit({ name: 'recover', platform: 'linux' }));
    expect(content).toContain('Type=oneshot\nRemainAfterExit=yes\nKillMode=process\n');
    expect(content).toContain('Environment="OMC_RECOVER=1"');
    expect(content).not.toContain('Restart=');
    expect(content).toContain('WantedBy=default.target\n');
  });

  it('passes the event-watch arguments after the service name and sets OMC_EVENT_WATCH', () => {
    const { content } = renderUnit(unit({ name: 'event-watch', platform: 'linux', args: ['--rules-only'] }));
    expect(content).toContain('ExecStart="/opt/node 22/bin/node" "/srv/omc tools/services/launch.mjs" event-watch --rules-only\n');
    expect(content).toContain('Environment="OMC_EVENT_WATCH=1"');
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
    expect(() => renderUnit(unit({ name: 'wait', platform: 'linux', args: ['a\nb'] }))).toThrow();
  });
});

describe('renderUnit platform switches', () => {
  it.each(['linux', 'darwin'] as const)('copies the platform switches that are 1 in the shell, and no token (%s)', (platform) => {
    const env = { PATH: '/usr/bin', OMC_TELEGRAM: '1', OMC_DISCORD: '0', OMC_NTFY: '1', DISCORD_BOT_TOKEN: TOKEN };
    const { content } = renderUnit(unit({ name: 'wait', platform, env }));
    expect(content).toContain(
      platform === 'linux' ? 'Environment="OMC_TELEGRAM=1"\n' : '    <key>OMC_TELEGRAM</key>\n    <string>1</string>\n',
    );
    expect(content).toContain(
      platform === 'linux' ? 'Environment="OMC_NTFY=1"\n' : '    <key>OMC_NTFY</key>\n    <string>1</string>\n',
    );
    expect(content).not.toContain('OMC_DISCORD');
    expect(content).not.toContain(TOKEN);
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
        '    <key>OMC_SERVICE</key>',
        '    <string>1</string>',
        '    <key>OMC_SERVICE_NAME</key>',
        '    <string>wait</string>',
        '    <key>OMC_SERVICE_LAUNCHER</key>',
        '    <string>/srv/omc tools/services/launch.mjs</string>',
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

  it('gives recover no KeepAlive and sets AbandonProcessGroup', () => {
    const { content } = renderUnit(unit({ name: 'recover', platform: 'darwin' }));
    expect(content).not.toContain('KeepAlive');
    expect(content).toContain('  <key>AbandonProcessGroup</key>\n  <true/>\n');
    expect(content).toContain('    <key>OMC_RECOVER</key>\n    <string>1</string>\n');
  });

  it('escapes XML characters in arguments', () => {
    const { content } = renderUnit(unit({ name: 'event-watch', platform: 'darwin', args: ['a&b<c>"d\'e'] }));
    expect(content).toContain('    <string>a&amp;b&lt;c&gt;&quot;d&apos;e</string>\n  </array>');
  });
});

describe('renderUnit environment', () => {
  it.each(['linux', 'darwin'] as const)('keeps the reply variables only in the reply-listener unit (%s)', (platform) => {
    const env = { PATH: '/usr/bin', OMC_NOTIFY: '1', OMC_REPLY_ROUTES: '1', OMC_CHANNEL_MEDIA: '1' };
    expect(renderUnit(unit({ name: 'reply-listener', platform, env })).content).toContain('OMC_REPLY_ROUTES');
    expect(renderUnit(unit({ name: 'reply-listener', platform, env })).content).toContain('OMC_NOTIFY');
    expect(renderUnit(unit({ name: 'wait', platform, env })).content).not.toContain('OMC_NOTIFY');
    expect(renderUnit(unit({ name: 'wait', platform, env })).content).not.toContain('OMC_CHANNEL_MEDIA');
  });

  it('omits variables that are not set', () => {
    const { content } = renderUnit(unit({ name: 'wait', platform: 'linux', env: { PATH: '/usr/bin' } }));
    expect(content).not.toContain('OMC_HOME');
    expect(content).not.toContain('OMC_RECOVER');
  });

  it.each([
    ['linux', 'wait'],
    ['linux', 'recover'],
    ['linux', 'reply-listener'],
    ['darwin', 'wait'],
    ['darwin', 'recover'],
    ['darwin', 'reply-listener'],
  ] as const)('never writes a platform token into the %s %s unit', (platform, name) => {
    const env = {
      PATH: '/usr/bin',
      DISCORD_BOT_TOKEN: TOKEN,
      TELEGRAM_BOT_TOKEN: TOKEN,
      OMC_TOKEN: TOKEN,
      OMC_NOTIFY: '1',
    };
    expect(renderUnit(unit({ name, platform, env })).content).not.toContain(TOKEN);
  });
});

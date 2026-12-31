import { homedir } from 'node:os';
import { join } from 'node:path';
import { platformAdapters, platformSwitchName } from '../../notifications/platforms/registry.js';

export type ServiceName = 'wait' | 'recover' | 'event-watch' | 'reply-listener';

export interface UnitInput {
  name: ServiceName;
  platform: 'linux' | 'darwin';
  /** Node binary the unit runs. */
  node: string;
  /** Path of the launcher copied to `<globalRoot>/services/launch.mjs`. */
  launcher: string;
  /** Only the names this module copies are read; any other variable never reaches the unit file. */
  env: NodeJS.ProcessEnv;
  /** Arguments passed to the launcher after the service name. */
  args: readonly string[];
}

export interface RenderedUnit {
  path: string;
  content: string;
}

/** Written into every unit file; `uninstall` removes only files that carry it. */
export const UNIT_MARKER = 'Installed by omc service';

/** Variables every service copies from the install environment; the Windows task writes the same list. */
export const SHARED_ENV = ['OMC_HOME', 'XDG_STATE_HOME', 'OMC_STATE_DIR', 'CLAUDE_CONFIG_DIR', 'OMC_DAEMON_HANDOFF'];
/** Variables only the reply listener copies from the install environment. */
export const REPLY_ENV = [
  'OMC_NOTIFY',
  'OMC_NOTIFY_PROFILE',
  'OMC_NOTIFY_OUTBOX',
  'OMC_CHANNEL_STREAM',
  'OMC_CHANNEL_MEDIA',
  'OMC_REPLY_ENABLED',
  'OMC_REPLY_ROUTES',
];
/**
 * Variables only the wait service copies from the install environment: the worker-panel quota wait, the multiplexer, and the tmux
 * and herdr paths. They are the entries of DAEMON_ENV_ALLOWLIST (rate-limit-wait/daemon.ts) that concern the quota wait, so the
 * unit gets what the ordinary daemon gets from the shell. The quota key is read from a key file; no credential is listed.
 */
export const WAIT_ENV = [
  'OMC_PANEL_QUOTA_WAIT',
  'OMC_PANEL_QUOTA_WAIT_CODES',
  'OMC_PANEL_QUOTA_END_CODES',
  'OMC_PANEL_QUOTA_WAIT_MAX',
  'OMC_PANEL_QUOTA_WAIT_MARGIN_S',
  'OMC_PANEL_SESSION_PREFIX',
  'OMC_PANEL_WRAPPER_OWNS_RE',
  'OMC_PANEL_QUOTA_STATE',
  'OMC_PANEL_QUOTA_JOURNAL',
  'OMC_PANEL_QUOTA_KEY_FILE',
  'OMC_PANEL_QUOTA_READ_URL',
  'OMC_PANEL_QUOTA_PASS_LIMIT_S',
  'OMC_PANEL_QUOTA_WEEK_UNIT',
  'OMC_TEAM_MULTIPLEXER',
  'HERDR_BIN_PATH',
  'TMUX_TMPDIR',
];
/** The variable each service sets to 1 to turn on its feature. */
export const SWITCH: Partial<Record<ServiceName, string>> = { recover: 'OMC_RECOVER', 'event-watch': 'OMC_EVENT_WATCH' };
/** The notification platform switches a service copies when they are set to 1; the chat adapters' switches are added to them. */
const PLATFORM_SWITCHES = ['OMC_TELEGRAM', 'OMC_DISCORD', 'OMC_SLACK', 'OMC_FEISHU', 'OMC_WEBHOOK'];
const SAFE_WORD = /^[A-Za-z0-9_./:=@+,-]+$/;
const XML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

type EnvPair = [string, string];

function assertOneLine(value: string): void {
  if (/[\r\n]/.test(value)) throw new Error('service unit values must be a single line');
}

/**
 * Every variable a service carries, by name: its markers, the variables it copies from `env`, each platform switch that is set
 * to 1 there, and the feature switch of the service. Only the names listed here are read, so no other value, token included,
 * reaches a unit. The Windows environment file takes the same list.
 */
export function serviceEnv(name: ServiceName, launcher: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const values: Record<string, string> = {
    OMC_SERVICE: '1',
    OMC_SERVICE_NAME: name,
    OMC_SERVICE_LAUNCHER: launcher,
  };
  const copied = [
    'PATH',
    ...SHARED_ENV,
    ...(name === 'reply-listener' ? REPLY_ENV : []),
    ...(name === 'wait' ? WAIT_ENV : []),
  ];
  for (const key of copied) {
    const value = env[key];
    if (value) values[key] = value;
  }
  const platforms = [...PLATFORM_SWITCHES, ...platformAdapters().map((adapter) => platformSwitchName(adapter.id))];
  for (const key of platforms) {
    if (env[key] === '1') values[key] = '1';
  }
  const sw = SWITCH[name];
  if (sw) values[sw] = '1';
  return values;
}

/** One systemd ExecStart word. Quoted when it is not plain; `$` and `%` are doubled so systemd does not expand them. */
function execWord(value: string): string {
  assertOneLine(value);
  if (SAFE_WORD.test(value)) return value;
  return `"${value.replace(/[\\"$%]/g, (c) => (c === '$' || c === '%' ? c + c : `\\${c}`))}"`;
}

/** One systemd Environment= assignment, always quoted so spaces survive. */
function environmentLine([key, value]: EnvPair): string {
  const assignment = `${key}=${value}`;
  assertOneLine(assignment);
  return `Environment="${assignment.replace(/[\\"%]/g, (c) => (c === '%' ? '%%' : `\\${c}`))}"`;
}

function xml(value: string): string {
  assertOneLine(value);
  return value.replace(/[&<>"']/g, (c) => XML_ENTITIES[c]);
}

function systemdUnit(input: UnitInput, env: Record<string, string>): string {
  const recover = input.name === 'recover';
  const execStart = [input.node, input.launcher, input.name, ...input.args].map(execWord).join(' ');
  const lines = [
    `# ${UNIT_MARKER}`,
    '[Unit]',
    `Description=OMC ${input.name}`,
    '',
    '[Service]',
    ...(recover ? ['Type=oneshot', 'RemainAfterExit=yes', 'KillMode=process'] : []),
    `ExecStart=${execStart}`,
    ...Object.entries(env).map(environmentLine),
    ...(recover ? [] : ['Restart=on-failure', 'RestartSec=10']),
    '',
    '[Install]',
    'WantedBy=default.target',
  ];
  return `${lines.join('\n')}\n`;
}

function launchdPlist(input: UnitInput, env: Record<string, string>): string {
  const recover = input.name === 'recover';
  const argument = (value: string) => `    <string>${xml(value)}</string>`;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    `<!-- ${UNIT_MARKER} -->`,
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>com.oh-my-claudecode.${input.name}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...[input.node, input.launcher, input.name, ...input.args].map(argument),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...Object.entries(env).flatMap(([key, value]) => [`    <key>${xml(key)}</key>`, argument(value)]),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    ...(recover
      ? ['  <key>AbandonProcessGroup</key>', '  <true/>']
      : [
          '  <key>KeepAlive</key>',
          '  <dict>',
          '    <key>SuccessfulExit</key>',
          '    <false/>',
          '  </dict>',
          '  <key>ThrottleInterval</key>',
          '  <integer>10</integer>',
        ]),
    '</dict>',
    '</plist>',
  ];
  return `${lines.join('\n')}\n`;
}

/** The unit file for one service: its path under the user's home and its exact content. Pure; writes nothing. */
export function renderUnit(input: UnitInput): RenderedUnit {
  const env = serviceEnv(input.name, input.launcher, input.env);
  if (input.platform === 'linux') {
    return {
      path: join(homedir(), '.config', 'systemd', 'user', `omc-${input.name}.service`),
      content: systemdUnit(input, env),
    };
  }
  return {
    path: join(homedir(), 'Library', 'LaunchAgents', `com.oh-my-claudecode.${input.name}.plist`),
    content: launchdPlist(input, env),
  };
}

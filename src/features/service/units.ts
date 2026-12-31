import { homedir } from 'node:os';
import { join } from 'node:path';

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
/** The variable each service sets to 1 to turn on its feature. */
export const SWITCH: Partial<Record<ServiceName, string>> = { recover: 'OMC_RECOVER', 'event-watch': 'OMC_EVENT_WATCH' };
const SAFE_WORD = /^[A-Za-z0-9_./:=@+,-]+$/;
const XML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

type EnvPair = [string, string];

function assertOneLine(value: string): void {
  if (/[\r\n]/.test(value)) throw new Error('service unit values must be a single line');
}

function serviceEnv(input: UnitInput): EnvPair[] {
  const pairs: EnvPair[] = [
    ['OMC_SERVICE', '1'],
    ['OMC_SERVICE_NAME', input.name],
    ['OMC_SERVICE_LAUNCHER', input.launcher],
  ];
  const copied = ['PATH', ...SHARED_ENV, ...(input.name === 'reply-listener' ? REPLY_ENV : [])];
  for (const key of copied) {
    const value = input.env[key];
    if (value) pairs.push([key, value]);
  }
  const sw = SWITCH[input.name];
  if (sw) pairs.push([sw, '1']);
  return pairs;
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

function systemdUnit(input: UnitInput, env: EnvPair[]): string {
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
    ...env.map(environmentLine),
    ...(recover ? [] : ['Restart=on-failure', 'RestartSec=10']),
    '',
    '[Install]',
    'WantedBy=default.target',
  ];
  return `${lines.join('\n')}\n`;
}

function launchdPlist(input: UnitInput, env: EnvPair[]): string {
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
    ...env.flatMap(([key, value]) => [`    <key>${xml(key)}</key>`, argument(value)]),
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
  const env = serviceEnv(input);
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

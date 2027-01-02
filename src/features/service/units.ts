import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';

export type ServiceName = 'wait' | 'recover' | 'event-watch' | 'reply-listener';

export interface UnitInput {
  name: ServiceName;
  platform: 'linux' | 'darwin';
  /** Node binary the unit runs. */
  node: string;
  /** Path of the launcher copied to `<home>/.omc/services/launch.mjs`. */
  launcher: string;
  /** The variables the unit carries, written as given and in order. install picks them (RecordedEnv.values). */
  env: Readonly<Record<string, string>>;
  /** Arguments passed to the launcher after the service name. */
  args: readonly string[];
}

export interface RenderedUnit {
  path: string;
  content: string;
}

/** Written into every unit file; `uninstall` removes only files that carry it. */
export const UNIT_MARKER = 'Installed by omc service';

const SAFE_WORD = /^[A-Za-z0-9_./:=@+,-]+$/;
const XML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

type EnvPair = [string, string];

function assertOneLine(value: string): void {
  if (/[\r\n]/.test(value)) throw new Error('service unit values must be a single line');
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

function systemdUnit(input: UnitInput, env: Readonly<Record<string, string>>): string {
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

function launchdPlist(input: UnitInput, env: Readonly<Record<string, string>>): string {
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
  if (input.platform === 'linux') {
    return {
      path: join(homedir(), '.config', 'systemd', 'user', `omc-${input.name}.service`),
      content: systemdUnit(input, input.env),
    };
  }
  return {
    path: join(homedir(), 'Library', 'LaunchAgents', `com.oh-my-claudecode.${input.name}.plist`),
    content: launchdPlist(input, input.env),
  };
}

/**
 * The node binary the services run: a PATH entry whose realpath is the running binary, so a Homebrew upgrade to a new
 * version directory keeps the unit valid. The entry may reach the binary through a directory link (Homebrew's opt/node@22).
 * Directories of fnm's per-shell multishells are skipped: they are removed when their shell ends, and the running binary
 * is then the stable choice.
 */
export function stableNodePath(): string {
  const running = process.execPath;
  let real: string;
  try {
    real = realpathSync.native(running);
  } catch {
    return running;
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir) || dir.includes('fnm_multishells')) continue;
    const candidate = join(dir, basename(running));
    try {
      if (realpathSync.native(candidate) === real) return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return running;
}

/**
 * What a registered host runs: its operating system and login shell. ssh_exec probes a host once, before its first
 * command, and keeps the result in a state file per host. The description of ssh_exec lists the result, and a Windows
 * host gets a working-directory prefix for its shell.
 *
 * The classification follows packages/coding-agent/src/ssh/connection-manager.ts of gajae-code (MIT licence).
 */

import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { basename } from 'path';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { atomicWriteJsonSync } from './atomic-write.js';
import type { SshHostEntry } from './ssh-hosts.js';

export type SshHostOs = 'windows' | 'macos' | 'linux' | 'unknown';
export type SshHostShell = 'bash' | 'zsh' | 'powershell' | 'cmd' | 'sh' | 'unknown';

export interface SshHostInfo {
  os: SshHostOs;
  shell: SshHostShell;
}

/**
 * Every probe line starts with this marker. A login banner or motd printed before the probe line has no marker, so it is
 * never taken for the result.
 */
export const HOST_INFO_MARKER = 'OMC_HOSTINFO|';

/**
 * POSIX hosts print "$OSTYPE|$SHELL|$BASH_VERSION" after the marker. A cmd host does not expand them, so the fallback prints
 * "%OS%|%COMSPEC%|" after the marker.
 */
export const HOST_INFO_PROBE_COMMAND =
  `echo "${HOST_INFO_MARKER}$OSTYPE|$SHELL|$BASH_VERSION" 2>/dev/null || echo "${HOST_INFO_MARKER}%OS%|%COMSPEC%|"`;

const OS_VALUES: readonly string[] = ['windows', 'macos', 'linux', 'unknown'];
const SHELL_VALUES: readonly string[] = ['bash', 'zsh', 'powershell', 'cmd', 'sh', 'unknown'];

/**
 * Classifies the marked line of the probe output. Returns undefined when no line carries the marker. Unexpanded POSIX
 * variables mean a Windows host.
 */
export function classifyHostInfo(output: string): SshHostInfo | undefined {
  const marked = output
    .split('\n')
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.startsWith(HOST_INFO_MARKER));
  if (marked === undefined) return undefined;
  const line = marked.slice(HOST_INFO_MARKER.length);
  const [osPart = '', shellPart = ''] = line.split('|');
  const os = osPart.trim().toLowerCase();
  const shell = shellPart.trim().toLowerCase();
  const cmdEcho = line.includes('%OS%') || line.includes('%COMSPEC%');
  const unexpandedPosix = /\$(OSTYPE|SHELL|BASH_VERSION)/.test(line);
  const windows =
    cmdEcho ||
    unexpandedPosix ||
    ['windows', 'msys', 'cygwin', 'mingw', 'win32'].some((marker) => os.includes(marker)) ||
    shell.includes('cmd') ||
    shell.includes('powershell');

  let osKind: SshHostOs = 'unknown';
  if (windows) osKind = 'windows';
  else if (os.includes('darwin')) osKind = 'macos';
  else if (os.includes('linux') || os.includes('gnu')) osKind = 'linux';

  let shellKind: SshHostShell = 'unknown';
  if (cmdEcho || shell.includes('cmd')) shellKind = 'cmd';
  else if (shell.includes('bash')) shellKind = 'bash';
  else if (shell.includes('zsh')) shellKind = 'zsh';
  else if (shell.includes('pwsh') || shell.includes('powershell')) shellKind = 'powershell';
  else if (basename(shell.replace(/\\/g, '/')) === 'sh') shellKind = 'sh';

  return { os: osKind, shell: shellKind };
}

/** The state file of one host. The identity is the registry name, the address, the user and the port. */
export function hostInfoPath(entry: SshHostEntry): string {
  const identity = `${entry.name}|${entry.host}|${entry.user ?? ''}|${entry.port ?? ''}`;
  const digest = createHash('sha256').update(identity).digest('hex');
  return getGlobalOmcStatePath('ssh-host-info', `${digest}.json`);
}

/** The stored host info, or undefined when there is none or the file does not hold a valid result. */
export function readSshHostInfo(entry: SshHostEntry): SshHostInfo | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(hostInfoPath(entry), 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { os, shell } = parsed as Record<string, unknown>;
  if (typeof os !== 'string' || !OS_VALUES.includes(os)) return undefined;
  if (typeof shell !== 'string' || !SHELL_VALUES.includes(shell)) return undefined;
  return { os: os as SshHostOs, shell: shell as SshHostShell };
}

export function writeSshHostInfo(entry: SshHostEntry, info: SshHostInfo): void {
  atomicWriteJsonSync(hostInfoPath(entry), info);
}

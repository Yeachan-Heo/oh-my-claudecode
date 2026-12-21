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
 * "%OS%|%COMSPEC%|" after the marker. A cmd host keeps the quotes that echo was given around its text; markedLine accepts
 * a quoted line too, so the marker is found there as well.
 */
export const HOST_INFO_PROBE_COMMAND =
  `echo "${HOST_INFO_MARKER}$OSTYPE|$SHELL|$BASH_VERSION" 2>/dev/null || echo "${HOST_INFO_MARKER}%OS%|%COMSPEC%|"`;

/** Every PowerShell probe line starts with this marker, followed by the major version of PowerShell. */
export const POWERSHELL_PROBE_MARKER = 'omc-ps:';

/**
 * The second probe, run only when the POSIX probe gives no answer: a PowerShell host runs it, and it fails to parse the
 * POSIX probe (Windows PowerShell 5.1) or expands no POSIX variable (PowerShell 7).
 */
export const POWERSHELL_PROBE_COMMAND = `Write-Output "${POWERSHELL_PROBE_MARKER}$($PSVersionTable.PSVersion.Major)"`;

const OS_VALUES: readonly string[] = ['windows', 'macos', 'linux', 'unknown'];
const SHELL_VALUES: readonly string[] = ['bash', 'zsh', 'powershell', 'cmd', 'sh', 'unknown'];

/** The line without surrounding quotes that cmd.exe keeps around an echo argument. */
function unquotedLine(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length >= 2) {
    const quote = trimmed[0];
    if ((quote === '"' || quote === "'") && trimmed.endsWith(quote)) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

/** The rest of the first line of the output that starts with the marker, or undefined when no line does. */
function markedLine(output: string, marker: string): string | undefined {
  const marked = output
    .split('\n')
    .map(unquotedLine)
    .find((candidate) => candidate.startsWith(marker));
  return marked === undefined ? undefined : marked.slice(marker.length);
}

/**
 * Classifies the marked line of the probe output. Returns undefined when no line carries the marker, and when the line has
 * neither an OS nor a shell (a PowerShell 7 host expands no POSIX variable and prints only separators). Unexpanded POSIX
 * variables mean a Windows host.
 */
export function classifyHostInfo(output: string): SshHostInfo | undefined {
  const line = markedLine(output, HOST_INFO_MARKER);
  if (line === undefined) return undefined;
  const [osPart = '', shellPart = ''] = line.split('|');
  const os = osPart.trim().toLowerCase();
  const shell = shellPart.trim().toLowerCase();
  if (os === '' && shell === '') return undefined;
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

/**
 * Classifies the output of the PowerShell probe: the major version after the marker. A PowerShell host is taken as Windows,
 * which is where ssh_exec quotes the working directory for PowerShell.
 */
export function classifyPowerShellProbe(output: string): SshHostInfo | undefined {
  const version = markedLine(output, POWERSHELL_PROBE_MARKER);
  if (version === undefined || !/^\d+$/.test(version)) return undefined;
  return { os: 'windows', shell: 'powershell' };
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

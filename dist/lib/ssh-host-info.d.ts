/**
 * What a registered host runs: its operating system and login shell. ssh_exec probes a host once, before its first
 * command, and keeps the result in a state file per host. The description of ssh_exec lists the result, and a Windows
 * host gets a working-directory prefix for its shell.
 *
 * The classification follows packages/coding-agent/src/ssh/connection-manager.ts of gajae-code (MIT licence).
 */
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
export declare const HOST_INFO_MARKER = "OMC_HOSTINFO|";
/**
 * POSIX hosts print "$OSTYPE|$SHELL|$BASH_VERSION" after the marker. A cmd host does not expand them, so the fallback prints
 * "%OS%|%COMSPEC%|" after the marker.
 */
export declare const HOST_INFO_PROBE_COMMAND = "echo \"OMC_HOSTINFO|$OSTYPE|$SHELL|$BASH_VERSION\" 2>/dev/null || echo \"OMC_HOSTINFO|%OS%|%COMSPEC%|\"";
/** Every PowerShell probe line starts with this marker, followed by the major version of PowerShell. */
export declare const POWERSHELL_PROBE_MARKER = "omc-ps:";
/**
 * The second probe, run only when the POSIX probe gives no answer: a PowerShell host runs it, and it fails to parse the
 * POSIX probe (Windows PowerShell 5.1) or expands no POSIX variable (PowerShell 7).
 */
export declare const POWERSHELL_PROBE_COMMAND = "Write-Output \"omc-ps:$($PSVersionTable.PSVersion.Major)\"";
/**
 * Classifies the marked line of the probe output. Returns undefined when no line carries the marker, and when the line has
 * neither an OS nor a shell (a PowerShell 7 host expands no POSIX variable and prints only separators). Unexpanded POSIX
 * variables mean a Windows host.
 */
export declare function classifyHostInfo(output: string): SshHostInfo | undefined;
/**
 * Classifies the output of the PowerShell probe: the major version after the marker. A PowerShell host is taken as Windows,
 * which is where ssh_exec quotes the working directory for PowerShell.
 */
export declare function classifyPowerShellProbe(output: string): SshHostInfo | undefined;
/** The state file of one host. The identity is the registry name, the address, the user and the port. */
export declare function hostInfoPath(entry: SshHostEntry): string;
/** The stored host info, or undefined when there is none or the file does not hold a valid result. */
export declare function readSshHostInfo(entry: SshHostEntry): SshHostInfo | undefined;
export declare function writeSshHostInfo(entry: SshHostEntry, info: SshHostInfo): void;

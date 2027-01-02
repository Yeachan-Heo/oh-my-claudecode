import { basename } from 'node:path';

/** Agents that Git, or a program it runs, starts and leaves running. They serve every repository of the user and move no refs. */
const AGENT_NAMES: ReadonlySet<string> = new Set([
  'gpg-agent', 'scdaemon', 'dirmngr', 'keyboxd', 'ssh-agent', 'watchman', 'git-credential-cache--daemon',
]);
const GIT_AGENT_COMMANDS: ReadonlySet<string> = new Set(['credential-cache--daemon', 'fsmonitor--daemon']);
/** Options of Git before its command whose value is the next word. */
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix', '--list-cmds',
]);

// For a row of the Windows process table, which has the command as one text. Names have no case there, and an unquoted path can have spaces.
// PowerShell reads the same patterns.
const WINDOWS_AGENT_NAME = `^(?:${Array.from(AGENT_NAMES).join('|')})(?:\\.exe)?$`;
const WINDOWS_GIT_NAME = '^git(?:\\.exe)?$';
const WINDOWS_VALUE_OPTION = `"?(?:${Array.from(GIT_VALUE_OPTIONS).join('|')})"?\\s`;
const WINDOWS_WORD = '(?:"[^"]*"|[^\\s"])+';
const WINDOWS_GIT_OPTIONS = `(?:${WINDOWS_VALUE_OPTION}\\s*${WINDOWS_WORD}\\s+|(?!${WINDOWS_VALUE_OPTION})(?="?-)${WINDOWS_WORD}\\s+)*`;
const WINDOWS_GIT_AGENT_COMMAND = `^\\s*(?:"[^"]*"|[^"]*?\\bgit\\.exe(?=\\s)|\\S+)\\s+${WINDOWS_GIT_OPTIONS}"?(?:${Array.from(GIT_AGENT_COMMANDS).join('|')})(?![\\w-])`;

/** Whether a row of the Windows process table is such an agent. */
export function isWindowsAgent(name: string, commandLine: string): boolean {
  const matches = (pattern: string, text: string): boolean => new RegExp(pattern, 'i').test(text);
  return matches(WINDOWS_AGENT_NAME, name) || (matches(WINDOWS_GIT_NAME, name) && matches(WINDOWS_GIT_AGENT_COMMAND, commandLine));
}

/** The same as a PowerShell condition on a `$row` of Win32_Process. */
export const WINDOWS_AGENT_ROW = `[string]$row.Name -match '${WINDOWS_AGENT_NAME}' -or ([string]$row.Name -match '${WINDOWS_GIT_NAME}' -and [string]$row.CommandLine -match '${WINDOWS_GIT_AGENT_COMMAND}')`;

/** The command of Git in its arguments, such as `commit` in `git -C <path> commit`. */
function gitCommandOf(command: string[]): string {
  let at = 1;
  while (command[at]?.startsWith('-')) at += GIT_VALUE_OPTIONS.has(command[at]!) ? 2 : 1;
  return command[at] ?? '';
}

export function isAgent(command: string[]): boolean {
  const name = basename(command[0] ?? '');
  // A shared SSH connection renames itself to `ssh: <socket> [mux]`.
  return AGENT_NAMES.has(name) || (name === 'git' && GIT_AGENT_COMMANDS.has(gitCommandOf(command))) || /^ssh: .*\[mux\]/.test(command[0] ?? '');
}

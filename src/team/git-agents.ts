import { basename } from 'node:path';

/** Agents that Git, or a program it runs, starts and leaves running. They serve every repository of the user and move no refs. */
const AGENT_NAMES: ReadonlySet<string> = new Set([
  'gpg-agent', 'scdaemon', 'dirmngr', 'keyboxd', 'ssh-agent', 'watchman', 'git-credential-cache--daemon',
]);
const GIT_AGENT_COMMANDS: ReadonlySet<string> = new Set(['credential-cache--daemon', 'fsmonitor--daemon']);

export function isAgent(command: string[]): boolean {
  const name = basename(command[0] ?? '');
  // A shared SSH connection renames itself to `ssh: <socket> [mux]`.
  return AGENT_NAMES.has(name) || (name === 'git' && GIT_AGENT_COMMANDS.has(command[1] ?? '')) || /^ssh: .*\[mux\]/.test(command[0] ?? '');
}

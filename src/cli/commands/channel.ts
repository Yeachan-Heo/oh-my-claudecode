import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { getGitTopLevel, getOmcRoot } from '../../lib/worktree-paths.js';
import { CHANNEL_SERVER_NAME, type ChannelServerEntry, channelServerEntry } from '../../mcp/channel-config.js';
import { parseChannelSourceList } from '../../mcp/channel-sources.js';
import { quoteForCmd } from '../tmux-utils.js';

const DEFAULT_SOURCES = 'inbox';

interface ChannelOptions {
  sources: string;
}

interface McpConfig {
  mcpServers: Record<string, ChannelServerEntry>;
}

/**
 * `omc channel` command group. `launch` starts Claude Code with the omc-channel server that carries the
 * sources named by --sources. Off unless OMC_CHANNEL=1. The server is not written to the shared MCP registry,
 * so ordinary sessions do not start its sources.
 */
export function channelCommand(): Command {
  const channel = new Command('channel');
  channel.description('Run Claude Code with the omc-channel server (requires OMC_CHANNEL=1)');

  channel
    .command('launch')
    .description('Start claude with the omc-channel server; arguments after -- go to claude')
    .option('--sources <list>', 'comma-separated channel sources', DEFAULT_SOURCES)
    .allowExcessArguments(true)
    .action((options: ChannelOptions, command: Command) => runLaunch(options, command.args));

  channel
    .command('print-config')
    .description('Print the MCP config for .mcp.json (without OMC_CHANNEL, which the shell that starts claude exports)')
    .option('--sources <list>', 'comma-separated channel sources', DEFAULT_SOURCES)
    .action((options: ChannelOptions) => runPrintConfig(options));

  return channel;
}

function runLaunch(options: ChannelOptions, claudeArgs: string[]): void {
  if (!requireChannelSwitch('omc channel launch')) return;
  // Only the private launch config sets the switch: the entry that print-config prints leaves it to the shell that starts claude.
  const config = mcpConfig(options.sources, { OMC_CHANNEL: '1' });
  if (config === null) return;
  const configPath = writeMcpConfig(config);
  // The flag takes its value after '=': claude reads a space-separated value as a list of servers, which would take the arguments after it.
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnClaude([
      '--mcp-config',
      configPath,
      `--dangerously-load-development-channels=server:${CHANNEL_SERVER_NAME}`,
      ...claudeArgs,
    ]);
  } catch (error) {
    console.error(`Cannot start claude: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  if (result.error) {
    console.error(`Cannot start claude: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  if (process.platform === 'win32' && result.status === 9009) {
    console.error('Cannot start claude: claude is not in PATH.');
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
}

/**
 * Starts claude. On Windows the command always goes through cmd.exe, as runClaudeDirect in launch.ts does: a direct
 * spawn of 'claude' searches the project directory before PATH on Node 20, so a claude.exe planted there would run.
 * cmd.exe honours NoDefaultCurrentDirectoryInExePath, which the CLI entry sets. Elsewhere claude is spawned directly.
 */
function spawnClaude(args: string[]): ReturnType<typeof spawnSync> {
  if (process.platform !== 'win32') return spawnSync('claude', args, { stdio: 'inherit' });
  const comspec = process.env.COMSPEC || 'cmd.exe';
  const commandLine = ['claude', ...args].map(cmdArgument).join(' ');
  return spawnSync(comspec, ['/d', '/s', '/c', commandLine], { stdio: 'inherit', windowsVerbatimArguments: true });
}

/**
 * One argument on the cmd.exe command line, quoted as quoteForCmd does. Four forms do not reach claude.cmd unchanged
 * and are refused with a message: a percent sign (cmd.exe expands %name%), a line break or NUL, a backslash before a
 * quote (the quote is read as literal, so the closing quote is lost), and a final backslash in a quoted argument (the
 * closing quote is read as literal, so the next argument joins this one).
 */
function cmdArgument(arg: string): string {
  if (/[\0\r\n%]/.test(arg)) {
    throw new Error(
      `an argument ${JSON.stringify(arg)} has a line break, a NUL or a % sign, which claude.cmd cannot receive through cmd.exe`,
    );
  }
  if (/\\"/.test(arg)) {
    throw new Error('an argument has a backslash before a quote, which claude.cmd cannot receive through cmd.exe');
  }
  const quoted = quoteForCmd(arg);
  if (quoted !== arg && arg.endsWith('\\')) {
    throw new Error(
      'an argument is quoted for cmd.exe and ends with a backslash, which cmd.exe would join to the next argument',
    );
  }
  return quoted;
}

function runPrintConfig(options: ChannelOptions): void {
  if (!requireChannelSwitch('omc channel print-config')) return;
  const config = mcpConfig(options.sources);
  if (config === null) return;
  console.log(JSON.stringify(config, null, 2));
}

function requireChannelSwitch(command: string): boolean {
  if (process.env.OMC_CHANNEL === '1') return true;
  console.error(`${command} is off. Set OMC_CHANNEL=1 to enable it.`);
  process.exitCode = 1;
  return false;
}

/** The MCP config for the sources, or null (with the error printed) when the omc-channel bundle is missing. */
function mcpConfig(sources: string, env: Record<string, string> = {}): McpConfig | null {
  const entry = channelServerEntry(parseChannelSourceList(sources));
  if (entry === null) {
    console.error('The omc-channel bundle (bridge/channel-mcp.cjs) is missing from this installation.');
    process.exitCode = 1;
    return null;
  }
  return { mcpServers: { [CHANNEL_SERVER_NAME]: { ...entry, env: { ...entry.env, ...env } } } };
}

/** Writes the config to the channel state directory, mode 0600, and returns its path. */
function writeMcpConfig(config: McpConfig): string {
  const dir = join(getOmcRoot(getGitTopLevel() ?? process.cwd()), 'state', 'channel');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'mcp-config.json');
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // writeFileSync keeps the mode of an existing file, so set it explicitly.
  chmodSync(path, 0o600);
  return path;
}

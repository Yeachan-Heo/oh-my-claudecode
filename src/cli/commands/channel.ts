import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { getGitTopLevel, getOmcRoot } from '../../lib/worktree-paths.js';
import { CHANNEL_SERVER_NAME, type ChannelServerEntry, channelServerEntry } from '../../mcp/channel-config.js';
import { parseChannelSourceList } from '../../mcp/channel-sources.js';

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
    .description('Print the MCP config that launch writes')
    .option('--sources <list>', 'comma-separated channel sources', DEFAULT_SOURCES)
    .action((options: ChannelOptions) => runPrintConfig(options));

  return channel;
}

function runLaunch(options: ChannelOptions, claudeArgs: string[]): void {
  if (!requireChannelSwitch('omc channel launch')) return;
  const config = mcpConfig(options.sources);
  if (config === null) return;
  const configPath = writeMcpConfig(config);
  const result = spawnSync(
    'claude',
    [
      '--mcp-config',
      configPath,
      '--dangerously-load-development-channels',
      `server:${CHANNEL_SERVER_NAME}`,
      ...claudeArgs,
    ],
    { stdio: 'inherit' },
  );
  if (result.error) {
    console.error(`Cannot start claude: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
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
function mcpConfig(sources: string): McpConfig | null {
  const entry = channelServerEntry(parseChannelSourceList(sources));
  if (entry === null) {
    console.error('The omc-channel bundle (bridge/channel-mcp.cjs) is missing from this installation.');
    process.exitCode = 1;
    return null;
  }
  return { mcpServers: { [CHANNEL_SERVER_NAME]: entry } };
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

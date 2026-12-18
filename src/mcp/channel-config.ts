import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const CHANNEL_SERVER_NAME = 'omc-channel';

export interface ChannelServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * The omc-channel server entry for an MCP config. The server bundle sits next to the running CLI.
 * `sources` are the names that OMC_CHANNEL_SOURCES lists in the server process.
 */
export function channelServerEntry(sources: readonly string[]): ChannelServerEntry {
  return {
    command: process.execPath,
    args: [join(dirname(realpathSync(process.argv[1])), 'channel-mcp.cjs')],
    env: { OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: sources.join(',') },
  };
}

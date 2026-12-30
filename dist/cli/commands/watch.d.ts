import { Command } from 'commander';
import { type ChannelServerEntry } from '../../mcp/channel-config.js';
/**
 * `omc watch` command group. `omc watch comments` sends AI comments from repo
 * files to a session. Off unless OMC_WATCH=1; the channel sink and the
 * printed MCP config also need OMC_CHANNEL=1.
 */
export declare function watchCommand(): Command;
/**
 * The .mcp.json entry for the omc-channel server with the inbox source, or null when its bundle is missing.
 * The entry starts the inbox source only when the shell that starts Claude Code exports OMC_CHANNEL=1: the entry itself does not set it.
 */
export declare function channelMcpConfig(moduleDir: string): {
    mcpServers: Record<string, ChannelServerEntry>;
} | null;

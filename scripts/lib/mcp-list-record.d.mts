/** The MCP server list of a session, recorded at SessionStart (mcp-list-record.mjs). */

import type { ConfiguredServer } from './mcp-config.mjs';

export type McpServerSource = ConfiguredServer['source'];

export interface McpFingerprint {
  /** 16 hex characters: a digest of the server's definition without the values of env and headers. */
  hash: string;
  source: McpServerSource;
}

export type McpListRecordSource = 'startup' | 'resume' | 'compact' | 'clear';

export interface RecordMcpListOptions {
  sessionId: string;
  source: McpListRecordSource;
  cwd: string;
  tmuxPane?: string | null;
  tmuxSocket?: string | null;
  /** The process that runs the hook. A clear copies only a record written by the same process. */
  hostPid?: number | null;
  configDir?: string | null;
  /** The Map that configuredServers returns. Its servers marked disabled are recorded by name. */
  servers?: ReadonlyMap<string, ConfiguredServer>;
  /** Milliseconds since the epoch, for recorded_at. */
  now?: number;
}

/**
 * One fingerprint per server, keyed by server name, from the Map that configuredServers returns. Throws on any other value,
 * on a server without an object entry, and on a server with an unknown source.
 */
export function mcpFingerprint(servers: ReadonlyMap<string, ConfiguredServer>): Record<string, McpFingerprint>;

/**
 * Writes {OMC state}/mcp-lists/<sessionId>.json (mode 0600) and returns true. Writes only when OMC_MCP_LIST_RECORD is 1.
 * Returns false, and writes nothing, for a compact, a malformed session id, or a clear with no earlier record on the same
 * tmux pane, socket, working directory and host process (or with no tmux pane or host process). A clear copies servers,
 * disabled and recorded_at from that earlier record. Throws on an unknown source, on an invalid servers value, and on I/O errors.
 */
export function recordMcpList(options: RecordMcpListOptions): boolean;

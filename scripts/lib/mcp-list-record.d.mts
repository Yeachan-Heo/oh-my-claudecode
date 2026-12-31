/** The MCP server list of a session, recorded at SessionStart (mcp-list-record.mjs). */

export type McpServerSource = 'user' | 'local' | 'project' | 'plugin';

export interface McpServerEntry {
  /** The server definition as configured; only type, command, args, url, env names and header names are read. */
  config: Record<string, unknown>;
  source: McpServerSource;
}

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
  configDir?: string | null;
  servers?: Readonly<Record<string, McpServerEntry>>;
  /** Names of the servers switched off at this moment. */
  disabled?: readonly string[];
  /** Milliseconds since the epoch, for recorded_at. */
  now?: number;
}

/** One fingerprint per server, keyed by server name. Throws when a server has an unknown source. */
export function mcpFingerprint(servers: Readonly<Record<string, McpServerEntry>>): Record<string, McpFingerprint>;

/**
 * Writes {OMC state}/mcp-lists/<sessionId>.json (mode 0600) and returns true. Writes only when OMC_MCP_LIST_RECORD is 1.
 * Returns false, and writes nothing, for a compact, a malformed session id, or a clear with no earlier record on the same
 * tmux pane, socket and working directory. A clear copies servers, disabled and recorded_at from that earlier record.
 * Throws on an unknown source and on I/O errors.
 */
export function recordMcpList(options: RecordMcpListOptions): boolean;

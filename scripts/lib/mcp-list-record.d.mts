/** The MCP server list of a session, recorded at SessionStart (mcp-list-record.mjs). */

import type { ConfiguredServer } from './mcp-config.mjs';

export type McpServerSource = ConfiguredServer['source'];

export interface McpFingerprint {
  /** 16 hex characters: a digest of the server's definition without the values of env and headers. */
  hash: string;
  source: McpServerSource;
}

export type McpListRecordSource = 'startup' | 'resume' | 'fork' | 'compact' | 'clear';

export interface RecordMcpListOptions {
  sessionId: string;
  source: McpListRecordSource;
  cwd: string;
  tmuxPane?: string | null;
  tmuxSocket?: string | null;
  /** The process that runs the hook. A resume, fork or clear copies only a record written by the same process (pid and start time). */
  hostPid?: number | null;
  configDir?: string | null;
  /**
   * Returns the Map that configuredServers returns, or null when the configuration cannot be read completely. Called only when no
   * earlier record of the same host process is carried over; null then writes nothing.
   */
  servers?: () => ReadonlyMap<string, ConfiguredServer> | null;
  /**
   * The start identity of the host process, when the caller has read it already (null: unknown). Given, no probe runs and
   * identityTimeoutMs is not used.
   */
  knownHostStart?: string | null;
  /** Upper bound in milliseconds for the start identity probe of the host process (Windows starts PowerShell for it). Default 3000. */
  identityTimeoutMs?: number;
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
 * Returns false, and writes nothing, for a compact, a malformed session id, a clear with no earlier record of the same
 * tmux pane, socket, working directory and host process (or with no tmux pane or host process), or a `servers` call that
 * returns null. A resume, fork or clear with an earlier record of the same host process copies servers, disabled and recorded_at
 * from it without calling `servers`; otherwise a resume or fork writes the current list. Throws on an unknown source, on a
 * `servers` that is not a function, on an invalid value it returns, and on I/O errors.
 */
export function recordMcpList(options: RecordMcpListOptions): boolean;

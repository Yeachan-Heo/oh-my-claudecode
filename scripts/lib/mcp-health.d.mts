export type McpStatus =
  | 'connected'
  | 'needs-auth'
  | 'failed'
  | 'pending-approval'
  | 'disabled'
  | 'blocked'
  | 'not-configured'
  | 'not-checked';

export interface McpServerStatus {
  name: string;
  status: McpStatus;
}

export interface McpHealthRecord {
  /** ISO time of the check. */
  checkedAt: string;
  servers: McpServerStatus[];
}

export interface McpNoticeOptions {
  /** Server names from mcp.required. */
  required?: string[];
  /** True when tool search is off. */
  toolSearchOff?: boolean;
}

export const MCP_HEALTH_REFRESH_TIMEOUT_MS: number;
export const MCP_HEALTH_MAX_AGE_MS: number;
export const MCP_HEALTH_REFRESH_INTERVAL_MS: number;
export const MCP_HEALTH_NOTICE_MAX_BYTES: number;

export function mcpListCommands(
  platform?: string,
  env?: Record<string, string | undefined>,
): Array<{ command: string; args: string[]; verbatim: boolean; viaShell: boolean }>;
export function parseMcpList(text: string): McpServerStatus[];
export function claimMcpHealthRefresh(cwd: string, nowMs?: number): boolean;
export function refreshMcpHealth(cwd: string, nowMs?: number): McpHealthRecord | null;
export function mcpProjectRoot(cwd: string): string;
export function readMcpHealth(cwd: string, maxAgeMs?: number, nowMs?: number): McpHealthRecord | null;
export function requiredMcpServers(omcConfig: unknown): string[];
export function readRequiredServers(configPath: string): string[];
export function toolSearchDisabled(env: Record<string, string | undefined>): boolean;
export function mcpHealthNotice(health: McpHealthRecord, options?: McpNoticeOptions): string | null;

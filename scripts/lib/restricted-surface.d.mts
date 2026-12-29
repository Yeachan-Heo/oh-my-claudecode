/**
 * Types for scripts/lib/restricted-surface.mjs.
 */

export type RestrictionEnv = Readonly<Record<string, string | undefined>>;

export interface Restriction {
  args: string[];
  /** Notes of the Codex servers and configs that the restriction cannot switch off. */
  skipped: string[];
}

export const CLAUDE_EMPTY_MCP_CONFIG: string;

/** Codex arguments that switch web search and the native subagents off. They do not depend on the Codex home. */
export const CODEX_FEATURE_ARGS: string[];

export function restrictedSurfaceEnabled(env?: RestrictionEnv, defaultOn?: boolean): boolean;

export function codexMcpServers(options?: { env?: RestrictionEnv; cwd?: string }): { names: string[]; skipped: string[] };

export function codexRestrictArgs(options?: { env?: RestrictionEnv; cwd?: string }): Restriction;

export function claudeRestrictArgs(mcpConfig?: string): string[];

export function readOnlyRestriction(
  provider: string,
  options?: { env?: RestrictionEnv; cwd?: string; defaultOn?: boolean; mcpConfigFile?: string },
): Restriction;

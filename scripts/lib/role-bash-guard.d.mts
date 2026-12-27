// Declarations for scripts/lib/role-bash-guard.mjs, for the TypeScript sources and tests that import it.

/** The verdict on a Bash command text or a tool call: ok, or the reason it is refused. */
export type RoleBashVerdict = { ok: true; reason: null } | { ok: false; reason: string };

export interface RoleBashOptions {
  /** The hook working directory; a /tmp redirect must not write into it. */
  cwd?: string;
  teamApi?: boolean;
  ownWorkerDir?: string;
}

export const DELEGATION_ROLE_ALIASES: Readonly<Record<string, string>>;
export const DEFAULT_ROLE_BASH_GUARD_ROLES: string;

export function canonicalTeamRole(role: string): string;
/** Judges a Bash command text under a profile: 'readonly' or 'verify'. */
export function evaluateRoleBash(command: string, profile: string, options?: RoleBashOptions): RoleBashVerdict;
export function evaluateRoleToolCall(profile: string, toolName: string, toolInput: unknown, options?: RoleBashOptions): RoleBashVerdict;
export function parseRoleBashRoles(text: string): Map<string, string>;
export function roleBashAllowedSummary(profile: string, omitted?: ReadonlySet<string>): string;
export function roleBashGuardMode(env?: Record<string, string | undefined>): string;
export function roleBashGuardRoles(env?: Record<string, string | undefined>): Map<string, string>;
export function roleGuardsTool(profile: string, toolName: string): boolean;

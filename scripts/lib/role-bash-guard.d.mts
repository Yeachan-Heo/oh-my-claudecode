// Declarations for scripts/lib/role-bash-guard.mjs, for the TypeScript sources and tests that import it.

export interface RoleBashVerdict {
  ok: boolean;
  reason: string | null;
}

export interface RoleBashOptions {
  teamApi?: boolean;
  ownWorkerDir?: string;
}

export const DELEGATION_ROLE_ALIASES: Readonly<Record<string, string>>;
export const DEFAULT_ROLE_BASH_GUARD_ROLES: string;

export function canonicalTeamRole(role: string): string;
export function evaluateRoleBash(command: string, profile: string, options?: RoleBashOptions): RoleBashVerdict;
export function evaluateRoleToolCall(profile: string, toolName: string, toolInput: unknown, options?: RoleBashOptions): RoleBashVerdict;
export function parseRoleBashRoles(text: string): Map<string, string>;
export function roleBashAllowedSummary(profile: string, omitted?: ReadonlySet<string>): string;
export function roleBashGuardMode(env?: Record<string, string | undefined>): string;
export function roleBashGuardRoles(env?: Record<string, string | undefined>): Map<string, string>;
export function roleGuardsTool(profile: string, toolName: string): boolean;

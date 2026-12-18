/**
 * Types for scripts/lib/restricted-surface.mjs.
 */

export type CodexRestrictOptions = { codexHome?: string; cwd?: string };

export function restrictedSurfaceEnabled(env?: Readonly<Record<string, string | undefined>>): boolean;

export function codexHomeDir(env?: Readonly<Record<string, string | undefined>>): string;

export function codexMcpServerNames(options?: CodexRestrictOptions): string[];

export function codexRestrictArgs(options?: CodexRestrictOptions): string[];

export function claudeRestrictArgs(): string[];

export function readOnlyRestrictArgs(
  provider: string,
  options?: { env?: Readonly<Record<string, string | undefined>>; cwd?: string },
): string[];

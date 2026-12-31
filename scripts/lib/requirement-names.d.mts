/**
 * Types for scripts/lib/requirement-names.mjs.
 */

export const ENV_NAME: RegExp;

export const BIN_NAME: RegExp;

/** The problems of a `requires` section, one sentence each; empty when the section is valid. */
export function requirementProblems(section: unknown): string[];

/** The names that are unset or empty in `env`. */
export function missingEnv(names: readonly string[], env: Readonly<Record<string, string | undefined>>): string[];

/** The names that no directory of the PATH in `env` holds as an executable file. Nothing is run. */
export function missingBin(names: readonly string[], env: Readonly<Record<string, string | undefined>>, platform: string): string[];

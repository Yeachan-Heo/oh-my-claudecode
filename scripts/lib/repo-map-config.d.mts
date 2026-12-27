/** Types of repo-map-config.mjs (the TypeScript repo_map tool and the tests import it). */

/** Bytes per token of the map budget. */
export const BYTES_PER_TOKEN: number;
/** The cache file format. */
export const CACHE_VERSION: number;
export const DEFAULT_BUDGET_TOKENS: number;
export const MAX_BUDGET_TOKENS: number;
/** The `<repo-map>` tags and the line breaks around the body. */
export const TAG_CHARS: number;

export function repoMapStartEnabled(env?: NodeJS.ProcessEnv): boolean;

/** OMC_REPO_MAP_START_TOKENS: the map budget in tokens (default 1024, at most 4096). */
export function repoMapStartTokens(env?: NodeJS.ProcessEnv): number;

/** Characters the switch adds to the SessionStart budget; zero with the switch off. */
export function repoMapStartBudgetChars(env?: NodeJS.ProcessEnv): number;

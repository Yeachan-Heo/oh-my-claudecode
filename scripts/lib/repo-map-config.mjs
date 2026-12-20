// Settings and constants of the repo map, shared by the repo_map tool (src/tools/repo-map-tools.ts), the SessionStart block
// and its background refresh (scripts/lib/repo-map-start.mjs). SessionStart reads the switch on every start, so this module
// has no imports: it stays cheap to load, and the block code loads only when the switch is on.

/** Bytes per token of the map budget. */
export const BYTES_PER_TOKEN = 4;
/** The cache file format. The tool writes it and the block reads it; bump it when the format changes. */
export const CACHE_VERSION = 1;
export const DEFAULT_BUDGET_TOKENS = 1024;
export const MAX_BUDGET_TOKENS = 4096;
/** The `<repo-map>` tags and the line breaks around the body. */
export const TAG_CHARS = 32;

function switchOn(value) {
  return ['1', 'true'].includes(String(value ?? '').trim().toLowerCase());
}

export function repoMapStartEnabled(env = process.env) {
  return switchOn(env.OMC_REPO_MAP_START);
}

// OMC_REPO_MAP_START_TOKENS: a positive integer up to the maximum; any other value is the default.
export function repoMapStartTokens(env = process.env) {
  const parsed = Number((env.OMC_REPO_MAP_START_TOKENS || '').trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_BUDGET_TOKENS;
  return Math.min(parsed, MAX_BUDGET_TOKENS);
}

// Characters that the switch adds to the SessionStart budget: the map budget and its tags. Zero with the switch off.
export function repoMapStartBudgetChars(env = process.env) {
  return repoMapStartEnabled(env) ? repoMapStartTokens(env) * BYTES_PER_TOKEN + TAG_CHARS : 0;
}

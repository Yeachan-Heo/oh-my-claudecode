/**
 * Shared helpers for provider environment variable detection.
 * Used by session-start.mjs, pre-tool-enforcer.mjs, and inlined in src/config/models.ts.
 */

/**
 * Parse a provider flag env var that accepts both "1" and "true" (case-insensitive).
 * Returns true only when the value (after trim) equals "1" or "true" (case-insensitive).
 * Empty strings, "0", "false", and null/undefined return false.
 *
 * This matches SessionStart's original behavior: CLAUDE_CODE_USE_BEDROCK=true
 * or CLAUDE_CODE_USE_BEDROCK=1 both enable Bedrock.
 */
export function isTruthyProviderFlag(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

const CLOUD_METADATA_PATHS = ['/metadata', '/meta-data', '/latest/meta-data', '/computeMetadata'];

/**
 * True for the loopback proxy that `omc --headroom` sets up: OMC_PROXY_TRANSPARENT=1 and a base URL
 * that is exactly http://127.0.0.1:<port> or http://localhost:<port>, with the port of
 * OMC_ALLOW_LOOPBACK_PROXY_PORT, no credentials and no cloud metadata path. Mirrors
 * isTransparentLoopbackProxy in src/config/models.ts and isAllowedLoopbackProxyUrl in
 * src/utils/ssrf-guard.ts: change them together.
 */
export function isTransparentLoopbackProxyUrl(baseUrl, env = process.env) {
  if (env.OMC_PROXY_TRANSPARENT !== '1') return false;
  const raw = env.OMC_ALLOW_LOOPBACK_PROXY_PORT || '';
  if (!/^\d+$/.test(raw)) return false;
  const port = Number(raw);
  if (!(port >= 1 && port <= 65535)) return false;
  let parsed;
  try {
    parsed = new URL(String(baseUrl));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') return false;
  if (parsed.port !== String(port)) return false;
  if (parsed.username || parsed.password) return false;
  const pathLower = parsed.pathname.toLowerCase();
  return !CLOUD_METADATA_PATHS.some((dangerous) => pathLower.startsWith(dangerous));
}

export const TIER_ALIASES = new Set(['sonnet', 'opus', 'haiku', 'fable']);
// Claude's own names for the non-Claude test: the tier aliases plus Claude Code's opusplan, default and best.
const CLAUDE_NAMES = new Set([...TIER_ALIASES, 'opusplan', 'default', 'best']);

// Inlined from src/config/models.ts (isProviderSpecificModelId): the hooks run before a build, so this file cannot import dist/.
// Change them together.
export function isProviderSpecificModelId(modelId) {
  if (/^((us|eu|ap|apac|global)\.anthropic\.|anthropic\.claude)/i.test(modelId)) return true;
  if (/^arn:aws(-[^:]+)?:bedrock:/i.test(modelId)) return true;
  if (modelId.toLowerCase().startsWith('vertex_ai/')) return true;
  return false;
}

// A model name is not Claude's when it is a provider-specific ID (Bedrock, Vertex) or does not contain "claude" and is not a Claude
// name (a tier alias, opusplan, default or best). The value is trimmed, a context suffix ([1m], [200k]) is dropped and the case is
// ignored; a blank value is not a name.
export function isNonClaudeModelName(value) {
  const name = String(value).trim().replace(/\[\d+[mk]\]$/i, '');
  if (!name) return false;
  if (isProviderSpecificModelId(name)) return true;
  const lower = name.toLowerCase();
  return !lower.includes('claude') && !CLAUDE_NAMES.has(lower);
}

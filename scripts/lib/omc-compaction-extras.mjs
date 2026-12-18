/**
 * Pure helpers of the facts saved before a compaction (OMC_MEMORY_FLUSH=active|shadow) and of the keep-warm of the prompt cache (OMC_CACHE_WARM=1). The hooks module
 * (hooks/jev-compaction.mjs) asks the model for the facts and writes the answer; SessionStart after the compaction reads it back
 * (scripts/lib/memory-flush-restore.mjs). No imports and no Node APIs: the hooks module imports this file, and a hooks module may
 * import only plain files of its plugin.
 */
/* global TextEncoder */

export const MEMORY_FLUSH_MAX_CHARS = 1200;
export const MEMORY_FLUSH_MAX_BYTES = 1200;
// The flush starts this many tokens before the threshold of the host: the value of the softThresholdTokens default in openclaw (MIT),
// docs/reference/session-management-compaction/housekeeping.md.
export const MEMORY_FLUSH_SOFT_TOKENS = 4000;
export const MEMORY_FLUSH_HEADER = '[OMC: facts saved before the compaction]';
const MAX_POINTS = 8;

/** The mode of OMC_MEMORY_FLUSH: `active` or `shadow` (case and surrounding spaces do not matter); any other value is off. */
export function memoryFlushModeOf(raw) {
  const mode = String(raw ?? '').trim().toLowerCase();
  return mode === 'active' || mode === 'shadow' ? mode : 'off';
}

/** The request for the facts: at most MAX_POINTS points that the files of the session do not hold. */
export function memoryFlushPrompt() {
  return `Before the conversation is compacted, list the facts of this session that the files cannot tell: decisions, constraints, paths and open questions. At most ${MAX_POINTS} points, one line each, no preamble.`;
}

/** Whether `tokens` of the context reach the threshold of the host less MEMORY_FLUSH_SOFT_TOKENS. */
export function memoryFlushDue(tokens, threshold) {
  return Number.isFinite(tokens) && Number.isFinite(threshold) && tokens >= threshold - MEMORY_FLUSH_SOFT_TOKENS;
}

/** The file name of a session: its id with every character outside A-Za-z0-9_- replaced, so the id cannot leave the directory. */
export function memoryFlushFileName(sessionId) {
  return `${String(sessionId ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}.md`;
}

/** The text kept of an answer: trimmed, and cut to MEMORY_FLUSH_MAX_CHARS characters (code points, so no pair is cut). */
export function memoryFlushText(answer) {
  return [...String(answer ?? '').trim()].slice(0, MEMORY_FLUSH_MAX_CHARS).join('');
}

/**
 * The SessionStart block for a saved text: the header and the text, cut to MEMORY_FLUSH_MAX_BYTES bytes in whole characters.
 * Null for an empty text.
 */
export function memoryFlushBlock(text) {
  const head = `${MEMORY_FLUSH_HEADER}\n`;
  const body = [...String(text ?? '').trim()];
  const bytes = (chars) => new TextEncoder().encode(head + chars.join('')).length;
  while (body.length && bytes(body) > MEMORY_FLUSH_MAX_BYTES) body.pop();
  return body.length ? head + body.join('') : null;
}

// The keep-warm of the prompt cache (OMC_CACHE_WARM=1): the idea comes from opencode (MIT), services/site/src/docs/content/br/warming.mdx.
export const CACHE_WARM_PROMPT = 'Reply OK. No tools.';
export const CACHE_WARM_TTL_S = 300;
export const CACHE_WARM_MAX = 6;
export const CACHE_WARM_WINDOW_MS = 30 * 60000;
// The bound on one keep-warm request: the length of a model answer.
export const CACHE_WARM_MS = 60000;

/** The interval between two keep-warm asks: 90 % of the TTL, in milliseconds. */
export function cacheWarmIntervalMs(ttlS) {
  return Math.round(ttlS * 900);
}

/** Whether a request wrote the five-minute cache (usage.cache_creation.ephemeral_5m_input_tokens above 0). The one-hour cache is not kept warm. */
export function cacheWriteFiveMinutes(usage) {
  return Number(usage?.cache_creation?.ephemeral_5m_input_tokens) > 0;
}

/** A keep-warm ask missed: nothing was read, or less was read than was written again (the prefix was cached anew, not read). No usage is a miss too. */
export function cacheWarmMiss(usage) {
  const read = Number(usage?.cache_read_input_tokens) || 0;
  const write = Number(usage?.cache_creation_input_tokens) || 0;
  return read <= 0 || read < write;
}

/** Whether another ask may go out in this pause: fewer than `max` asks so far, and within CACHE_WARM_WINDOW_MS of the turn that began it. */
export function cacheWarmDue({ count, turnEnd }, now, max) {
  return count < max && now - turnEnd <= CACHE_WARM_WINDOW_MS;
}

/**
 * Pure helpers of the facts saved before a compaction (OMC_MEMORY_FLUSH=active|shadow). The hooks module
 * (hooks/jev-compaction.mjs) asks the model for the facts and writes the answer; SessionStart after the compaction reads it back
 * (scripts/lib/memory-flush-restore.mjs). No imports and no Node APIs: the hooks module imports this file, and a hooks module may
 * import only plain files of its plugin.
 */
/* global TextEncoder */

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

const utf8Bytes = (text) => new TextEncoder().encode(text).length;

/**
 * The text kept of an answer: trimmed, and cut in whole characters (code points, so no pair is cut) until the header and the text fit
 * MEMORY_FLUSH_MAX_BYTES bytes, the bound the SessionStart block has. Every kept character then goes back, whatever its byte length.
 */
export function memoryFlushText(answer) {
  const head = `${MEMORY_FLUSH_HEADER}\n`;
  const body = [...String(answer ?? '').trim()].slice(0, MEMORY_FLUSH_MAX_BYTES);
  while (body.length && utf8Bytes(head + body.join('')) > MEMORY_FLUSH_MAX_BYTES) body.pop();
  return body.join('');
}

/** The SessionStart block for a saved text: the header and the text (cut as memoryFlushText cuts it). Null for an empty text. */
export function memoryFlushBlock(text) {
  const body = memoryFlushText(text);
  return body ? `${MEMORY_FLUSH_HEADER}\n${body}` : null;
}

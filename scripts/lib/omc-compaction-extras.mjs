/**
 * Pure helpers of the facts saved before a compaction (OMC_MEMORY_FLUSH=active|shadow) and of the memory section of the system prompt
 * (OMC_COMPACT_MEMORY_PROMPT=probe|1). The hooks module (hooks/jev-compaction.mjs) asks the model for the facts and writes the answer;
 * SessionStart after the compaction reads it back (scripts/lib/memory-flush-restore.mjs). No imports and no Node APIs: the hooks module
 * imports this file, and a hooks module may import only plain files of its plugin. The memory section follows the idea of qwen-code's
 * compact inline memory prompt (Apache-2.0, docs/design/auto-memory/compact-inline-memory-prompt.md); no text is copied from it.
 */
/* global TextEncoder, crypto */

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

/** The mode of OMC_COMPACT_MEMORY_PROMPT: `probe` writes the rows of the prompt sections, `1` applies a pinned section; any other value is off. */
export function promptSectionModeOf(raw) {
  const mode = String(raw ?? '').trim().toLowerCase();
  return mode === 'probe' ? 'probe' : mode === '1' ? 'on' : 'off';
}

// The pinned memory sections: { name, sha256, markers, text }. `name` is the id of the section in the host, `sha256` the SHA-256 of the host
// text the entry was written for, `markers` the clauses the short `text` must keep. Until an entry exists, OMC_COMPACT_MEMORY_PROMPT=1 changes nothing.
export const PROMPT_SECTION_PINS = [];

/** SHA-256 of a text as lowercase hex (Web Crypto, as the hooks module uses it for the module revision). */
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** The UTF-8 length of a text in bytes. */
export function utf8Length(text) {
  return new TextEncoder().encode(text).length;
}

/**
 * The short text of a pinned section: the entry with this name and this SHA-256 of the host text, when its text keeps every marker.
 * Null otherwise, and the host text stays.
 */
export function compactMemorySection(name, sha256, pins) {
  const pin = pins.find((p) => p.name === name && p.sha256 === sha256);
  if (!pin || !pin.markers.every((marker) => pin.text.includes(marker))) return null;
  return pin.text;
}

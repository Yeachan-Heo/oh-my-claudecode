/**
 * Pure helpers of the facts saved before a compaction (OMC_MEMORY_FLUSH=active|shadow). The hooks module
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

/** The body of an engine request as an object, or null when the text is not JSON or has no messages array. */
export function requestBodyOf(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  return body && typeof body === 'object' && Array.isArray(body.messages) ? body : null;
}

const contentOf = (message) => (Array.isArray(message?.content) ? message.content : []);

// The text of a tool result: a string as it is, the text parts of an array joined with a newline; null for any other content (images among them).
function textOfResult(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  return content.every((part) => part?.type === 'text' && typeof part.text === 'string') ? content.map((part) => part.text).join('\n') : null;
}

/**
 * The tool results of a request body that can be cut: each with its tool use id, the name of its tool (from the tool_use blocks of
 * the same body; '' when the body does not name it), its text and its block. A result without text (images among them) is left out.
 */
export function toolResultsOf(body) {
  const names = new Map();
  for (const message of body.messages) {
    for (const block of contentOf(message)) {
      if (block?.type === 'tool_use' && typeof block.id === 'string') names.set(block.id, typeof block.name === 'string' ? block.name : '');
    }
  }
  const results = [];
  for (const message of body.messages) {
    for (const block of contentOf(message)) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string' || block.tool_use_id === '') continue;
      const text = textOfResult(block.content);
      if (text === null) continue;
      results.push({ id: block.tool_use_id, name: names.get(block.tool_use_id) ?? '', text, block });
    }
  }
  return results;
}

const safeNamePart = (value) => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);

/** The file of the original of a request's tool result, under the compression directory: the session, then the tool use id; characters outside A-Za-z0-9_- are replaced. */
export function requestCompressFile(sessionId, toolUseId) {
  return `${safeNamePart(sessionId)}/${safeNamePart(toolUseId)}.txt`;
}

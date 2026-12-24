/**
 * Pure helpers of the facts saved before a compaction (OMC_MEMORY_FLUSH=active|shadow), of the keep-warm of the prompt cache
 * (OMC_CACHE_WARM=1) and of the memory section of the system prompt (OMC_COMPACT_MEMORY_PROMPT=probe|1). The hooks module
 * (hooks/jev-compaction.mjs) asks the model for the facts and writes the answer; SessionStart after the compaction reads it back
 * (scripts/lib/memory-flush-restore.mjs). No imports and no Node APIs: the hooks module imports this file, and a hooks module may
 * import only plain files of its plugin. The memory section follows the idea of qwen-code's compact inline memory prompt
 * (Apache-2.0, docs/design/auto-memory/compact-inline-memory-prompt.md); no text is copied from it.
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

// Labels of the tool steps (OMC_STEP_LABELS=1): the first request of a step after the tool calls of the step before names those calls in one
// line, which the host draws as a row of the transcript. The model never sees the row. Pure helpers; the hooks module asks and draws.
export const STEP_LABEL_MAX_CHARS = 40;
export const STEP_LABEL_FIELD_CHARS = 300;
export const STEP_LABEL_MIN_GAP_MS = 3000;
export const STEP_LABEL_MAX_WAITING = 5;
export const STEP_LABEL_MAX_PER_SESSION = 200;
export const STEP_LABEL_MODEL = 'haiku';
export const STEP_LABEL_ROW_PREFIX = 'omc-step-';

// One line of at most STEP_LABEL_FIELD_CHARS characters (code points, so no pair is cut).
const fieldOf = (value) => [...String(value ?? '').replace(/\s+/g, ' ').trim()].slice(0, STEP_LABEL_FIELD_CHARS).join('');

/**
 * The calls of the step before, last in the transcript: the rows of the last response with tool calls (groupOf: the group of each row, as groupsOf in the hooks module gives it), and their results. Each call is
 * its name, its input fields and the start of its result, each cut to STEP_LABEL_FIELD_CHARS. Empty when no call came before.
 */
export function stepBatchOf(messages, groupOf) {
  let last = -1;
  for (let i = messages.length - 1; i >= 0 && last < 0; i--) if (messages[i].role === 'assistant' && (messages[i].toolUses || []).length) last = i;
  if (last < 0) return [];
  // Every row of the last response (its group) contributes its calls, in transcript order; results between its rows count too.
  const uses = [];
  const results = new Map();
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && groupOf[i] === groupOf[last]) uses.push(...(m.toolUses || []));
    if (m.role !== 'assistant') for (const r of m.toolResults || []) results.set(r.tool_use_id, r);
  });
  return uses.map((u) => {
    const input = u.input && typeof u.input === 'object' ? u.input : {};
    const fields = Object.entries(input).map(([key, value]) => `${key}: ${fieldOf(typeof value === 'string' ? value : JSON.stringify(value))}`).join('; ');
    return { tool: String(u.tool ?? ''), fields, result: fieldOf(results.get(u.tool_use_id)?.text) };
  });
}

/** The request for the label: one line of at most STEP_LABEL_MAX_CHARS characters, then one line per call of the batch. */
export function stepLabelPrompt(batch) {
  const lines = batch.map((call) => `- ${call.tool}(${call.fields}) -> ${call.result}`);
  return `Name these tool calls in one line of at most ${STEP_LABEL_MAX_CHARS} characters, in the style of a commit subject, saying what they found or did. No preamble, no quotes.\n${lines.join('\n')}`;
}

/** The answer kept as a label: one non-empty line of at most STEP_LABEL_MAX_CHARS characters; anything else is undefined. */
export function stepLabelOf(answer) {
  const text = String(answer ?? '').trim();
  if (!text || /[\r\n]/.test(text) || [...text].length > STEP_LABEL_MAX_CHARS) return undefined;
  return text;
}

// The keep-warm of the prompt cache (OMC_CACHE_WARM=1): the idea comes from opencode (MIT), services/site/src/docs/content/br/warming.mdx.
export const CACHE_WARM_PROMPT = 'Reply OK. No tools.';
export const CACHE_WARM_TTL_S = 300;
export const CACHE_WARM_MAX = 1;
// The clock of the keep-warm looks at the pause this often; cacheWarmAskDue decides whether an ask goes out.
export const CACHE_WARM_TICK_MS = 10000;
export const CACHE_WARM_WINDOW_MS = 30 * 60000;
// The bound on one keep-warm request: the length of a model answer.
export const CACHE_WARM_MS = 60000;

/** The gap of a keep-warm ask: 90 % of the TTL, in milliseconds. */
export function cacheWarmIntervalMs(ttlS) {
  return Math.round(ttlS * 900);
}

/**
 * Whether the last request of the main loop arms the keep-warm. When usage splits the cache by lifetime (cache_creation holds the five-minute
 * or the one-hour count), only a five-minute write does: the one-hour cache is not kept warm. Without the split (the TurnUsage the host gives),
 * any write or read of the cache does, since its lifetime is not known.
 */
export function cacheWarmArms(usage) {
  const split = usage?.cache_creation;
  if (split?.ephemeral_5m_input_tokens !== undefined || split?.ephemeral_1h_input_tokens !== undefined) return Number(split.ephemeral_5m_input_tokens) > 0;
  return (Number(usage?.cache_creation_input_tokens) || 0) > 0 || (Number(usage?.cache_read_input_tokens) || 0) > 0;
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

/** Whether a keep-warm ask is due: the gap of cacheWarmIntervalMs after the later of the start of the last request of the main loop and the last ask. */
export function cacheWarmAskDue({ mainStart, lastAsk }, now, ttlS) {
  const from = Math.max(mainStart ?? -Infinity, lastAsk ?? -Infinity);
  return Number.isFinite(from) && now - from >= cacheWarmIntervalMs(ttlS);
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
 * the same body; '' when the body does not name it), the command of its call (the command text of its input, or null), its text and its block. A result without text (images among them) is left out.
 */
export function toolResultsOf(body) {
  const uses = new Map();
  for (const message of body.messages) {
    for (const block of contentOf(message)) {
      if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue;
      // The command of a call is the command text of its input, as PostToolUse reads it (bashCommand in scripts/post-tool-verifier.mjs).
      const command = typeof block.input?.command === 'string' ? block.input.command : null;
      uses.set(block.id, { name: typeof block.name === 'string' ? block.name : '', command });
    }
  }
  const results = [];
  for (const message of body.messages) {
    for (const block of contentOf(message)) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string' || block.tool_use_id === '') continue;
      const text = textOfResult(block.content);
      if (text === null) continue;
      const use = uses.get(block.tool_use_id);
      results.push({ id: block.tool_use_id, name: use?.name ?? '', command: use?.command ?? null, text, block });
    }
  }
  return results;
}

const safeNamePart = (value) => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);

/** The file of the original of a request's tool result, under the compression directory: the session, then the tool use id; characters outside A-Za-z0-9_- are replaced. */
export function requestCompressFile(sessionId, toolUseId) {
  return `${safeNamePart(sessionId)}/${safeNamePart(toolUseId)}.txt`;
}

/** The tools whose results the request path cuts: Bash, and the names of OMC_COMPRESS_TOOLS (a comma list), the set PostToolUse cuts too. */
export function requestCompressToolsOf(raw) {
  return new Set(['Bash', ...String(raw ?? '').split(',').map((name) => name.trim()).filter(Boolean)]);
}

/** The mode of OMC_COMPACT_MEMORY_PROMPT: `probe` writes the rows of the prompt sections, `1` applies a pinned section; any other value is off. */
export function promptSectionModeOf(raw) {
  const mode = String(raw ?? '').trim().toLowerCase();
  return mode === 'probe' ? 'probe' : mode === '1' ? 'on' : 'off';
}

// The pinned memory sections: { name, sha256, markers, text }. `name` is the id of the section in the host, `sha256` the SHA-256 of the host
// text the entry was written for, `markers` the clauses the short `text` must keep. Until an entry exists, OMC_COMPACT_MEMORY_PROMPT=1 changes nothing.
export const PROMPT_SECTION_PINS = [];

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

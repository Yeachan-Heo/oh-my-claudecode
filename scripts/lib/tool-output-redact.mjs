/**
 * Masking of tool results for the PostToolUse hook (on by default; OMC_REDACT_TOOL_OUTPUT=0 turns it off). The result keeps its shape: a string stays a
 * string, an array stays an array and an object keeps its keys and their types. Only the text leaves are masked, with the
 * narrow profile of maskHighConfidenceSecrets.
 *
 * A long text is masked in parts that end at line ends (the profile matches within a line, so the parts mask the same as
 * the whole). The time for one call is bounded: a part that is not scanned when the time runs out is replaced by
 * WITHHELD_MARKER, and the number of characters left out is reported.
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { maskHighConfidenceSecrets, maskPrivateKeys } from './jev-mask.mjs';
import { maskSecretLiterals } from './secret-mask.mjs';

export const REDACT_BUDGET_MS = 3000;
export const WITHHELD_MARKER = `[output withheld: masking time budget (${REDACT_BUDGET_MS / 1000} s) ran out before this part was scanned]`;
// Tools whose host rejects a replacement of their result (the shape probe names them). Their result is never replaced; a
// credential found in it is reported instead.
export const NO_REPLACE = new Set();

/**
 * The value a memory tool stores: masked with the tool-output profile, under the same switch (OMC_REDACT_TOOL_OUTPUT=0 turns it off).
 * A masking that fails throws, so nothing is stored unmasked.
 */
export function maskForStorage(value, budgetMs = REDACT_BUDGET_MS) {
  if (process.env.OMC_REDACT_TOOL_OUTPUT === '0') return value;
  const masked = redactToolResponse('memory-store', value, { budgetMs });
  if (masked.unscanned > 0) {
    throw new Error(`the text was not fully scanned (${masked.unscanned} characters withheld), so nothing is stored`);
  }
  return masked.value;
}

// The warning every masked result carries: a masked line written back would overwrite the real value, so such a write is refused.
export const MASKED_WRITE_WARNING = 'Do not write masked text back into a file: a Write, Edit or MultiEdit whose new text repeats a masked line is refused, because it would overwrite the real value. Change only the other lines, with Edit.';

// The new text of a Write, Edit or MultiEdit call.
function newTextsOf(toolName, toolInput) {
  if (toolName === 'Write') return [toolInput.content];
  if (toolName === 'Edit') return [toolInput.new_string];
  return (Array.isArray(toolInput.edits) ? toolInput.edits : []).map((edit) => edit?.new_string);
}

const withoutCr = (line) => line.replace(/\r$/, '');
// A line as it is compared: without the indent, the line end and a trailing comma or semicolon.
const comparable = (line) => withoutCr(line).trim().replace(/[,;]$/, '').trimEnd();

/**
 * Refuses a Write, Edit or MultiEdit whose new text holds a line of the file in masked form (`DB_PASSWORD=***`) that the file does not
 * hold as it is: the write would put the masked text in place of the real value. Returns the refusal, or null when the write may go on.
 * A file that does not exist yet has no line to compare. A masked assignment (`NAME=***`) of a name that the file holds with a real value
 * is refused too, unless the file already holds that masked assignment itself.
 */
export function maskedLineWriteRefusal(toolName, toolInput) {
  if (process.env.OMC_REDACT_TOOL_OUTPUT === '0') return null;
  if (!['Write', 'Edit', 'MultiEdit'].includes(toolName) || typeof toolInput?.file_path !== 'string') return null;
  const texts = newTextsOf(toolName, toolInput).filter((text) => typeof text === 'string');
  if (texts.length === 0) return null;
  let file;
  try {
    file = readFileSync(toolInput.file_path, 'utf8');
  } catch {
    return null;
  }
  const lines = file.split('\n').map(withoutCr);
  const masked = maskHighConfidenceSecrets(file).split('\n').map(withoutCr);
  const raw = new Set(lines.map(comparable));
  const forms = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const form = comparable(masked[i]);
    if (masked[i] !== lines[i] && form && !raw.has(form)) forms.add(form);
  }
  // The names the file holds with a real value (on a line that masking changes), and the names it already holds in masked form.
  const realNames = new Set();
  const maskedInFile = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    if (masked[i] === lines[i]) for (const name of namesMaskedIn(lines[i])) maskedInFile.add(name);
    else for (const name of namesMaskedIn(masked[i])) realNames.add(name);
  }
  if (forms.size === 0 && realNames.size === 0) return null;
  for (const text of texts) {
    for (const written of text.split('\n')) {
      const line = withoutCr(written);
      const compared = comparable(line);
      for (const name of namesMaskedIn(line)) {
        if (realNames.has(name) && !maskedInFile.has(name)) {
          return `[REDACT] Refused: the new text writes ${name}=*** in masked form, and ${toolInput.file_path.slice(0, 300)} holds the real value of ${name}. Writing it would overwrite that value. Write the real value from its source, or change only the other lines, with Edit.`;
        }
      }
      if (compared && maskedFormOf(compared, forms)) {
        return `[REDACT] Refused: the new text repeats the line "${line.slice(0, 200)}" of ${toolInput.file_path.slice(0, 300)} in masked form, and the file holds the real value on that line. Writing it would overwrite the value. Keep that line as it is: change only the other lines, with Edit (an old_string without the masked line), or write back the real value from its source.`;
      }
    }
  }
  return null;
}

// The names of the masked assignments (`NAME=***`, `NAME="***"`) in a text. A name is read after a line start, a space or a `;`, as the
// masking reads it, so a quoted assignment such as `-e "API_KEY=x"` is not a name here.
const MASKED_ASSIGNMENT = /(?<![^\s;])([A-Za-z0-9_]+)=(["']?)\*\*\*\2/g;
function namesMaskedIn(text) {
  return [...text.matchAll(MASKED_ASSIGNMENT)].map((match) => match[1]);
}

// A line that is a masked form of a file line, or starts with one and then a space, a `;` or a `,` (`DB_PASSWORD=*** # db`).
function maskedFormOf(line, forms) {
  for (const form of forms) {
    if (line === form || (line.startsWith(form) && /^[\s;,]/.test(line.slice(form.length)))) return true;
  }
  return false;
}

const SEGMENT_CHARS = 64 * 1024;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The end of the part that starts at `start`: after the first line end at or beyond SEGMENT_CHARS, or the end of the text. A line
// longer than that is one part.
function segmentEnd(text, start) {
  const target = start + SEGMENT_CHARS;
  if (target >= text.length) return text.length;
  const newline = text.indexOf('\n', target - 1);
  return newline === -1 ? text.length : newline + 1;
}

// Masks one text leaf. The private key blocks and the stored secret literals are masked on the whole text first, so a block or a
// literal is never cut between parts. The credential patterns apply when ctx.patterns is set (the C1-04 switch).
function maskText(text, ctx) {
  ctx.chars += text.length;
  const body = maskSecretLiterals(ctx.patterns ? maskPrivateKeys(text) : text, ctx.literals);
  let out = '';
  for (let start = 0; start < body.length;) {
    if (Date.now() >= ctx.deadline) {
      ctx.unscanned += body.length - start;
      return out + WITHHELD_MARKER;
    }
    const end = segmentEnd(body, start);
    const part = body.slice(start, end);
    out += ctx.patterns ? maskHighConfidenceSecrets(part) : part;
    start = end;
  }
  return out;
}

// Walks the value. `skip` is set below an image's data or an object flagged isImage: those strings are returned as they are.
function redactValue(value, skip, ctx) {
  if (typeof value === 'string') {
    if (skip) return value;
    const masked = maskText(value, ctx);
    if (masked !== value) ctx.changed = true;
    return masked;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, skip, ctx));
  if (isObject(value)) {
    const skipAll = skip || value.isImage === true;
    const image = value.type === 'image';
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = redactValue(value[key], skipAll || (image && key === 'data'), ctx);
    }
    return out;
  }
  return value;
}

/**
 * The value that replaces a tool result: for an MCP tool (`mcp__` name) whose result is an object with a `content` array, that array;
 * otherwise the result itself.
 */
export function maskedValueOf(toolName, toolResponse) {
  const isMcpContent = typeof toolName === 'string' && toolName.startsWith('mcp__') && isObject(toolResponse) && Array.isArray(toolResponse.content);
  return isMcpContent ? toolResponse.content : toolResponse;
}

/**
 * Masks a tool result. Returns `{ changed, value, unscanned, chars }`: `value` has the shape of the result (for an MCP tool
 * whose result is an object with a `content` array, the masked `content` array), `changed` says whether any text differs,
 * `unscanned` counts the characters withheld because the time ran out, and `chars` counts the characters of the text leaves.
 */
export function redactToolResponse(toolName, toolResponse, { budgetMs = REDACT_BUDGET_MS, literals = [], patterns = true } = {}) {
  const ctx = { deadline: Date.now() + budgetMs, changed: false, unscanned: 0, chars: 0, literals, patterns };
  const value = redactValue(maskedValueOf(toolName, toolResponse), false, ctx);
  return { changed: ctx.changed, value, unscanned: ctx.unscanned, chars: ctx.chars };
}

// The keys whose text can be a short identifier of the result shape: a block type, a Grep mode, an Agent status.
const SHAPE_KEYS = new Set(['type', 'mode', 'status']);
const SHAPE_IDENTIFIER = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * The replacement of a result whose masking failed: every text value is the notice, so no text of the result is returned. The keys
 * stay, and so does an empty text and a `type`, `mode` or `status` that is one short identifier. Any other text is the notice, also
 * under those keys and inside an array. A result that cannot be read at all is the notice itself.
 */
export function withheldToolResponse(toolName, toolResponse, notice) {
  const hide = (value, key) => {
    if (typeof value === 'string') {
      if (value === '') return value;
      return SHAPE_KEYS.has(key) && SHAPE_IDENTIFIER.test(value) ? value : notice;
    }
    // An array does not pass its key on, so a text in an array is the notice.
    if (Array.isArray(value)) return value.map((item) => hide(item, undefined));
    if (isObject(value)) return Object.fromEntries(Object.keys(value).map((name) => [name, hide(value[name], name)]));
    return value;
  };
  try {
    return hide(maskedValueOf(toolName, toolResponse), undefined);
  } catch {
    return notice;
  }
}

/**
 * Appends rows to the JSON lines file of the redaction log, creating its directory. A row says a tool result was not
 * replaced or not scanned; the text of the result is never written.
 */
export function appendRedactRows(file, rows) {
  if (rows.length === 0) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, rows.map((row) => `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`).join(''));
}

/**
 * Masking of tool results for the PostToolUse hook. The stored secret literals are always masked; the credential patterns only with
 * OMC_REDACT_TOOL_OUTPUT=1 (off by default). The result keeps its shape: a string stays a string, an array stays an array and an object
 * keeps its keys and their types. Only the text leaves are masked, with the stored secret literals found on the same text and, with the
 * switch on, the narrow profile of maskHighConfidenceSecrets.
 *
 * A long text is masked in parts that end at line ends (the profile matches within a line, so the parts mask the same as
 * the whole). The time for one call is bounded: a part that is not scanned when the time runs out is replaced by
 * WITHHELD_MARKER, and the number of characters left out is reported.
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { maskHighConfidenceSecrets, maskPrivateKeys } from './jev-mask.mjs';
import { maskStoredSecretsWith } from './secret-literals.mjs';
import { SECRET_MASK, maskSecretLiterals, secretLiteralParts } from './secret-mask.mjs';

export const REDACT_BUDGET_MS = 3000;
export const WITHHELD_MARKER = `[output withheld: masking time budget (${REDACT_BUDGET_MS / 1000} s) ran out before this part was scanned]`;
// Tools whose host rejects a replacement of their result (the shape probe names them). Their result is never replaced; a
// credential found in it is reported instead.
export const NO_REPLACE = new Set();

/**
 * The value a memory tool stores: with OMC_REDACT_TOOL_OUTPUT=1 masked with the tool-output profile, otherwise returned as it is.
 * A masking that fails throws, so nothing is stored unmasked.
 */
export function maskForStorage(value, budgetMs = REDACT_BUDGET_MS) {
  if (process.env.OMC_REDACT_TOOL_OUTPUT !== '1') return value;
  const masked = redactToolResponse('memory-store', value, { budgetMs });
  if (masked.unscanned > 0) {
    throw new Error(`the text was not fully scanned (${masked.unscanned} characters withheld), so nothing is stored`);
  }
  return masked.value;
}

// The warning every masked result carries: a masked line written back would overwrite the real value, so such a write is refused.
export const MASKED_WRITE_WARNING = 'Do not write masked text back into a file: a Write, Edit or MultiEdit that repeats a masked line, or writes a masked assignment (NAME=*** or NAME=[REDACTED]) in place of a real value, is refused, because it would overwrite the real value. Change only the other lines, with Edit.';
// The tools the write check looks at. A caller reads the stored secret literals only for these.
export const MASKED_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

// The texts a Write, Edit or MultiEdit writes, each with the text it replaces. A Write replaces the whole file (`replaced` is null).
function writesOf(toolName, toolInput) {
  if (toolName === 'Write') return typeof toolInput.content === 'string' ? [{ written: toolInput.content, replaced: null }] : [];
  const edits = toolName === 'Edit' ? [toolInput] : Array.isArray(toolInput.edits) ? toolInput.edits : [];
  return edits
    .filter((edit) => typeof edit?.new_string === 'string')
    .map((edit) => ({ written: edit.new_string, replaced: typeof edit.old_string === 'string' ? edit.old_string : '' }));
}

const withoutCr = (line) => line.replace(/\r$/, '');
// A line as it is compared: without the indent, the line end and a trailing comma or semicolon.
const comparable = (line) => withoutCr(line).trim().replace(/[,;]$/, '').trimEnd();

// An Edit that replaces a part of a line writes the whole line it ends up in: `API_KEY=realvalue1` with `realvalue1` replaced by `***` is
// `API_KEY=***`. The old and the new text are both widened to the lines of the file they touch, so they are compared as lines. A text
// that the file does not hold (or an empty one) is compared as it is.
function lineRegionsOf(file, writes) {
  return writes.map(({ written, replaced }) => {
    if (replaced === null || replaced === '') return { written, replaced };
    const at = file.indexOf(replaced);
    if (at === -1) return { written, replaced };
    const lineStart = at === 0 ? 0 : file.lastIndexOf('\n', at - 1) + 1;
    const end = at + replaced.length;
    const lineEnd = file.indexOf('\n', end);
    const before = file.slice(lineStart, at);
    const after = file.slice(end, lineEnd === -1 ? file.length : lineEnd);
    return { written: before + written + after, replaced: before + replaced + after };
  });
}

/**
 * Refuses a Write, Edit or MultiEdit that would put masked text in place of a real value. `secrets` is the result of loadSecretLiterals:
 * the stored secret literals and the notice of an unreadable store. The file is masked the way the hooks show it: a stored value as
 * `[REDACTED]`, and a credential pattern as `***` with OMC_REDACT_TOOL_OUTPUT=1. Returns the refusal, or null when the write may go on. Refused are:
 * - a new line in masked form (`DB_PASSWORD=***`, `API_KEY=[REDACTED]`) that the file does not hold as it is;
 * - with an unreadable store, a new line with `[REDACTED]` that the file does not hold as it is, as the stored values are unknown;
 * - a masked assignment (`NAME=***`) of a name the file holds with a real value, when the new text holds fewer real assignments of
 *   that name than the text it replaces (a Write replaces the whole file).
 * A file that does not exist yet has no line to compare.
 * Without the switch only the stored values are masked, so a credential pattern (`***`) is not looked at: a write of `API_KEY=***` over a
 * real pattern value passes. With neither a stored value nor an unreadable store, the check returns null without reading the file.
 */
export function maskedLineWriteRefusal(toolName, toolInput, secrets = { literals: [], notice: '' }) {
  if (!MASKED_WRITE_TOOLS.has(toolName) || typeof toolInput?.file_path !== 'string') return null;
  const patterns = process.env.OMC_REDACT_TOOL_OUTPUT === '1';
  const { literals, notice } = secrets;
  if (!patterns && literals.length === 0 && !notice) return null;
  const writes = writesOf(toolName, toolInput);
  if (writes.length === 0) return null;
  let file;
  try {
    file = readFileSync(toolInput.file_path, 'utf8');
  } catch {
    return null;
  }
  const regions = lineRegionsOf(file, writes);
  const lines = file.split('\n').map(withoutCr);
  const maskedText = maskedOf(file, literals, patterns);
  const masked = maskedText.split('\n').map(withoutCr);
  const raw = new Set(lines.map(comparable));
  const forms = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    // Masking that drops lines (a private key block) leaves the lines after it without a counterpart: they are not compared.
    if (masked[i] === undefined) continue;
    const form = comparable(masked[i]);
    if (masked[i] !== lines[i] && form && !raw.has(form)) forms.add(form);
  }
  // What a line that starts with a masked form must hold of its own to be refused: a credential pattern with the switch on, a stored value without it.
  const maskOwn = patterns ? (line) => maskHighConfidenceSecrets(line) : (line) => maskSecretLiterals(line, literals);
  const lengths = new Set([...forms].map((form) => form.length));
  const path = toolInput.file_path.slice(0, 300);
  const realFile = realCountsOf(file, maskedText);
  for (const { written } of regions) {
    for (const line of written.split('\n').map(withoutCr)) {
      const compared = comparable(line);
      if (!compared) continue;
      if (maskedFormOf(compared, forms, lengths, maskOwn)) {
        return `[REDACT] Refused: the new text repeats the line "${line.slice(0, 200)}" of ${path} in masked form, and the file holds the real value on that line. Writing it would overwrite the value. Keep that line as it is: change only the other lines, with Edit (an old_string without the masked line), or write back the real value from its source.`;
      }
      if (notice && line.includes(SECRET_MASK) && !raw.has(compared)) {
        return `[REDACT] Refused: the secret store could not be read, so the stored values of ${path} are unknown, and the new text holds the line "${line.slice(0, 200)}" with [REDACTED] that the file does not hold as it is. Write the real value from its source, or change only the other lines, with Edit.`;
      }
    }
  }
  for (const { written, replaced } of regions) {
    const writtenNames = maskedCounts(written);
    if (writtenNames.size === 0) continue;
    const realWritten = realCountsOf(written, maskedOf(written, literals, patterns));
    const realReplaced = replaced === null ? realFile : realCountsOf(replaced, maskedOf(replaced, literals, patterns));
    for (const name of writtenNames.keys()) {
      if ((realWritten.get(name) ?? 0) < (realReplaced.get(name) ?? 0)) {
        return `[REDACT] Refused: the new text writes ${name}=${maskedTokenOf(written, name)} in masked form, and ${path} holds the real value of ${name} that the new text does not keep. Writing it would overwrite that value. Write the real value from its source, or change only the other lines, with Edit.`;
      }
    }
  }
  return null;
}

// The masked assignments (`NAME=***`, `NAME="***"`, and the same with `[REDACTED]`) in a text. A name is read after a line start, a space or
// a `;`, as the masking reads it, so a quoted assignment such as `-e "API_KEY=x"` is not a name here.
const MASKED_ASSIGNMENT = /(?<![^\s;])([A-Za-z0-9_]+)=(["']?)(?:\*\*\*|\[REDACTED\])\2/g;

// How many times each name is written as a masked assignment in a text.
function maskedCounts(text) {
  const counts = new Map();
  for (const match of text.matchAll(MASKED_ASSIGNMENT)) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
  return counts;
}

// The masked form of a text as the hooks show it: a stored secret value as `[REDACTED]`, and with the switch on (`patterns`) a credential
// pattern as `***`.
function maskedOf(text, literals, patterns) {
  return patterns ? maskStoredSecretsWith(text, literals, maskHighConfidenceSecrets) : maskSecretLiterals(text, literals);
}

// The real assignments of each name in a text: the masked assignments that masking adds to the ones the text holds as they are. A name
// without a real assignment is absent. The file is masked once, as a whole: masking line by line is too slow for a large file, and a
// private key block does not shift the lines compared.
function realCountsOf(text, maskedText) {
  const counts = maskedCounts(maskedText);
  for (const [name, count] of maskedCounts(text)) counts.set(name, (counts.get(name) ?? 0) - count);
  for (const [name, count] of [...counts]) if (count <= 0) counts.delete(name);
  return counts;
}

// The token (`***` or `[REDACTED]`) of the first masked assignment of a name in a text.
function maskedTokenOf(text, name) {
  return new RegExp(`(?<![^\\s;])${name}=(["']?)(\\*\\*\\*|\\[REDACTED\\])\\1`).exec(text)?.[2] ?? '***';
}

// A line that is a masked form of a file line, or starts with one and then a space, a `;` or a `,` (`DB_PASSWORD=*** # db`). A line that
// masking changes, because it holds a real value of its own (such as `API_KEY=*** DB_PASSWORD=<value>`), is not masked text.
// `lengths` are the lengths of the forms: a prefix is looked up by length, so the check stays linear in the number of forms. `maskOwn`
// masks a line with the masking of the switch, so a line that holds a value of its own is left out.
function maskedFormOf(line, forms, lengths, maskOwn) {
  if (forms.has(line)) return true;
  for (const length of lengths) {
    if (length < line.length && /[\s;,]/.test(line[length]) && forms.has(line.slice(0, length)) && maskOwn(line) === line) return true;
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

// Masks one text leaf. The private key blocks are masked on the whole text first, so a block is never cut between parts; the
// stored secret literals and the credential patterns are found on the same text and their union is masked per part, so a
// stored literal that holds a separator is not broken by a credential replacement in front of it (PASS in PASSWORD=...).
// The credential patterns apply when ctx.patterns is set (OMC_REDACT_TOOL_OUTPUT=1).
function maskText(text, ctx) {
  ctx.chars += text.length;
  if (text.length === 0) return text;
  if (Date.now() >= ctx.deadline) {
    ctx.unscanned += text.length;
    return WITHHELD_MARKER;
  }
  if (!ctx.patterns) {
    const body = maskSecretLiterals(text, ctx.literals, { deadline: ctx.deadline });
    if (body === null) {
      ctx.unscanned += text.length;
      return WITHHELD_MARKER;
    }
    let out = '';
    for (let start = 0; start < body.length;) {
      if (Date.now() >= ctx.deadline) {
        ctx.unscanned += body.length - start;
        return out + WITHHELD_MARKER;
      }
      const end = segmentEnd(body, start);
      out += body.slice(start, end);
      start = end;
    }
    return out;
  }
  const body = maskPrivateKeys(text);
  if (Date.now() >= ctx.deadline) {
    ctx.unscanned += text.length;
    return WITHHELD_MARKER;
  }
  const literalParts = ctx.literals.length > 0 ? secretLiteralParts(body, ctx.literals, { deadline: ctx.deadline }) : [];
  if (literalParts === null) {
    ctx.unscanned += text.length;
    return WITHHELD_MARKER;
  }
  let literalAt = 0;
  let out = '';
  for (let start = 0; start < body.length;) {
    if (Date.now() >= ctx.deadline) {
      ctx.unscanned += body.length - start;
      return out + WITHHELD_MARKER;
    }
    const end = segmentEnd(body, start);
    const part = body.slice(start, end);
    if (literalParts.length === 0) {
      out += maskHighConfidenceSecrets(part);
    } else {
      while (literalAt < literalParts.length && literalParts[literalAt][1] <= start) literalAt++;
      const localParts = [];
      for (let j = literalAt; j < literalParts.length && literalParts[j][0] < end; j++) {
        const [from, to, replacement] = literalParts[j];
        if (to <= start || from >= end) continue;
        const localFrom = Math.max(from, start) - start;
        const localTo = Math.min(to, end) - start;
        if (localFrom < localTo) localParts.push([localFrom, localTo, replacement]);
      }
      out += localParts.length > 0 ? maskHighConfidenceSecrets(part, { extraParts: localParts }) : maskHighConfidenceSecrets(part);
    }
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

// Masking of stored secret values in tool output (OMC_ENABLE_TOOLS=secrets): the value and its base64, base64url, hex and
// URL-encoded and JSON-escaped forms are replaced with [REDACTED]. The literals are the input of the PostToolUse redaction (tool-output-redact.mjs).
// A value shorter than four characters is not masked: it would match ordinary text.

import { Buffer } from 'node:buffer';

export const SECRET_MASK = '[REDACTED]';
const MIN_LENGTH = 4;

/**
 * The strings to mask for the given entries (store entries with their values): each value and its encodings, longest first, so
 * a longer literal is replaced before a shorter one inside it.
 */
export function secretMaskLiterals(entries) {
  const forms = new Set();
  for (const entry of entries) {
    const value = entry.value;
    if (typeof value !== 'string' || value.length < MIN_LENGTH) continue;
    const bytes = Buffer.from(value, 'utf8');
    // The JSON-escaped form: a tool response is JSON text, where a quote or a backslash in the value is written escaped.
    for (const form of [value, bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('hex'), encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]) {
      if (form.length >= MIN_LENGTH) forms.add(form);
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * Replaces every literal in the text with SECRET_MASK in one pass. At each position the longest literal that matches is taken, whatever
 * the order of the list, and a mask inserted by this call is never scanned again: a short literal such as "CTED" cannot cut into it.
 */
export function maskSecretLiterals(text, literals) {
  const sorted = sortedLiterals(literals);
  if (sorted.length === 0) return text;
  return text.replace(literalPattern(sorted), SECRET_MASK);
}

/**
 * The first line of the text, cut at the first line break that no literal spans. A value with a line break in it is masked whole
 * (maskSecretLiterals), so the cut never leaves its first part in the line for the mask to miss.
 */
export function firstLineOutsideLiterals(text, literals) {
  const sorted = sortedLiterals(literals);
  const spans = sorted.length === 0 ? [] : [...text.matchAll(literalPattern(sorted))].map((match) => [match.index, match.index + match[0].length]);
  for (const lineBreak of text.matchAll(/\r?\n/g)) {
    if (!spans.some(([start, end]) => lineBreak.index >= start && lineBreak.index < end)) return text.slice(0, lineBreak.index);
  }
  return text;
}

// Longest first: at each position the longest literal that matches is taken, whatever the order of the list.
function sortedLiterals(literals) {
  return literals.filter(literal => literal.length > 0).sort((a, b) => b.length - a.length);
}

function literalPattern(sorted) {
  return new RegExp(sorted.map(escapeRegExp).join('|'), 'g');
}

function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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
  const sorted = literals.filter(literal => literal.length > 0).sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return text;
  return text.replace(new RegExp(sorted.map(escapeRegExp).join('|'), 'g'), SECRET_MASK);
}

function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

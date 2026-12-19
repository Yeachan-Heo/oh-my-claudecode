// Masking of stored secret values in tool output (OMC_ENABLE_TOOLS=secrets): the value and its base64, base64url, hex and
// URL-encoded forms are replaced with [REDACTED]. The literals are the input of the PostToolUse redaction (tool-output-redact.mjs).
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
    for (const form of [value, bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('hex'), encodeURIComponent(value)]) {
      if (form.length >= MIN_LENGTH) forms.add(form);
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/** Replaces every literal in the text with SECRET_MASK. */
export function maskSecretLiterals(text, literals) {
  let out = text;
  for (const literal of literals) out = out.split(literal).join(SECRET_MASK);
  return out;
}

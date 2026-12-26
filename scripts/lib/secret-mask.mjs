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

const DEADLINE_CHECK_MASK = 1023;

function reverseCodeUnits(text) {
  const reversed = new Array(text.length);
  for (let i = 0; i < text.length; i++) reversed[i] = text[text.length - 1 - i];
  return reversed.join('');
}

// The automaton of a literal array, one cache per direction: a caller that passes the same array to every call of one pass (the
// fields of a tool result) gets it built once. A build that ran out of time is not kept.
const forwardAutomata = new WeakMap();
const reverseAutomata = new WeakMap();

// Null when the deadline passed, whether or not the automaton is cached.
function buildLiteralAutomaton(literals, { reverse = false, deadline } = {}) {
  if (deadline !== undefined && Date.now() >= deadline) return null;
  const cache = reverse ? reverseAutomata : forwardAutomata;
  const cached = cache.get(literals);
  if (cached !== undefined) return cached;
  const automaton = compileLiteralAutomaton(literals, { reverse, deadline });
  if (automaton !== null) cache.set(literals, automaton);
  return automaton;
}

// Aho-Corasick automaton of the literals: linear in the text and the total literal length, whatever the self-overlap.
// Each state keeps the longest literal that ends there (its own or that of a failure ancestor). Null when the deadline passed.
function compileLiteralAutomaton(literals, { reverse, deadline }) {
  const next = [new Map()];
  const fail = [0];
  const selfLength = [0];
  const seen = new Set();
  let checks = 0;
  for (const raw of literals) {
    if (typeof raw !== 'string' || raw.length === 0 || seen.has(raw)) continue;
    seen.add(raw);
    const literal = reverse ? reverseCodeUnits(raw) : raw;
    let node = 0;
    for (let i = 0; i < literal.length; i++) {
      if (deadline !== undefined && (++checks & DEADLINE_CHECK_MASK) === 0 && Date.now() >= deadline) return null;
      const ch = literal[i];
      let child = next[node].get(ch);
      if (child === undefined) {
        child = next.length;
        next.push(new Map());
        fail.push(0);
        selfLength.push(0);
        next[node].set(ch, child);
      }
      node = child;
    }
    if (literal.length > selfLength[node]) selfLength[node] = literal.length;
  }
  if (next.length === 1) return { next, fail, maxLength: selfLength };
  const maxLength = selfLength.slice();
  const queue = [];
  for (const child of next[0].values()) {
    fail[child] = 0;
    queue.push(child);
  }
  let nodes = 0;
  for (let head = 0; head < queue.length; head++) {
    if (deadline !== undefined && (++nodes & DEADLINE_CHECK_MASK) === 0 && Date.now() >= deadline) return null;
    const node = queue[head];
    for (const [ch, child] of next[node]) {
      let fallback = fail[node];
      let target = next[fallback].get(ch);
      while (target === undefined && fallback !== 0) {
        fallback = fail[fallback];
        target = next[fallback].get(ch);
      }
      fail[child] = target === undefined ? 0 : target;
      maxLength[child] = Math.max(selfLength[child], maxLength[fail[child]]);
      queue.push(child);
    }
  }
  return { next, fail, maxLength };
}

/**
 * Replaces every literal in the text with SECRET_MASK in one pass. At each position the longest literal that matches is taken, whatever
 * the order of the list, and a mask inserted by this call is never scanned again: a short literal such as "CTED" cannot cut into it.
 * With a deadline, null is returned when it passes.
 */
export function maskSecretLiterals(text, literals, options = {}) {
  const { deadline } = options;
  const automaton = buildLiteralAutomaton(literals, { reverse: true, deadline });
  if (automaton === null) return null;
  const source = String(text);
  const { next, fail, maxLength } = automaton;
  if (next.length === 1 || source.length === 0) return source;
  // Read the text backwards: the longest literal ending at a reversed position is the longest literal starting at its
  // original position, whatever the overlap inside the text.
  const starts = new Int32Array(source.length);
  let state = 0;
  for (let i = 0; i < source.length; i++) {
    if (deadline !== undefined && (i & DEADLINE_CHECK_MASK) === 0 && Date.now() >= deadline) return null;
    const ch = source[source.length - 1 - i];
    let child = next[state].get(ch);
    while (child === undefined && state !== 0) {
      state = fail[state];
      child = next[state].get(ch);
    }
    state = child === undefined ? 0 : child;
    const length = maxLength[state];
    if (length > 0) {
      const originalStart = source.length - 1 - i;
      if (length > starts[originalStart]) starts[originalStart] = length;
    }
  }
  let out = '';
  let cursor = 0;
  for (let i = 0; i < source.length;) {
    if (deadline !== undefined && (i & DEADLINE_CHECK_MASK) === 0 && Date.now() >= deadline) return null;
    const length = starts[i];
    if (length === 0) {
      i++;
      continue;
    }
    out += source.slice(cursor, i) + SECRET_MASK;
    i += length;
    cursor = i;
  }
  return cursor < source.length ? out + source.slice(cursor) : out;
}

/**
 * The spans of every stored secret literal in the text, overlapping matches coalesced: at each position the longest literal that
 * starts there is taken (a shorter one at the same position lies inside it). Each part is [from, to, SECRET_MASK].
 * With a deadline, null is returned when it passes.
 */
export function secretLiteralParts(text, literals, options = {}) {
  const { deadline } = options;
  const automaton = buildLiteralAutomaton(literals, { deadline });
  if (automaton === null) return null;
  const source = String(text);
  const { next, fail, maxLength } = automaton;
  if (next.length === 1 || source.length === 0) return [];
  const parts = [];
  let state = 0;
  for (let i = 0; i < source.length; i++) {
    if (deadline !== undefined && (i & DEADLINE_CHECK_MASK) === 0 && Date.now() >= deadline) return null;
    const ch = source[i];
    let child = next[state].get(ch);
    while (child === undefined && state !== 0) {
      state = fail[state];
      child = next[state].get(ch);
    }
    state = child === undefined ? 0 : child;
    const length = maxLength[state];
    if (length === 0) continue;
    const from = i - length + 1;
    const to = i + 1;
    // Every literal part carries SECRET_MASK, so overlapping or adjacent spans coalesce into one part. Parts with a
    // different replacement, if that ever exists, would stay separate.
    const last = parts.length > 0 ? parts[parts.length - 1] : undefined;
    if (last === undefined || from > last[1]) {
      parts.push([from, to, SECRET_MASK]);
    } else if (from >= last[0]) {
      last[1] = to;
    } else {
      let mergedFrom = from;
      while (parts.length > 0 && mergedFrom <= parts[parts.length - 1][1]) {
        const previous = parts.pop();
        mergedFrom = Math.min(mergedFrom, previous[0]);
      }
      parts.push([mergedFrom, to, SECRET_MASK]);
    }
  }
  return parts;
}

// Text masked with the stored secret literals and a credential masker together: both find their matches on the original text
// and the union is masked. `masker` is maskSecrets or maskHighConfidenceSecrets, which take the extra parts option.
export function maskStoredSecretsWith(text, literals, masker) {
  const source = String(text);
  if (literals.length === 0) return masker(source);
  const parts = secretLiteralParts(source, literals);
  return parts.length === 0 ? masker(source) : masker(source, { extraParts: parts });
}

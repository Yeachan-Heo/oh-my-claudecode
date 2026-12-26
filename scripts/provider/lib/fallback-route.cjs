'use strict';
// Fallback profile of the account pool, pure part. A request that the pool cannot serve (every account benched) goes to the
// fallback profile only when three things hold: its body is a JSON object with a string model, that model is an id of a tier
// of the pool's profile (opus, sonnet or haiku; haiku uses the sonnet entry when it has none, as the session settings do), and
// no message of the history holds a thinking block (the provider binds those signatures to the profile that wrote them).
// The body changes in one place only: the value of its top-level "model" member. Every other byte is kept as it arrived.
// The outage breaker (createOutageBreaker) says when a request may go to the fallback during a provider outage; its state is kept in memory.
// Nothing here reads a key or touches the network.

const TIERS = Object.freeze(['opus', 'sonnet', 'haiku']);

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const WHITESPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The parsed body when it is a JSON object, otherwise null.
function parseBody(body) {
  try {
    const doc = JSON.parse(body.toString('utf8'));
    return isPlain(doc) ? doc : null;
  } catch {
    return null;
  }
}

// True when a message of the history has a thinking block (plain or redacted).
function hasThinkingBlock(doc) {
  if (!Array.isArray(doc.messages)) return false;
  return doc.messages.some((message) => isPlain(message) && Array.isArray(message.content)
    && message.content.some((block) => isPlain(block) && (block.type === 'thinking' || block.type === 'redacted_thinking')));
}

// The model id of a tier in a profile: the haiku tier uses the sonnet entry when it has none.
const tierId = (profile, tier) => (profile.models[tier] ?? profile.models.sonnet).id;

// The id of the fallback profile for `model`, a model id of the pool's profile `from`. The tiers that name the model in `from`
// must all give one id in `to`; otherwise the mapping is ambiguous and null is returned.
function mapModel(from, to, model) {
  const ids = new Set();
  for (const tier of TIERS) {
    if (tierId(from, tier) === model) ids.add(tierId(to, tier));
  }
  return ids.size === 1 ? [...ids][0] : null;
}

// Byte index after the JSON string that starts at b[i] (a quote), or -1 when it does not end.
function stringEnd(b, i) {
  for (let j = i + 1; j < b.length; j += 1) {
    if (b[j] === BACKSLASH) j += 1;
    else if (b[j] === QUOTE) return j + 1;
  }
  return -1;
}

function skipWhitespace(b, i) {
  let j = i;
  while (j < b.length && WHITESPACE.has(b[j])) j += 1;
  return j;
}

// Byte index after the JSON value that starts at b[i], or -1 when the bytes do not hold one.
function valueEnd(b, i) {
  if (i >= b.length) return -1;
  if (b[i] === QUOTE) return stringEnd(b, i);
  if (b[i] === OPEN_OBJECT || b[i] === OPEN_ARRAY) {
    let depth = 0;
    for (let j = i; j < b.length; j += 1) {
      if (b[j] === QUOTE) {
        j = stringEnd(b, j) - 1;
        if (j < 0) return -1;
      } else if (b[j] === OPEN_OBJECT || b[j] === OPEN_ARRAY) {
        depth += 1;
      } else if (b[j] === CLOSE_OBJECT || b[j] === CLOSE_ARRAY) {
        depth -= 1;
        if (depth === 0) return j + 1;
      }
    }
    return -1;
  }
  // number, true, false, null
  let j = i;
  while (j < b.length && !WHITESPACE.has(b[j]) && b[j] !== COMMA && b[j] !== CLOSE_OBJECT && b[j] !== CLOSE_ARRAY) j += 1;
  return j > i ? j : -1;
}

// Byte span [start, end) of the value of the top-level "model" member, when the object has exactly one such member and its
// value is a string. Null otherwise.
function modelSpan(b) {
  let i = skipWhitespace(b, 0);
  if (b[i] !== OPEN_OBJECT) return null;
  i += 1;
  let span = null;
  let count = 0;
  for (;;) {
    i = skipWhitespace(b, i);
    if (b[i] === CLOSE_OBJECT) break;
    if (b[i] !== QUOTE) return null;
    const keyEnd = stringEnd(b, i);
    if (keyEnd < 0) return null;
    const key = JSON.parse(b.subarray(i, keyEnd).toString('utf8'));
    i = skipWhitespace(b, keyEnd);
    if (b[i] !== COLON) return null;
    i = skipWhitespace(b, i + 1);
    const end = valueEnd(b, i);
    if (end < 0) return null;
    if (key === 'model') {
      count += 1;
      span = b[i] === QUOTE ? [i, end] : null;
    }
    i = skipWhitespace(b, end);
    if (b[i] === COMMA) {
      i += 1;
      continue;
    }
    if (b[i] === CLOSE_OBJECT) break;
    return null;
  }
  return count === 1 && span !== null ? span : null;
}

// The body with the top-level model string replaced by `value`, every other byte unchanged. Null when the body is not a
// JSON object with exactly one top-level model string.
function replaceModel(body, value) {
  if (parseBody(body) === null) return null;
  try {
    const span = modelSpan(body);
    if (span === null) return null;
    return Buffer.concat([body.subarray(0, span[0]), Buffer.from(JSON.stringify(value), 'utf8'), body.subarray(span[1])]);
  } catch {
    return null;
  }
}

const BREAKER_OUTCOMES = new Set(['ok', 'infra', 'abandoned']);

// Outage breaker of the account pool. It lives in memory only (nothing is written to disk). After `threshold` infra failures in a
// row it opens for `openMs`; then exactly one caller gets 'probe' and the others 'fallback'. The caller reports every answer with
// record(outcome, isProbe): 'ok' (the provider answered) closes the breaker, 'infra' (the provider or its transport failed) counts
// toward the threshold, or reopens the breaker after a failed probe. 'abandoned' is the report of an answer that says nothing about
// the provider (an invalid key, a count_tokens refusal, a request that was interrupted): it never opens or closes the breaker, and
// a probe that is abandoned frees the probe at once. A probe that is not reported within `openMs` is treated as abandoned, so a lost
// probe cannot leave the breaker half-open. record returns whether the breaker is open.
function createOutageBreaker({ threshold = 3, openMs = 60000, now = Date.now } = {}) {
  let failures = 0; // infra failures in a row while closed
  let openedAt = null; // when the breaker opened; null while closed
  let probeAt = null; // when the probe in flight was handed out; null when none
  const isOpen = () => openedAt !== null;
  return {
    next() {
      if (!isOpen()) return 'main';
      const at = now();
      if (at - openedAt < openMs) return 'fallback';
      if (probeAt !== null && at - probeAt < openMs) return 'fallback';
      probeAt = at;
      return 'probe';
    },
    record(outcome, isProbe) {
      if (!BREAKER_OUTCOMES.has(outcome)) throw new TypeError('outcome must be ok, infra or abandoned');
      if (typeof isProbe !== 'boolean') throw new TypeError('isProbe must be true or false');
      if (isProbe) {
        probeAt = null;
        if (outcome === 'ok') {
          failures = 0;
          openedAt = null;
        } else if (outcome === 'infra') {
          failures = 0;
          openedAt = now();
        }
      } else if (outcome === 'ok') {
        if (!isOpen()) failures = 0;
      } else if (outcome === 'infra' && !isOpen()) {
        failures += 1;
        if (failures >= threshold) {
          failures = 0;
          openedAt = now();
        }
      }
      return isOpen();
    },
  };
}

module.exports = { parseBody, hasThinkingBlock, mapModel, replaceModel, createOutageBreaker };

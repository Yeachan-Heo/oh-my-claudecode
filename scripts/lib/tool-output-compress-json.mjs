/**
 * JSON part of the tool-result compression (scripts/lib/tool-output-compress.mjs). Three steps, in order, and the first one
 * that saves enough wins:
 *   1. a lossless table: an array of objects where at least 90% of the objects have one key set (same keys, same order)
 *      becomes {"$cols":[...],"$rows":[...]}; a row with the key set is an array of values, any other row stays an object.
 *      Kept only when it saves at least 30%, when every number outside strings reads back as written, and when the original
 *      can be stored. The output is the table, then one marker line that names the stored original and the layout.
 *   2. whitespace outside strings removed, the text otherwise unchanged.
 *   3. a lossy cut, only when every number reads back as written, of a top-level array to at most 15 items: the first 3 and the last 3, every item with an error status,
 *      and numeric outliers (more than 2 standard deviations from the key's mean). Every error item is kept even past 15.
 *      The output is the kept items as a JSON array, then one marker line that names the stored original.
 *
 * Ideas from the documentation only, no code copied: headroom (Apache-2.0: docs/content/docs/smart-crusher.mdx, the 30%
 * rule, the 90% key-set rule, the 15-item default and the 2-standard-deviation outliers). Written in JavaScript from that
 * description; see NOTICE.
 */

/* global TextEncoder */

const TABLE_MIN_SAVED_RATIO = 0.3;
const TABLE_MIN_KEY_SET_RATIO = 0.9;
const HEAD_ITEMS = 3;
const TAIL_ITEMS = 3;
const MAX_ITEMS = 15;
const OUTLIER_SIGMA = 2;
const ERROR_KEY = /error|fail|status/i;
const ERROR_VALUE = /error|fail|panic/i;
const ERROR_NAMED_KEY = /^(state|conclusion|result)$/i;
// A level key names a severity, so its fatal and critical values count as errors too.
const LEVEL_KEY = /^(level|levelname|severity)$/i;
const LEVEL_VALUE = /error|fail|panic|fatal|crit/i;
const ERROR_KEY_ONLY = /^(errors?|err)$/i;
const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;
const NUMBER_TOKEN = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

const encoder = new TextEncoder();
const bytes = (text) => encoder.encode(text).length;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const tableMarker = (path) =>
  `[omc-compressed: table, $cols names the columns of each array in $rows, other rows are objects; original: ${path}]`;

/** True when the saving is at least `minBytes` and at least `ratio` of the input. */
function worthKeeping(inputBytes, outputBytes, minBytes, ratio) {
  const saved = inputBytes - outputBytes;
  return saved >= minBytes && saved >= inputBytes * ratio;
}

/** True when every number outside the strings of `text` is written the way String(Number(token)) would write it. */
function numbersReadBack(text) {
  const outsideStrings = text.replace(JSON_STRING, '""');
  return [...outsideStrings.matchAll(NUMBER_TOKEN)].every(([token]) => String(Number(token)) === token);
}

/** Parses a text that starts with `[` or `{`. Returns `{ value }`, or null when the text is not JSON. */
export function parseJsonDocument(text) {
  const first = text.trimStart()[0];
  if (first !== '[' && first !== '{') return null;
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

/** Removes whitespace outside strings. The text is not parsed or re-serialised, so numbers and escapes stay as they are. */
export function minifyJson(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') out += text[++i];
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch !== ' ' && ch !== '\n' && ch !== '\r' && ch !== '\t') {
      out += ch;
    }
  }
  return out;
}

/** Restores the array that a table was packed from. Any other value is returned unchanged. */
export function unpackJsonTable(value) {
  if (!isPlainObject(value) || Object.keys(value).join(',') !== '$cols,$rows') return value;
  if (!Array.isArray(value.$cols) || !Array.isArray(value.$rows)) return value;
  return value.$rows.map((row) => (Array.isArray(row) ? Object.fromEntries(value.$cols.map((col, i) => [col, row[i]])) : row));
}

// The majority key set (in order) of an array of objects becomes the columns. Null when fewer than 90% share it.
function packTable(rows) {
  if (rows.length === 0 || !rows.every(isPlainObject)) return null;
  const signatures = rows.map((row) => JSON.stringify(Object.keys(row)));
  const counts = new Map();
  for (const signature of signatures) counts.set(signature, (counts.get(signature) ?? 0) + 1);
  let majority = null;
  let majorityCount = 0;
  for (const [signature, count] of counts) {
    if (count > majorityCount) {
      majority = signature;
      majorityCount = count;
    }
  }
  if (majorityCount < rows.length * TABLE_MIN_KEY_SET_RATIO) return null;
  const cols = JSON.parse(majority);
  if (cols.length === 0) return null;
  const $rows = rows.map((row, i) => (signatures[i] === majority ? cols.map((col) => row[col]) : row));
  return { $cols: cols, $rows };
}

// A value that says something is there: not null, false, an empty string, zero or an empty list.
const present = (value) => value !== null && value !== false && value !== '' && value !== 0 && !(Array.isArray(value) && value.length === 0);

// An error item: a string that names an error, a value under a key that names one, or a present `error` or `errors` value.
function isErrorItem(item) {
  if (typeof item === 'string') return ERROR_VALUE.test(item);
  if (!isPlainObject(item)) return false;
  return Object.entries(item).some(
    ([key, value]) =>
      ((ERROR_KEY.test(key) || ERROR_NAMED_KEY.test(key)) && typeof value === 'string' && ERROR_VALUE.test(value)) ||
      (LEVEL_KEY.test(key) && typeof value === 'string' && LEVEL_VALUE.test(value)) ||
      (ERROR_KEY_ONLY.test(key) && present(value)),
  );
}

// Indexes of the items with a numeric value more than OUTLIER_SIGMA standard deviations from the key's mean.
function outlierIndexes(items) {
  const stats = new Map();
  for (const item of items) {
    if (!isPlainObject(item)) continue;
    for (const [key, value] of Object.entries(item)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const s = stats.get(key) ?? { n: 0, sum: 0, sumSq: 0 };
      s.n++;
      s.sum += value;
      s.sumSq += value * value;
      stats.set(key, s);
    }
  }
  const flagged = [];
  items.forEach((item, i) => {
    if (!isPlainObject(item)) return;
    for (const [key, value] of Object.entries(item)) {
      const s = stats.get(key);
      if (typeof value !== 'number' || !s || s.n < 3) continue;
      const mean = s.sum / s.n;
      const sigma = Math.sqrt(Math.max(0, s.sumSq / s.n - mean * mean));
      if (sigma > 0 && Math.abs(value - mean) > OUTLIER_SIGMA * sigma) {
        flagged.push(i);
        return;
      }
    }
  });
  return flagged;
}

// Indexes to keep, in input order: the head, the tail and the error items always; outliers fill up to MAX_ITEMS.
function pickItems(items) {
  const keep = new Set();
  items.forEach((item, i) => {
    if (i < HEAD_ITEMS || i >= items.length - TAIL_ITEMS || isErrorItem(item)) keep.add(i);
  });
  for (const i of outlierIndexes(items)) {
    if (keep.size >= MAX_ITEMS) break;
    keep.add(i);
  }
  return [...keep].sort((a, b) => a - b);
}

/**
 * Compresses a parsed JSON document. `text` is the input text, `value` its parsed form, `floor` = `{ bytes, ratio }` is the
 * least saving that is returned. `original` = `{ pathOf(text), write(text) }` names the path of the original and writes it;
 * without it only the whitespace step can return. A table or a cut is returned only after `original.write` succeeds, so a
 * refused result leaves no file. Nothing is returned after `deadline` (a Date.now() value). Returns `{ text, savedBytes }`,
 * or null when no step saves enough, the deadline has passed or the original cannot be stored.
 */
export function compressJson({ text, value, floor, original = null, deadline = Infinity }) {
  const inputBytes = bytes(text);
  const late = () => Date.now() >= deadline;
  const result = (out) => ({ text: out, savedBytes: inputBytes - bytes(out) });
  const store = (out) => {
    if (late()) return null;
    try {
      original.write(text);
    } catch {
      return null;
    }
    return result(out);
  };

  if (original && Array.isArray(value) && !late() && numbersReadBack(text)) {
    const packed = packTable(value);
    if (packed) {
      const out = `${JSON.stringify(packed)}\n${tableMarker(original.pathOf(text))}`;
      const stored = worthKeeping(inputBytes, bytes(out), floor.bytes, TABLE_MIN_SAVED_RATIO) ? store(out) : null;
      if (stored) return stored;
    }
  }

  if (late()) return null;
  const minified = minifyJson(text);
  if (worthKeeping(inputBytes, bytes(minified), floor.bytes, floor.ratio)) return result(minified);

  // A cut is written again from the parsed values, so every number must read back as written, or it would change.
  if (!Array.isArray(value) || !original || !numbersReadBack(text)) return null;
  const kept = pickItems(value);
  if (kept.length >= value.length) return null;
  const body = JSON.stringify(kept.map((i) => value[i]));
  const out = `${body}\n[omc-compressed: ${kept.length} of ${value.length} items; original: ${original.pathOf(text)}]`;
  return worthKeeping(inputBytes, bytes(out), floor.bytes, floor.ratio) ? store(out) : null;
}

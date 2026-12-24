/* global TextEncoder */
/**
 * The cut of one tool result: a log keeps its first and last lines and the error and summary lines with their neighbours; a
 * search result keeps 15 files and 5 hits per file; a diff keeps its headers, the commit header block when the output starts
 * with one, the changed lines with one line of context, and the error and summary lines with their neighbours; a JSON document
 * is cut by tool-output-compress-json.mjs. Every kept line is a line of the input, apart from the omission markers and the
 * collapsed repeats `[×N]`. A result that saves less than 20% and less than 1 KiB is not returned. An input above 2 MiB is not
 * compressed.
 *
 * No Node APIs: the compaction module (hooks/jev-compaction.mjs) cannot import Node, and it cuts the requests of the engine
 * through this file, as the PostToolUse compressor (tool-output-compress.mjs) cuts the results. The caller masks secrets before
 * the text comes here and stores the original.
 *
 * Ideas from the documentation only, no code copied: headroom (Apache-2.0: docs/content/docs/text-and-logs.mdx,
 * how-compression-works.mdx, wiki/LIMITATIONS.md) and rtk (Apache-2.0: README.md, the 20% threshold). Written in JavaScript
 * from that description; see NOTICE.
 */

export const COMPRESS_MIN_INPUT_BYTES = 4096;
export const COMPRESS_MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const COMPRESS_MIN_SAVED_BYTES = 1024;
export const COMPRESS_MIN_SAVED_RATIO = 0.2;
export const COMPRESS_BUDGET_MS = 2000;

const NEVER_COMPRESSED = new Set(['Read', 'Edit', 'Write', 'NotebookEdit']);
const MARKER_PREFIX = '[omc-compressed: ';
const HEAD_LINES = 20;
const TAIL_LINES = 30;
const CONTEXT_LINES = 2;
const MAX_FILES = 15;
const MAX_HITS_PER_FILE = 5;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g; // eslint-disable-line no-control-regex
const SPINNER_ONLY = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]+\s*$/;
const ERROR_LINE = /error|fail|warn|panic|exception|Traceback/i;
const SUMMARY_LINE = /\bpassed\b|\bfailed\b|Tests:/;
// A hit is `path:line:` whose path has no space and looks like a path: a slash, an extension, or a bare name such as
// `Makefile`. A time stamp (`2026-12-22 10:23:45`, `Dec 22 10:23:45`, `[10:23:45]`, `12:34:56`) is not a path.
const HIT_LINE = /^([^\s:]+):\d+:/;
// A date prefix (`[22/Dec/2026:10:23:45]`, `2026/12/22`) has slashes but is a time stamp, so it is not a path.
const DATE_PREFIX = /^\[?(?:\d{1,4}[/-]\d{1,2}[/-]\d{1,4}|\d{1,2}\/[A-Za-z]{3}\/\d{4})$/;
const PATH_LIKE = /[\\/]|\.[A-Za-z][A-Za-z0-9]*$|^[A-Za-z_][\w.-]*$/;
const COMMIT_LINE = /^commit [0-9a-f]{7,40}\b/;
const DIFF_HEADER = /^(diff --git |index |--- |\+\+\+ |@@ )/;
const DIFF_CHANGE = /^[+-]/;
// A diff starts with `diff --git `, with a hunk `@@ -<n>`, or with a `--- ` line followed by `+++ `. A banner such as
// `--- build log ---` before a log does not start a diff. A `diff --git ` line among the first DIFF_BANNER_LINES non-empty
// lines does start one, so a banner printed before a diff does not hide its changes.
const DIFF_START = /^(diff --git |@@ -\d)/;
const DIFF_GIT_HEADER = /^diff --git /;
const DIFF_BANNER_LINES = 5;
const startsDiff = (lines, i) =>
  DIFF_START.test(lines[i]) || (lines[i].startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ '));

const encoder = new TextEncoder();
/** The length of a text in UTF-8 bytes. */
const utf8Bytes = (text) => encoder.encode(text).length;

/**
 * The marker that ends a compressed result, with the sizes and the path of the stored original. With `sha12` (the original is
 * in the output index) it also names the call that reads the original back.
 */
export function compressedMarker({ originalBytes, compressedBytes, kind, path, sha12 = null }) {
  const hint = sha12 === null ? '' : `, output_fetch {sha: ${sha12}}`;
  return `${MARKER_PREFIX}${originalBytes}→${compressedBytes} B, kind=${kind}, original: ${path}${hint}]`;
}

/** True when the text already carries the marker, so it is never cut a second time. */
export function isCompressedOutput(text) {
  return text.includes(MARKER_PREFIX);
}

/** Whether a text is in the size range the cut takes (4 KiB to 2 MiB in UTF-8). The caller checks it before it masks the text. */
export function inCutBounds(text) {
  const bytes = utf8Bytes(text);
  return bytes >= COMPRESS_MIN_INPUT_BYTES && bytes <= COMPRESS_MAX_INPUT_BYTES;
}

/**
 * Cuts one tool result. Returns `{ text, savedBytes, kind }`, or null when the result is not cut: a Read, Edit, Write or
 * NotebookEdit result, a text shorter than 4 KiB or longer than 2 MiB, a text that already carries the marker, a text that
 * saves too little, or a cut that runs past `budgetMs` (2 s by default). A JSON table or a JSON cut that drops items needs its
 * original: `original` = `{ pathOf(text), write(text) }` names its path and writes it, and without `original` such a result is
 * not made. A line cut has no marker: the caller stores the original and adds the marker with compressedMarker.
 * `json` = `{ compressJson, parseJsonDocument }` of tool-output-compress-json.mjs: the caller passes them, so this file imports nothing.
 */
export function cutToolOutput({ toolName, text, minSavedBytes, budgetMs, original = null, json }) {
  if (NEVER_COMPRESSED.has(toolName) || typeof text !== 'string') return null;
  const floorBytes = minSavedBytes ?? COMPRESS_MIN_SAVED_BYTES;
  const deadline = Date.now() + (budgetMs ?? COMPRESS_BUDGET_MS);
  const inputBytes = utf8Bytes(text);
  if (inputBytes < COMPRESS_MIN_INPUT_BYTES || inputBytes > COMPRESS_MAX_INPUT_BYTES || isCompressedOutput(text)) return null;

  // A JSON document is never cut by lines: a line cut would leave text that is not JSON.
  const document = json.parseJsonDocument(text);
  if (document) {
    const compressed = json.compressJson({
      text,
      value: document.value,
      floor: { bytes: floorBytes, ratio: COMPRESS_MIN_SAVED_RATIO },
      original,
      deadline,
    });
    return compressed ? { text: compressed.text, savedBytes: compressed.savedBytes, kind: 'json' } : null;
  }

  const lines = cleanLines(text.split('\n'));
  const kind = detectKind(lines);
  const cut = kind === 'diff' ? cutDiff(lines) : kind === 'search' ? cutSearch(lines) : cutLog(lines);
  const out = cut.join('\n');
  if (Date.now() >= deadline) return null;

  const savedBytes = inputBytes - utf8Bytes(out);
  if (savedBytes < floorBytes || savedBytes < inputBytes * COMPRESS_MIN_SAVED_RATIO) return null;
  return { text: out, savedBytes, kind };
}

// Strips ANSI sequences, keeps the last state of a progress line (text after the last carriage return), drops spinner-only
// lines and collapses a run of identical lines into one line with its count.
function cleanLines(rawLines) {
  const cleaned = [];
  for (const raw of rawLines) {
    let line = raw.replace(ANSI, '');
    if (line.includes('\r')) line = line.split('\r').filter((part) => part.length > 0).pop() ?? '';
    if (!SPINNER_ONLY.test(line)) cleaned.push(line);
  }
  const collapsed = [];
  for (let i = 0; i < cleaned.length;) {
    let j = i + 1;
    while (j < cleaned.length && cleaned[j] === cleaned[i]) j++;
    const run = j - i;
    collapsed.push(run > 1 ? `${cleaned[i]} [×${run}]` : cleaned[i]);
    i = j;
  }
  return collapsed;
}

// A diff when the result starts with a diff or commit header, or when most of its lines are diff lines. A diff line in the
// middle of a log does not make the whole result a diff.
function detectKind(lines) {
  const nonEmpty = lines.filter((line) => line !== '');
  if (nonEmpty.length === 0) return 'log';
  const first = nonEmpty[0];
  const diffLines = nonEmpty.filter((line) => DIFF_HEADER.test(line) || DIFF_CHANGE.test(line)).length;
  const banner = nonEmpty.slice(0, DIFF_BANNER_LINES).some((line) => DIFF_GIT_HEADER.test(line));
  if (banner || startsDiff(lines, lines.indexOf(first)) || COMMIT_LINE.test(first) || diffLines * 2 > nonEmpty.length) return 'diff';
  const hits = nonEmpty.filter((line) => hitPath(line) !== null).length;
  return hits * 5 >= nonEmpty.length * 4 ? 'search' : 'log';
}

// The path of a hit line, or null when the line is not a `path:line:` hit or its prefix is a date.
function hitPath(line) {
  const match = HIT_LINE.exec(line);
  if (!match || !PATH_LIKE.test(match[1]) || DATE_PREFIX.test(match[1])) return null;
  return match[1];
}

function cutLog(lines) {
  const keep = lines.map((_, i) => i < HEAD_LINES || i >= lines.length - TAIL_LINES);
  lines.forEach((line, i) => {
    if (!ERROR_LINE.test(line) && !SUMMARY_LINE.test(line)) return;
    for (let j = Math.max(0, i - CONTEXT_LINES); j <= Math.min(lines.length - 1, i + CONTEXT_LINES); j++) keep[j] = true;
  });
  return withOmissions(lines, keep);
}

// Search results: the first 15 files in input order, 5 hits each. An error or summary line that is not a hit is kept; any
// other line that is not a hit is left out and counted in the marker.
function cutSearch(lines) {
  const kept = [];
  const hitsByFile = new Map();
  const omittedFiles = new Set();
  let omitted = 0;
  let otherOmitted = 0;
  for (const line of lines) {
    const file = hitPath(line);
    if (file === null) {
      if (ERROR_LINE.test(line) || SUMMARY_LINE.test(line)) kept.push(line);
      else if (line !== '') otherOmitted++;
      continue;
    }
    if (!hitsByFile.has(file)) {
      if (hitsByFile.size >= MAX_FILES) {
        omittedFiles.add(file);
        omitted++;
        continue;
      }
      hitsByFile.set(file, 0);
    }
    const count = hitsByFile.get(file);
    if (count >= MAX_HITS_PER_FILE) {
      omittedFiles.add(file);
      omitted++;
      continue;
    }
    hitsByFile.set(file, count + 1);
    kept.push(line);
  }
  if (omitted > 0) kept.push(`[+${omitted} more matches in ${omittedFiles.size} files]`);
  if (otherOmitted > 0) kept.push(`[... ${otherOmitted} lines omitted]`);
  return kept;
}

// Keeps the diff headers and changes with one line of context, every commit header block whole (from a `commit` line to
// the next diff header), and the error and summary lines with CONTEXT_LINES of context, so a failure that a command prints
// after a diff is not dropped.
function cutDiff(lines) {
  const keep = lines.map((line) => DIFF_HEADER.test(line) || DIFF_CHANGE.test(line));
  let inHeader = false;
  lines.forEach((line, i) => {
    if (COMMIT_LINE.test(line)) inHeader = true;
    else if (DIFF_HEADER.test(line)) inHeader = false;
    if (inHeader) keep[i] = true;
  });
  lines.forEach((line, i) => {
    const change = DIFF_CHANGE.test(line);
    if (!change && !ERROR_LINE.test(line) && !SUMMARY_LINE.test(line)) return;
    const reach = change ? 1 : CONTEXT_LINES;
    for (let j = Math.max(0, i - reach); j <= Math.min(lines.length - 1, i + reach); j++) keep[j] = true;
  });
  return withOmissions(lines, keep);
}

// Replaces each run of dropped lines with one marker line that counts them.
function withOmissions(lines, keep) {
  const out = [];
  let omitted = 0;
  lines.forEach((line, i) => {
    if (!keep[i]) {
      omitted++;
      return;
    }
    if (omitted > 0) {
      out.push(`[... ${omitted} lines omitted]`);
      omitted = 0;
    }
    out.push(line);
  });
  if (omitted > 0) out.push(`[... ${omitted} lines omitted]`);
  return out;
}

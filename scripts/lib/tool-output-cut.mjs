/* global TextEncoder */
/**
 * The cut of one tool result: a log keeps its first and last lines and the error and summary lines with their neighbours; a
 * search result keeps 15 files and 5 hits per file; a diff keeps its headers and the changed lines with one line of context; a
 * JSON document is cut by its items (tool-output-compress-json.mjs). Every kept line is a line of the input, apart from the
 * omission markers and the collapsed repeats `[×N]`. A result that saves less than 20% and less than 1 KiB is not returned.
 *
 * No Node APIs: the compaction module (hooks/jev-compaction.mjs) cannot import Node, and it cuts the requests of the engine
 * through this file, as the PostToolUse compressor (tool-output-compress.mjs) cuts the results. The caller masks secrets before
 * the text comes here and stores the original.
 *
 * Ideas from the documentation only, no code copied: headroom (Apache-2.0: docs/content/docs/text-and-logs.mdx,
 * how-compression-works.mdx, wiki/LIMITATIONS.md) and rtk (Apache-2.0: README.md, the 20% threshold). Written in JavaScript
 * from that description; see NOTICE.
 */

import { compressJson, parseJsonDocument } from './tool-output-compress-json.mjs';

export const COMPRESS_MIN_INPUT_BYTES = 4096;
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
const HIT_LINE = /^([^\s:][^:]*):\d+:/;
const DIFF_HEADER = /^(diff --git |index |--- |\+\+\+ |@@ )/;
const DIFF_CHANGE = /^[+-]/;

const encoder = new TextEncoder();
/** The length of a text in UTF-8 bytes. */
export const utf8Bytes = (text) => encoder.encode(text).length;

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

/**
 * Cuts one tool result. Returns `{ text, savedBytes, kind }`, or null when the result is not cut: a Read, Edit, Write or
 * NotebookEdit result, a text shorter than 4 KiB, a text that already carries the marker, a text that saves too little, or a
 * cut that runs past `budgetMs` (2 s by default). A JSON cut that drops items needs its original: it calls `storeText(text)`,
 * which writes the original and returns its path, and without `storeText` such a cut is not made. A line cut has no marker:
 * the caller stores the original and adds the marker with compressedMarker.
 */
export function cutToolOutput({ toolName, text, minSavedBytes, budgetMs, storeText = null }) {
  if (NEVER_COMPRESSED.has(toolName) || typeof text !== 'string') return null;
  const floorBytes = minSavedBytes ?? COMPRESS_MIN_SAVED_BYTES;
  const deadline = Date.now() + (budgetMs ?? COMPRESS_BUDGET_MS);
  const inputBytes = utf8Bytes(text);
  if (inputBytes < COMPRESS_MIN_INPUT_BYTES || isCompressedOutput(text)) return null;

  // A JSON document is never cut by lines: a line cut would leave text that is not JSON.
  const document = parseJsonDocument(text);
  if (document) {
    const json = compressJson({
      text,
      value: document.value,
      floor: { bytes: floorBytes, ratio: COMPRESS_MIN_SAVED_RATIO },
      storeText,
    });
    if (!json || Date.now() >= deadline) return null;
    return { text: json.text, savedBytes: json.savedBytes, kind: 'json' };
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

function detectKind(lines) {
  if (lines.some((line) => line.startsWith('diff --git ')) || (lines.some((line) => line.startsWith('@@ ')) && lines.some((line) => line.startsWith('+++ ')))) {
    return 'diff';
  }
  const nonEmpty = lines.filter((line) => line !== '');
  const hits = nonEmpty.filter((line) => HIT_LINE.test(line)).length;
  return nonEmpty.length > 0 && hits * 5 >= nonEmpty.length * 4 ? 'search' : 'log';
}

function cutLog(lines) {
  const keep = lines.map((_, i) => i < HEAD_LINES || i >= lines.length - TAIL_LINES);
  lines.forEach((line, i) => {
    if (!ERROR_LINE.test(line) && !SUMMARY_LINE.test(line)) return;
    for (let j = Math.max(0, i - CONTEXT_LINES); j <= Math.min(lines.length - 1, i + CONTEXT_LINES); j++) keep[j] = true;
  });
  return withOmissions(lines, keep);
}

// Search results: the first 15 files in input order, 5 hits each. Lines that are not `path:line:` hits are left out.
function cutSearch(lines) {
  const kept = [];
  const hitsByFile = new Map();
  const omittedFiles = new Set();
  let omitted = 0;
  for (const line of lines) {
    const match = HIT_LINE.exec(line);
    if (!match) continue;
    const file = match[1];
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
  return kept;
}

function cutDiff(lines) {
  const keep = lines.map((line) => DIFF_HEADER.test(line) || DIFF_CHANGE.test(line));
  lines.forEach((line, i) => {
    if (!DIFF_CHANGE.test(line)) return;
    if (i > 0) keep[i - 1] = true;
    if (i + 1 < lines.length) keep[i + 1] = true;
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

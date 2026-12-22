/**
 * Matching of hunks against the lines of one file. A context or removed line matches exactly first; when no place
 * matches exactly, it matches when it is equal after its trailing spaces are dropped and Unicode punctuation is folded
 * to ASCII. A header line is found the same way, but its indentation is ignored too.
 *
 * Only the changed lines of a hunk are written from the patch. A context line keeps the file's own text.
 */

import { PatchError, type PatchHunk } from './parser.js';

// One file apply is bounded so a repetitive hunk cannot monopolize the MCP event loop.
const MATCH_WORK_LIMIT = 1_000_000;

interface MatchBudget {
  remaining: number;
}

const PUNCTUATION: Array<[RegExp, string]> = [
  [/[\u2018\u2019\u201A\u201B]/g, "'"],
  [/[\u201C\u201D\u201E\u201F]/g, '"'],
  [/[\u2010-\u2015\u2212]/g, '-'],
  [/\u00A0/g, ' '],
];

type LineEquals = (fileLine: string, patchLine: string) => boolean;

const exactly: LineEquals = (fileLine, patchLine) => fileLine === patchLine;

// A line of a CRLF file keeps its carriage return, except the last line of a file without a final newline. The exact
// phase compares without it, so every occurrence is found and the ambiguity check sees them all.
const exactlyIgnoringCr: LineEquals = (fileLine, patchLine) =>
  exactly(fileLine.endsWith('\r') ? fileLine.slice(0, -1) : fileLine, patchLine);

const foldedContext: LineEquals = (fileLine, patchLine) => fold(fileLine) === fold(patchLine);

const foldedHeader: LineEquals = (fileLine, patchLine) => fold(fileLine).trim() === fold(patchLine).trim();

function fold(line: string): string {
  let out = line;
  for (const [pattern, replacement] of PUNCTUATION) out = out.replace(pattern, replacement);
  return out.trimEnd();
}

function spend(budget: MatchBudget, number: number, label: string): void {
  budget.remaining -= 1;
  if (budget.remaining < 0) {
    throw new PatchError(
      `Hunk matching work limit exceeded for hunk ${number} in ${label}; split the hunk or add an @@ header line`,
    );
  }
}

/** Whether `block` occurs at `at`. */
function occursAt(
  lines: string[],
  block: string[],
  at: number,
  equals: LineEquals,
  budget: MatchBudget,
  number: number,
  label: string,
): boolean {
  if (at + block.length > lines.length) return false;
  for (let k = 0; k < block.length; k++) {
    spend(budget, number, label);
    if (!equals(lines[at + k], block[k])) return false;
  }
  return true;
}

/** Index of the first line from `from` that equals `text`, or -1. Exact match first, then folded. */
function findLine(
  lines: string[],
  text: string,
  from: number,
  budget: MatchBudget,
  number: number,
  label: string,
): number {
  for (const equals of [exactlyIgnoringCr, foldedHeader]) {
    for (let i = from; i < lines.length; i++) {
      spend(budget, number, label);
      if (equals(lines[i], text)) return i;
    }
  }
  return -1;
}

/**
 * Where a hunk's context starts. Without a header, the context must occur once at or after `from`. With a header the
 * first occurrence after the header line is taken, so the header is what picks the place. `eof` keeps only a match
 * that ends the file.
 */
function locateContext(
  lines: string[],
  old: string[],
  eof: boolean,
  number: number,
  label: string,
  from: number,
  pickByHeader: boolean,
  budget: MatchBudget,
): number {
  // Every line is matched with a trailing carriage return ignored, so a mixed-EOL file cannot move a hunk to
  // another line just because LF is the dominant newline.
  for (const equals of [exactlyIgnoringCr, foldedContext]) {
    const found: number[] = [];
    for (let at = from; at + old.length <= lines.length; at++) {
      if (occursAt(lines, old, at, equals, budget, number, label) && (!eof || at + old.length === lines.length)) {
        found.push(at);
        if (pickByHeader) break;
      }
    }
    if (found.length === 0) continue;
    if (found.length > 1) {
      throw new PatchError(
        `Found ${found.length} matches for hunk ${number} in ${label}; add an @@ header line that comes before the hunk`,
      );
    }
    return found[0];
  }
  throw new PatchError(`Failed to find context for hunk ${number} in ${label}`);
}

/**
 * Where a line of the file came from. `last` is the file's last line; it has no line break when the file does not end
 * with one, and it gains one as soon as a line follows it.
 */
type Origin = 'file' | 'last' | 'patch';

/**
 * The lines that take the place of the matched block, and where each one came from. A context line keeps the file's
 * own text, which may differ from the patch's in punctuation or trailing spaces. A removed line is dropped. An added line
 * is the patch's text.
 */
function replacement(hunk: PatchHunk, matched: string[], origins: Origin[]): { lines: string[]; origins: Origin[] } {
  const lines: string[] = [];
  const next: Origin[] = [];
  let k = 0;
  for (const line of hunk.lines) {
    if (line.kind === 'add') {
      lines.push(line.text);
      next.push('patch');
    } else {
      if (line.kind === 'context') {
        lines.push(matched[k]);
        next.push(origins[k]);
      }
      k++;
    }
  }
  return { lines, origins: next };
}

/**
 * Applies the hunks to the lines of one file and returns the new lines. Hunks apply in order: each one is searched
 * after the place where the previous one ended. `crlf` says the file uses CRLF line ends and `keepEnd` says the file ends
 * with a line break; with CRLF every line but the last ends in a carriage return, and the last one only when `keepEnd`.
 * Nothing is written here; a PatchError means the file cannot be changed.
 */
export function applyHunks(lines: string[], hunks: PatchHunk[], label: string, crlf = false, keepEnd = true): string[] {
  const out = lines.slice();
  const origins: Origin[] = lines.map((_, i) => (i === lines.length - 1 ? 'last' : 'file'));
  const budget: MatchBudget = { remaining: MATCH_WORK_LIMIT };
  let cursor = 0;
  hunks.forEach((hunk, index) => {
    const number = index + 1;
    let anchor: number | undefined;
    let from = cursor;
    if (hunk.header !== undefined) {
      const at = findLine(out, hunk.header, cursor, budget, number, label);
      if (at < 0) {
        throw new PatchError(`Failed to find context for hunk ${number} in ${label}: no line matches @@ ${hunk.header}`);
      }
      anchor = at;
      from = at + 1;
    }

    const old = hunk.lines.filter((line) => line.kind !== 'add').map((line) => line.text);
    let at: number;
    if (old.length > 0) {
      at = locateContext(out, old, hunk.eof, number, label, from, anchor !== undefined, budget);
    } else if (anchor !== undefined) {
      if (hunk.eof && anchor + 1 !== out.length) {
        throw new PatchError(`Failed to find context for hunk ${number} in ${label}: @@ ${hunk.header} does not end the file`);
      }
      at = anchor + 1;
    } else {
      at = out.length;
    }
    const next = replacement(hunk, out.slice(at, at + old.length), origins.slice(at, at + old.length));
    out.splice(at, old.length, ...next.lines);
    origins.splice(at, old.length, ...next.origins);
    cursor = at + next.lines.length;
  });
  if (!crlf) return out;
  return out.map((line, i) => {
    const last = i === out.length - 1;
    if (origins[i] === 'patch') return !last || keepEnd ? line + '\r' : line;
    // A file line that was not last carried its line break's carriage return. As the last line of a file without a
    // final newline that carriage return would dangle, so it goes.
    if (last && !keepEnd && origins[i] === 'file' && line.endsWith('\r')) return line.slice(0, -1);
    if (origins[i] === 'last' && !last && !line.endsWith('\r')) return line + '\r';
    return line;
  });
}

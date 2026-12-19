/**
 * Matching of hunks against the lines of one file. A context or removed line matches exactly first; when no place
 * matches exactly, it matches when it is equal after its trailing spaces are dropped and Unicode punctuation is folded
 * to ASCII. A header line is found the same way, but its indentation is ignored too.
 *
 * Only the changed lines of a hunk are written from the patch. A context line keeps the file's own text.
 */

import { PatchError, type PatchHunk } from './parser.js';

const PUNCTUATION: Array<[RegExp, string]> = [
  [/[\u2018\u2019\u201A\u201B]/g, "'"],
  [/[\u201C\u201D\u201E\u201F]/g, '"'],
  [/[\u2010-\u2015\u2212]/g, '-'],
  [/\u00A0/g, ' '],
];

type LineEquals = (fileLine: string, patchLine: string) => boolean;

const exactly: LineEquals = (fileLine, patchLine) => fileLine === patchLine;

const foldedContext: LineEquals = (fileLine, patchLine) => fold(fileLine) === fold(patchLine);

const foldedHeader: LineEquals = (fileLine, patchLine) => fold(fileLine).trim() === fold(patchLine).trim();

function fold(line: string): string {
  let out = line;
  for (const [pattern, replacement] of PUNCTUATION) out = out.replace(pattern, replacement);
  return out.trimEnd();
}

/** Whether `block` occurs at `at`. */
function occursAt(lines: string[], block: string[], at: number, equals: LineEquals): boolean {
  if (at + block.length > lines.length) return false;
  for (let k = 0; k < block.length; k++) {
    if (!equals(lines[at + k], block[k])) return false;
  }
  return true;
}

/** Index of the first line from `from` that equals `text`, or -1. Exact match first, then folded. */
function findLine(lines: string[], text: string, from: number): number {
  for (const equals of [exactly, foldedHeader]) {
    for (let i = from; i < lines.length; i++) {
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
): number {
  for (const equals of [exactly, foldedContext]) {
    const found: number[] = [];
    for (let at = from; at + old.length <= lines.length; at++) {
      if (occursAt(lines, old, at, equals) && (!eof || at + old.length === lines.length)) {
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
 * The lines that take the place of the matched block. A context line keeps the file's own text, which may differ from
 * the patch's in punctuation or trailing spaces. A removed line is dropped. An added line is the patch's text, with a
 * carriage return when the file uses CRLF.
 */
function replacement(hunk: PatchHunk, matched: string[], added: string): string[] {
  const out: string[] = [];
  let k = 0;
  for (const line of hunk.lines) {
    if (line.kind === 'add') {
      out.push(line.text + added);
    } else {
      if (line.kind === 'context') out.push(matched[k]);
      k++;
    }
  }
  return out;
}

/**
 * Applies the hunks to the lines of one file and returns the new lines. Hunks apply in order: each one is searched
 * after the place where the previous one ended. `crlf` says the file uses CRLF line ends. Nothing is written here; a
 * PatchError means the file cannot be changed.
 */
export function applyHunks(lines: string[], hunks: PatchHunk[], label: string, crlf = false): string[] {
  const out = lines.slice();
  const added = crlf ? '\r' : '';
  let cursor = 0;
  hunks.forEach((hunk, index) => {
    const number = index + 1;
    let anchor: number | undefined;
    let from = cursor;
    if (hunk.header !== undefined) {
      const at = findLine(out, hunk.header, cursor);
      if (at < 0) {
        throw new PatchError(`Failed to find context for hunk ${number} in ${label}: no line matches @@ ${hunk.header}`);
      }
      anchor = at;
      from = at + 1;
    }

    const old = hunk.lines.filter((line) => line.kind !== 'add').map((line) => line.text);
    let at: number;
    if (old.length > 0) {
      at = locateContext(out, old, hunk.eof, number, label, from, anchor !== undefined);
    } else {
      at = anchor !== undefined ? anchor + 1 : out.length;
    }
    const next = replacement(hunk, out.slice(at, at + old.length), added);
    out.splice(at, old.length, ...next);
    cursor = at + next.length;
  });
  return out;
}

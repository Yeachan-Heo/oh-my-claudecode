/**
 * Matching of hunks against the lines of one file. A line matches exactly first; when no place matches exactly, a line
 * matches when it is equal after its ends are trimmed and Unicode punctuation is folded to ASCII.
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

const foldedAndTrimmed: LineEquals = (fileLine, patchLine) => fold(fileLine) === fold(patchLine);

function fold(line: string): string {
  let out = line;
  for (const [pattern, replacement] of PUNCTUATION) out = out.replace(pattern, replacement);
  return out.trim();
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
  for (const equals of [exactly, foldedAndTrimmed]) {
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
  hunk: PatchHunk,
  number: number,
  label: string,
  from: number,
  pickByHeader: boolean,
): number {
  for (const equals of [exactly, foldedAndTrimmed]) {
    const found: number[] = [];
    for (let at = from; at + hunk.old.length <= lines.length; at++) {
      if (occursAt(lines, hunk.old, at, equals) && (!hunk.eof || at + hunk.old.length === lines.length)) {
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
 * Applies the hunks to the lines of one file and returns the new lines. Hunks apply in order: each one is searched
 * after the place where the previous one ended. Nothing is written here; a PatchError means the file cannot be changed.
 */
export function applyHunks(lines: string[], hunks: PatchHunk[], label: string): string[] {
  const out = lines.slice();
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

    let at: number;
    if (hunk.old.length > 0) {
      at = locateContext(out, hunk, number, label, from, anchor !== undefined);
    } else {
      at = anchor !== undefined ? anchor + 1 : out.length;
    }
    out.splice(at, hunk.old.length, ...hunk.next);
    cursor = at + hunk.next.length;
  });
  return out;
}

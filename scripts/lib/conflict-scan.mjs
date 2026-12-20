/**
 * Git merge-conflict blocks in a list of lines. Ported from packages/coding-agent/src/tools/conflict-detect.ts of
 * gajae-code (MIT): scanConflictLines and matchMarker, with the diff3 base section. Dependency-free, so the conflict
 * tools and the Read hook (post-tool-rules-injector.mjs) share one scanner.
 *
 * Marker shape is strict: a column-0 marker of the exact prefix length, followed by the end of the line or one space and
 * a label. A block is returned only when its opening marker, separator and closing marker are all present.
 */

const OURS_PREFIX = '<<<<<<<';
const BASE_PREFIX = '|||||||';
const SEPARATOR = '=======';
const THEIRS_PREFIX = '>>>>>>>';

/**
 * Return the label after a marker prefix when the line is a valid column-0 marker, or null when it is not.
 * A marker with no label returns ''.
 */
function matchMarker(line, prefix) {
  if (!line.startsWith(prefix)) return null;
  if (line.length === prefix.length) return '';
  if (line.charCodeAt(prefix.length) !== 32 /* space */) return null;
  return line.slice(prefix.length + 1);
}

/**
 * Scan lines for completed conflict blocks. `firstLineNumber` is the 1-based file line number of `lines[0]`.
 * Lines must not end with a carriage return; the caller strips it.
 * @param {readonly string[]} lines
 * @param {number} firstLineNumber
 * @returns {Array<{
 *   startLine: number, separatorLine: number, endLine: number, baseLine?: number,
 *   oursLabel?: string, baseLabel?: string, theirsLabel?: string,
 *   oursLines: string[], baseLines?: string[], theirsLines: string[]
 * }>}
 */
export function scanConflictLines(lines, firstLineNumber) {
  const blocks = [];
  let phase = 'idle';
  let partial = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const ln = firstLineNumber + i;

    const oursLabel = matchMarker(line, OURS_PREFIX);
    if (oursLabel !== null) {
      partial = { startLine: ln, oursLabel: oursLabel || undefined, oursLines: [] };
      phase = 'ours';
      continue;
    }

    if (phase === 'idle' || partial === null) continue;

    const baseLabel = matchMarker(line, BASE_PREFIX);
    if (baseLabel !== null) {
      if (phase !== 'ours') {
        partial = null;
        phase = 'idle';
        continue;
      }
      partial.baseLine = ln;
      partial.baseLabel = baseLabel || undefined;
      partial.baseLines = [];
      phase = 'base';
      continue;
    }

    if (line === SEPARATOR) {
      if (phase === 'ours' || phase === 'base') {
        partial.separatorLine = ln;
        partial.theirsLines = [];
        phase = 'theirs';
      } else {
        partial = null;
        phase = 'idle';
      }
      continue;
    }

    const theirsLabel = matchMarker(line, THEIRS_PREFIX);
    if (theirsLabel !== null) {
      if (phase === 'theirs' && partial.separatorLine !== undefined && partial.theirsLines) {
        blocks.push({
          startLine: partial.startLine,
          separatorLine: partial.separatorLine,
          endLine: ln,
          baseLine: partial.baseLine,
          oursLabel: partial.oursLabel,
          baseLabel: partial.baseLabel,
          theirsLabel: theirsLabel || undefined,
          oursLines: partial.oursLines,
          baseLines: partial.baseLines,
          theirsLines: partial.theirsLines,
        });
      }
      partial = null;
      phase = 'idle';
      continue;
    }

    if (phase === 'ours') partial.oursLines.push(line);
    else if (phase === 'base' && partial.baseLines) partial.baseLines.push(line);
    else if (phase === 'theirs' && partial.theirsLines) partial.theirsLines.push(line);
  }

  return blocks;
}

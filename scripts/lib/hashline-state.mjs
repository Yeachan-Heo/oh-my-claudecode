/**
 * The hashline tag of the edit_file tool (OMC_HASHLINE=1): the [PATH#TAG] line that a Read adds to its result. edit_file
 * checks the tag against the file on disk (stale_tag) and refuses an anchor on a line longer than 2000 characters, because
 * a Read cuts such a line and the model cannot have seen it whole (unseen_lines).
 *
 * A Read records no view of its lines. The Read hook and the MCP server share no session id, so a view recorded by the hook
 * could never reach the edit tool; an anchor on a short line the model did not read is not refused.
 */

import { statSync } from 'node:fs';
import { snapshotTag, splitLines } from './edit-apply.mjs';
import { readRegularFile } from './regular-file.mjs';
import { stripLeadingUtf8Bom } from './utf8-bom.mjs';

const TAG_LINE_MAX = 120;
const LONG_LINE = 2000;
const MAX_READ_BYTES = 4 * 1024 * 1024;

/** The line that opens a Read result: [PATH#TAG], at most 120 characters. The path is cut from the left when it is too long. */
export function hashlineTagLine(displayPath, text) {
  const tag = `#${snapshotTag(text)}]`;
  const room = TAG_LINE_MAX - 1 - tag.length;
  const path = displayPath.length > room ? displayPath.slice(displayPath.length - room) : displayPath;
  return `[${path}${tag}`;
}

/** The anchor lines (1-based) that are longer than 2000 characters. `lines` are the anchor lines; `text` is the file on disk. */
export function unseenLines({ text, lines }) {
  const all = splitLines(text).lines;
  return lines.filter((n) => (all[n - 1] ?? '').length > LONG_LINE);
}

/**
 * The tag line for a Read that the hook sees. '' when the file cannot be read as a regular file of a size that fits, so a
 * Read is never refused by the hook. The tag is taken over the text without a UTF-8 BOM, which is the text edit_file checks.
 */
export function hashlineForRead({ displayPath, filePath }) {
  try {
    if (statSync(filePath).size > MAX_READ_BYTES) return '';
    return hashlineTagLine(displayPath, stripLeadingUtf8Bom(readRegularFile(filePath)));
  } catch {
    return '';
  }
}

/**
 * The hashline tag of the edit_file tool (OMC_HASHLINE=1): the [PATH#TAG] line that the Read hook puts at the start of its
 * context, after the Read result. This module only builds that line; no code reads it in this PR. The edit_file tool that
 * checks the tag arrives in p3/w0-e17-s5 and is planned to check it against the file on disk (stale_tag) and to refuse an
 * anchor on a line longer than 2000 characters, because a Read cuts such a line and the model cannot have seen it whole
 * (unseen_lines).
 *
 * A Read records no view of its lines. The Read hook and the MCP server share no session id, so a view recorded by the hook
 * could never reach the edit tool, so the planned edit tool does not refuse an anchor on a short line the model did not read.
 */

import { statSync } from 'node:fs';
import { snapshotTag } from './edit-apply.mjs';
import { readRegularFile } from './regular-file.mjs';
import { stripLeadingUtf8Bom } from './utf8-bom.mjs';

const TAG_LINE_MAX = 120;
const MAX_READ_BYTES = 4 * 1024 * 1024;

/**
 * The line that opens a Read result: [PATH#TAG], at most 120 characters. A path that would make the line longer is not cut,
 * because a cut path names another file. Such a file gets no tag line, like a directory.
 */
export function hashlineTagLine(displayPath, text) {
  const line = `[${displayPath}#${snapshotTag(text)}]`;
  return line.length <= TAG_LINE_MAX ? line : '';
}

/**
 * The tag line for a Read that the hook sees. '' when the file cannot be read as a regular file of a size that fits, or when
 * its tag line would be too long, so a Read is never refused by the hook. The tag is taken over the text without a UTF-8
 * BOM, which is the text edit_file checks.
 */
export function hashlineForRead({ displayPath, filePath }) {
  try {
    if (statSync(filePath).size > MAX_READ_BYTES) return '';
    return hashlineTagLine(displayPath, stripLeadingUtf8Bom(readRegularFile(filePath)));
  } catch {
    return '';
  }
}

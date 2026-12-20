/**
 * The paths that an edit_file call writes, for the write guards of the PreToolUse hook. The tool takes its paths in its
 * input text, not in a path field: every [PATH#TAG] and @@:open PATH header names a file that the call changes, and the
 * MV row of a hashline section names the file it renames to. The name is `edit_file`, or an MCP name that ends in
 * `__edit_file`, as the hook receives it.
 */

import { moveDestination } from './edit-apply.mjs';

const EDIT_FILE_TOOL = /(?:^|__)edit_file$/;

export function isEditFileTool(toolName) {
  return typeof toolName === 'string' && EDIT_FILE_TOOL.test(toolName);
}

/**
 * The paths that the input text of an edit_file call names, in order. Lenient: a malformed section still gives the paths
 * it names, so a guard sees every target that the tool could write.
 */
export function editFileTargets(text) {
  const paths = [];
  let format = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('@@:open')) {
      format = 'find';
      const path = line.slice('@@:open'.length).trim();
      if (path) paths.push(path);
      continue;
    }
    // The same rule as parseInput: inside a find section only a [ row with a # is a header.
    if (line.startsWith('[') && (format !== 'find' || line.includes('#'))) {
      format = 'hashline';
      const close = line.lastIndexOf(']');
      const inner = line.slice(1, close > 0 ? close : undefined);
      const at = inner.lastIndexOf('#');
      const path = (at < 0 ? inner : inner.slice(0, at)).trim();
      if (path) paths.push(path);
      continue;
    }
    if (format === 'hashline' && /^MV\s/.test(line)) {
      const dest = moveDestination(line.slice(2));
      if (dest) paths.push(dest);
    }
  }
  return paths;
}

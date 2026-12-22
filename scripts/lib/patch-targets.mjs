/**
 * The files a patch tool call names, shared by the guards of the PreToolUse and PostToolUse hooks. The patch and text tools
 * of the opt-in tool groups (OMC_ENABLE_TOOLS=patch, encoding) carry MCP names with a server prefix. apply_patch names its
 * files in the patch text; apply_patch_undo names only a record id, so no guard can read its targets.
 */

/** The patch and text tools (any MCP server prefix), apply_patch_undo included. */
export const PATCH_WRITE_TOOL = /(^|__)(apply_patch|apply_patch_undo|text_edit)$/;
export const PATCH_UNDO_TOOL = /(^|__)apply_patch_undo$/;

// The headers the patch parser reads (src/tools/patch/parser.ts): a line that starts with one of these names, and the path follows
// the first colon. Lines are split on LF after CRLF becomes LF, as the parser splits them; a lone CR, U+2028 or U+2029 is part of
// the path, as it is for the parser, so the guard and the writer resolve the same text.
const PATCH_HEADERS = ['*** Add File:', '*** Update File:', '*** Delete File:', '*** Move to:'];

/** Every file the patch text of one tool input names in its Add, Update, Delete and Move to headers (trimmed). Empty for other inputs. */
export function patchTargetsOf(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) || typeof input.input !== 'string') return [];
  return input.input
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => PATCH_HEADERS.some((header) => line.startsWith(header)))
    .map((line) => line.slice(line.indexOf(':') + 1).trim())
    .filter((path) => path !== '');
}

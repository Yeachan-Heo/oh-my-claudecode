/**
 * The files a patch tool call names, shared by the guards of the PreToolUse and PostToolUse hooks. The patch and text tools
 * of the opt-in tool groups (OMC_ENABLE_TOOLS=patch, encoding) carry MCP names with a server prefix. apply_patch names its
 * files in the patch text; apply_patch_undo names only a record id, so no guard can read its targets.
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { BOUNDED_GIT_TIMEOUT_MS } from './bounded-git-timeout.mjs';

/** The patch and text tools (any MCP server prefix), apply_patch_undo included. */
export const PATCH_WRITE_TOOL = /(^|__)(apply_patch|apply_patch_undo|text_edit)$/;
export const PATCH_UNDO_TOOL = /(^|__)apply_patch_undo$/;

/** The resolve tool of the opt-in conflict group (src/tools/conflict-tools.ts). It writes the file named in its `path` argument, which
 * it resolves from the working directory. It is not in PATCH_WRITE_TOOL: that pattern takes the paths from the git root. */
export const CONFLICT_WRITE_TOOL = /(^|__)conflict_resolve$/;

/** The offload tool of the opt-in offload group (src/tools/offload-tools.ts): a generate task writes the file named in `target`. */
export const OFFLOAD_WRITE_TOOL = /(^|__)offload_task$/;

/** The file an offload_task input names as its target: one path, or none. */
export function offloadTargetsOf(input) {
  return typeof input?.target === 'string' && input.target !== '' ? [input.target] : [];
}

/** The directory the offload worker resolves its target against (scripts/provider/provider-offload.cjs). */
export function offloadWriteRoot(cwd) {
  return process.env.OMC_PROVIDER_FILE_ROOT || patchWriterRoot(cwd);
}

// The headers the patch parser reads (src/tools/patch/parser.ts): a line that starts with one of these names, and the path follows
// the first colon. Lines are split on LF after CRLF becomes LF, as the parser splits them; a lone CR, U+2028 or U+2029 is part of
// the path, as it is for the parser, so the guard and the writer resolve the same text.
const PATCH_HEADERS = ['*** Add File:', '*** Update File:', '*** Delete File:', '*** Move to:'];
const DELETE_HEADER = '*** Delete File:';

// Each header line of the patch text of one tool input, as { header, path } (path trimmed; empty paths are left out).
function patchEntriesOf(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) || typeof input.input !== 'string') return [];
  const entries = [];
  for (const line of input.input.replace(/\r\n/g, '\n').split('\n')) {
    const header = PATCH_HEADERS.find((name) => line.startsWith(name));
    if (header === undefined) continue;
    const path = line.slice(line.indexOf(':') + 1).trim();
    if (path !== '') entries.push({ header, path });
  }
  return entries;
}

/** Every file the patch text of one tool input names in its Add, Update, Delete and Move to headers (trimmed). Empty for other inputs. */
export function patchTargetsOf(input) {
  return patchEntriesOf(input).map((entry) => entry.path);
}

/** The files the patch text of one tool input writes: patchTargetsOf without the Delete File ones, which remove a file and write none. */
export function patchWrittenTargetsOf(input) {
  return patchEntriesOf(input).filter((entry) => entry.header !== DELETE_HEADER).map((entry) => entry.path);
}

const writerRoots = new Map();

/** The directory a patch or text tool resolves its relative paths against: the Git top-level of CLAUDE_PROJECT_DIR (Claude Code sets it
 * for hooks), else of cwd; cwd itself outside a Git checkout. Cached per directory. */
export function patchWriterRoot(cwd) {
  const base = process.env.CLAUDE_PROJECT_DIR || cwd;
  if (writerRoots.has(base)) return writerRoots.get(base);
  let root = base;
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: base,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();
    if (top !== '') root = top;
  } catch {
    // Not a Git checkout: the writer falls back to its working directory, as the hook cwd does.
  }
  writerRoots.set(base, root);
  return root;
}

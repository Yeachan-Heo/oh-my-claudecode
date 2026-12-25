/**
 * Shared helpers for the output and the file paths of the tools: a byte cap for tool text, a path check for tools
 * that read or write project files, and the untrusted frame for text that comes from outside.
 */

import { realpathSync } from 'fs';
import { isAbsolute, relative, resolve, sep } from 'path';
import { wrapUntrustedCliResponse } from '../agents/prompt-helpers.js';
import { isToolPathRestricted } from '../lib/security-config.js';
import { toolProjectRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';

// The closing marker of the untrusted frame (wrapUntrustedCliResponse), and the form that replaces it inside the text.
// They have the same length, so escaping never makes the frame longer than the cap allowed.
export const CLI_END = '--- END UNTRUSTED CLI RESPONSE ---';
export const CLI_END_ESCAPED = '--- END UNTRUSTED CLI RESPONSE ~~~';

/** The line that says how many bytes were cut. */
const cutNote = (cut: number): string => `\n[${cut} bytes cut]`;

/**
 * Cut `text` to at most `maxBytes` UTF-8 bytes (the note included). A cut text ends with one line that says how many
 * bytes were cut. `dropped` counts the bytes a collector cut before `text` reached here: they count as cut too, so a text
 * that fits is still noted when `dropped` is not 0. A cut never splits a UTF-8 sequence.
 */
export function capToolText(text: string, maxBytes: number, dropped = 0): string {
  if (!Number.isInteger(maxBytes) || maxBytes < 64) {
    throw new RangeError(`maxBytes must be an integer of at least 64, got ${maxBytes}`);
  }
  const bytes = Buffer.from(text, 'utf8');
  if (dropped === 0 && bytes.length <= maxBytes) return text;
  const total = bytes.length + dropped;
  // The note is sized for the largest cut (the whole output), so the result never exceeds maxBytes.
  let keep = Math.min(bytes.length, maxBytes - Buffer.byteLength(cutNote(total)));
  // A continuation byte (10xxxxxx) at the cut means a sequence would be split: keep the sequence out.
  while (keep > 0 && (bytes[keep] & 0xc0) === 0x80) keep--;
  return bytes.subarray(0, keep).toString('utf8') + cutNote(total - keep);
}

/**
 * The real path of a file that a tool reads or writes. With `insideProject` the file must lie under the real path of
 * the project root (a symlink that points outside it is refused). Without it, the check runs only when tool paths
 * are restricted (security.restrictToolPaths), the same rule as validateToolPath.
 * @throws Error when the path is outside the project, or does not exist.
 */
export function resolveToolFile(path: string, options: { insideProject: boolean; workingDirectory?: string }): string {
  // A relative path of a bound session is relative to its project, the root its sandbox runs in; unbound, to the process directory.
  const bound = options.workingDirectory === undefined ? null : toolProjectRoot(options.workingDirectory);
  const resolved = bound === null ? resolve(path) : resolve(bound, path);
  if (!options.insideProject && !isToolPathRestricted()) return resolved;
  // Unbound, the project is the host's trusted root through the imported validateWorkingDirectory.
  const root = realpathSync(bound ?? validateWorkingDirectory());
  const real = realpathSync(resolved);
  const rel = relative(root, real);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path is outside the project root: ${path}`);
  }
  return real;
}

/**
 * Frame text that comes from outside (a file, a network reply, another CLI) as untrusted data. A closing marker inside
 * the text is changed first, so the frame has one end. Cap the text first (capToolText), counting the frame overhead
 * in the limit.
 */
export function frameUntrusted(text: string, meta: { tool: string; source: string }): string {
  return wrapUntrustedCliResponse(text.split(CLI_END).join(CLI_END_ESCAPED), meta);
}

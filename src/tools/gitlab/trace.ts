/**
 * Job traces for gitlab_view: the tail of a long trace is shown, and the whole redacted trace is kept in a private file
 * under the project's .omc/artifacts directory.
 */

import { createHash } from 'crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { projectOmcRoot, validateWorkingDirectory } from '../../lib/worktree-paths.js';
import type { GitlabTarget } from './glab.js';

const cutNote = (cut: number): string => `[${cut} bytes cut from the start]\n`;

/** The last `maxBytes` UTF-8 bytes of `text`, with a line that says how many bytes were cut from its start. */
export function keepTail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  // The note is sized for the largest cut, so the result never exceeds maxBytes.
  let start = bytes.length - (maxBytes - Buffer.byteLength(cutNote(bytes.length)));
  // A continuation byte (10xxxxxx) at the cut means a sequence would be split: the sequence is cut out too.
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return cutNote(start) + bytes.subarray(start).toString('utf8');
}

/** Stores a trace (already redacted by the caller) in .omc/artifacts/gitlab, mode 0600; returns its path from the project root. */
export function saveJobTrace(target: GitlabTarget, jobId: number, trace: string): string {
  const root = validateWorkingDirectory();
  const dir = join(projectOmcRoot(root), 'artifacts', 'gitlab');
  const name = `${createHash('sha256').update(`${target.host}|${target.project}|${jobId}`).digest('hex').slice(0, 32)}.log`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name);
  writeFileSync(file, trace, { mode: 0o600 });
  chmodSync(file, 0o600);
  return relative(root, file);
}

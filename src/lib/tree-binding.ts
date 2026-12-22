/**
 * Identity of the working tree: the HEAD commit and a digest of the uncommitted content.
 *
 * Two values are read, both bounded by one budget: `git rev-parse HEAD`, and a SHA-256 over the
 * binary diff against HEAD plus the path and content digest of every untracked file. `.omc/` is
 * left out, as the state and ledger files live there. Outside git both values are null; past the
 * budget or on a git failure the dirty hash is null.
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TreeBinding {
  head: string | null;
  dirtyHash: string | null;
}

/** Budget of one binding read, in ms. */
export const TREE_BINDING_BUDGET_MS = 1200;

const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const EXCLUDE_OMC = ':(exclude).omc';

function git(cwd: string, args: string[], timeoutMs: number): Buffer | null {
  if (timeoutMs <= 0) return null;
  try {
    return execFileSync('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
    });
  } catch {
    return null;
  }
}

/**
 * Reads the tree binding of `cwd` within `budgetMs`. Never throws.
 */
export function currentTreeBinding(cwd: string, budgetMs: number): TreeBinding {
  const deadline = Date.now() + budgetMs;
  const remaining = (): number => deadline - Date.now();

  const headOut = git(cwd, ['rev-parse', 'HEAD'], remaining());
  const head = headOut === null ? null : headOut.toString('utf8').trim();
  if (!head) return { head: null, dirtyHash: null };

  const diff = git(cwd, ['diff', '--no-ext-diff', '--binary', 'HEAD', '--', '.', EXCLUDE_OMC], remaining());
  if (diff === null) return { head, dirtyHash: null };

  const untrackedOut = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.', EXCLUDE_OMC], remaining());
  if (untrackedOut === null) return { head, dirtyHash: null };

  const untracked = untrackedOut.toString('utf8').split('\0').filter(Boolean).sort();
  const hash = createHash('sha256');
  hash.update(diff);
  for (const path of untracked) {
    if (remaining() <= 0) return { head, dirtyHash: null };
    let content: Buffer;
    try {
      content = readFileSync(join(cwd, path));
    } catch {
      return { head, dirtyHash: null };
    }
    hash.update(`\0${path}\0${createHash('sha256').update(content).digest('hex')}\n`);
  }
  return { head, dirtyHash: hash.digest('hex') };
}

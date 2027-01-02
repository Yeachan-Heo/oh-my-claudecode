// Whether a commit is what a rebase makes of another one, judged by applying the change again.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { changedPaths } from './undone-change.js';

const MAX_BUFFER = 256 * 1024 * 1024;

function git(cwd: string, ...args: string[]): Buffer {
  return execFileSync('git', args, { cwd, stdio: 'pipe', windowsHide: true, maxBuffer: MAX_BUFFER });
}

/** The content after changing `onto` as `base` was changed to `changed`; undefined for a conflict or binary content. */
function applyChange(repoRoot: string, onto: string, base: string, changed: string): Buffer | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'omc-rebase-copy-'));
  try {
    for (const [name, sha] of [['onto', onto], ['base', base], ['changed', changed]] as const) {
      writeFileSync(join(dir, name), git(repoRoot, 'cat-file', 'blob', sha));
    }
    try {
      return git(dir, 'merge-file', '-p', 'onto', 'base', 'changed');
    } catch (err) {
      // The status is the number of conflicts, or 255 for content it cannot merge.
      if (typeof (err as { status?: unknown }).status === 'number') return undefined;
      throw err;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Whether applying the change of `original` to the parent of `copy` gives exactly `copy`. Equal patches do not show that:
 * a patch has no reliable place, so the same edit of another, identical block has an equal one. A copy that Git can
 * make only with a conflict, a rename or a merge driver is not recognized.
 */
export function isReplayOf(repoRoot: string, original: string, copy: string): boolean {
  const wanted = changedPaths(repoRoot, `${original}^`, original);
  const found = changedPaths(repoRoot, `${copy}^`, copy);
  if (wanted.size !== found.size) return false;
  return Array.from(wanted).every(([path, { from, to }]) => {
    const own = found.get(path);
    if (!own || own.to.mode !== (from.mode === to.mode ? own.from.mode : to.mode)) return false;
    if (own.from.sha === from.sha) return own.to.sha === to.sha;
    if (![from, to, own.from, own.to].every(({ mode }) => mode.startsWith('100'))) return false;
    return applyChange(repoRoot, own.from.sha, from.sha, to.sha)?.equals(git(repoRoot, 'cat-file', 'blob', own.to.sha)) === true;
  });
}

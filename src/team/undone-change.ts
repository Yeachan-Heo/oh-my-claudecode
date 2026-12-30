// Whether a leader has undone a change, judged from file contents: a copy of the change in its history may have been reverted.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_BUFFER = 256 * 1024 * 1024;

interface Side { mode: string; sha: string }

function git(cwd: string, ...args: string[]): Buffer {
  return execFileSync('git', args, { cwd, stdio: 'pipe', windowsHide: true, maxBuffer: MAX_BUFFER });
}

/** Paths that differ between two commits, each with its old and new side. Renames are a removal and an addition. */
function changedPaths(repoRoot: string, from: string, to: string): Map<string, { from: Side; to: Side }> {
  const fields = git(
    repoRoot, 'diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', from, to,
  ).toString('utf-8').split('\0');
  const changes = new Map<string, { from: Side; to: Side }>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [fromMode, toMode, fromSha, toSha] = fields[i]!.slice(1).split(' ');
    changes.set(fields[i + 1]!, { from: { mode: fromMode!, sha: fromSha! }, to: { mode: toMode!, sha: toSha! } });
  }
  return changes;
}

/** Whether a text merge of the change into the leader's file succeeds and alters it. A conflict or binary content does not. */
function mergeAlters(repoRoot: string, leader: string, base: string, changed: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'omc-undone-'));
  try {
    const ours = git(repoRoot, 'cat-file', 'blob', leader);
    writeFileSync(join(dir, 'ours'), ours);
    writeFileSync(join(dir, 'base'), git(repoRoot, 'cat-file', 'blob', base));
    writeFileSync(join(dir, 'theirs'), git(repoRoot, 'cat-file', 'blob', changed));
    try {
      return !git(dir, 'merge-file', '-p', 'ours', 'base', 'theirs').equals(ours);
    } catch (err) {
      // The status is the number of conflicts, or 255 for content it cannot merge.
      if (typeof (err as { status?: unknown }).status === 'number') return false;
      throw err;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * True when merging the change `base..commit` again would put something back into the leader without a conflict.
 * A file the leader edited at the same lines conflicts in the real merge too, so it cannot come back unnoticed.
 */
export function leaderUndid(repoRoot: string, base: string, commit: string, leaderSha: string): boolean {
  const missing = changedPaths(repoRoot, leaderSha, commit);
  for (const [path, change] of changedPaths(repoRoot, base, commit)) {
    const leader = missing.get(path)?.from;
    if (!leader) continue;
    if (leader.mode === change.from.mode && (leader.sha === change.from.sha || change.to.mode !== change.from.mode
      && change.to.mode !== '000000')) return true;
    const regular = [change.from, change.to, leader].every((side) => side.mode.startsWith('100'));
    if (regular && mergeAlters(repoRoot, leader.sha, change.from.sha, change.to.sha)) return true;
  }
  return false;
}

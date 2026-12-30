// Whether a leader already has every change of a commit it dropped.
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

/** Git's built-in text merge of three blobs, which reads no attributes. Undefined on a conflict or binary content. */
function mergeText(repoRoot: string, ours: Buffer, base: string, theirs: string): Buffer | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'omc-restored-'));
  try {
    writeFileSync(join(dir, 'ours'), ours);
    writeFileSync(join(dir, 'base'), git(repoRoot, 'cat-file', 'blob', base));
    writeFileSync(join(dir, 'theirs'), git(repoRoot, 'cat-file', 'blob', theirs));
    try {
      return git(dir, 'merge-file', '-p', 'ours', 'base', 'theirs');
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
 * True when merging `droppedSha` again would change nothing in the leader, judged from the file contents alone. The real
 * merge can use other attributes, merge drivers and settings than the leader checkout, so none of them may count here.
 * A file the leader changed at the same lines, renamed or removed counts as not restored.
 */
export function leaderHasChangesOf(repoRoot: string, droppedSha: string, bases: string[], leaderSha: string): boolean {
  if (bases.length === 0) return false;
  const missing = changedPaths(repoRoot, leaderSha, droppedSha);
  return bases.every((base) => {
    for (const [path, change] of changedPaths(repoRoot, base, droppedSha)) {
      const leader = missing.get(path)?.from;
      if (!leader) continue;
      const modes = [change.from.mode, change.to.mode, leader.mode];
      if (!modes.every((mode) => mode === modes[0] && mode.startsWith('100'))) return false;
      const ours = git(repoRoot, 'cat-file', 'blob', leader.sha);
      if (!mergeText(repoRoot, ours, change.from.sha, change.to.sha)?.equals(ours)) return false;
    }
    return true;
  });
}

/**
 * True when the leader tree still contains the change `commitSha` makes against its parent, judged from the file
 * contents alone. A copy that is only in the leader's history because it was reverted or overwritten does not count.
 */
export function leaderHasCommitChanges(repoRoot: string, commitSha: string, leaderSha: string): boolean {
  const line = git(repoRoot, 'rev-list', '--parents', '-n', '1', commitSha).toString('utf-8').trim();
  const parents = line.split(/\s+/).slice(1);
  // Root and merge commits are not proven restored by a single parent diff; callers keep holding for them.
  if (parents.length !== 1) return false;
  return leaderHasChangesOf(repoRoot, commitSha, parents, leaderSha);
}

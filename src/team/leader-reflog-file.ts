// Tells whether Git has rewritten the reflog file of the leader branch. Git appends new entries to the file, but replaces it when it
// expires entries. A publication and the reset that undid it can then both be gone, and the entries that are left show no gap.
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';

/** Stands for a file that could not be identified: nothing shows later that it is still the same one. */
const UNKNOWN_FILE = 'unknown:0';

/** Stands for no file, for example with another ref storage format. A file made later can have been rewritten as well, so it does not match. */
export const NO_FILE = 'none';

/** Identifies the reflog file. A failed read is not the same as no file: it gives an identity that no file matches. */
export function leaderReflogFileId(repoRoot: string, leaderBranch: string): string {
  try {
    const path = execFileSync('git', ['rev-parse', '--git-path', `logs/refs/heads/${leaderBranch}`], {
      cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true,
    }).replace(/\r?\n$/, '');
    const { ino, birthtimeNs } = statSync(resolve(repoRoot, path), { bigint: true, throwIfNoEntry: false }) ?? {};
    return ino === undefined ? NO_FILE : `${ino}:${birthtimeNs}`;
  } catch {
    return UNKNOWN_FILE;
  }
}

/**
 * Whether the reflog is still the file that `saved` identifies. The inode of a deleted file can be used again, so only the creation
 * time proves it. Without one the answer is no. A file system that reports the time of the last change instead gives no proof either.
 */
export function isSameReflogFile(saved: string, current: string | undefined): boolean {
  return saved === current && !/:0*$/.test(saved);
}

/** Whether Git makes a reflog for a branch that has none when the branch moves. */
function logsNewBranches(repoRoot: string): boolean {
  const ask = (...args: string[]): string => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true }).trim();
  try {
    const setting = ask('config', '--get', 'core.logAllRefUpdates').toLowerCase();
    return setting === 'always' || ask('config', '--type=bool', '--get', 'core.logAllRefUpdates') === 'true';
  } catch (err) {
    // Without the setting, Git does so in every repository with a worktree.
    return (err as { status?: number }).status === 1 && ask('rev-parse', '--is-bare-repository') === 'false';
  }
}

/**
 * Whether the leader can have moved since `saved` without a trace in its reflog. A file that is still missing shows that the leader did not
 * move, because Git would have made one, but not where Git keeps no reflogs.
 */
export function canHideUpdates(repoRoot: string, leaderBranch: string, saved: string): boolean {
  return !isSameReflogFile(saved, leaderReflogFileId(repoRoot, leaderBranch)) || (saved === NO_FILE && !logsNewBranches(repoRoot));
}

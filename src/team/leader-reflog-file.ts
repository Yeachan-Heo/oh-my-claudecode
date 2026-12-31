// Tells whether Git has rewritten the reflog file of the leader branch. Git appends new entries to the file, but replaces it when it
// expires entries. A publication and the reset that undid it can then both be gone, and the entries that are left show no gap.
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';

/** Identifies the reflog file, or undefined when there is none, for example with another ref storage format. */
export function leaderReflogFileId(repoRoot: string, leaderBranch: string): string | undefined {
  try {
    const path = execFileSync('git', ['rev-parse', '--git-path', `logs/refs/heads/${leaderBranch}`], {
      cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true,
    }).replace(/\r?\n$/, '');
    const { ino, birthtimeNs, ctimeNs } = statSync(resolve(repoRoot, path), { bigint: true });
    // A file system without creation times reports none, or the time of the last change.
    return `${ino}:${birthtimeNs > 0n && birthtimeNs !== ctimeNs ? birthtimeNs : ''}`;
  } catch {
    return undefined;
  }
}

/** Whether the reflog is still the file that `saved` identifies. The inode of a deleted file can be used again, so its creation time counts too. */
export function isSameReflogFile(saved: string, current: string | undefined): boolean {
  if (current === undefined) return false;
  const [inode, created] = saved.split(':');
  const [currentInode, currentCreated] = current.split(':');
  return inode === currentInode && (!created || !currentCreated || created === currentCreated);
}

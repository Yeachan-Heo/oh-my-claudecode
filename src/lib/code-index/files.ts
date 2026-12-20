/**
 * The files of the code index: the tracked and untracked files of the git repository that git does not ignore, up to
 * 1 MB each. Reads only the names and the stat of each file; the content is read when a file is parsed.
 */

import { execFileSync } from 'child_process';
import { realpathSync, statSync } from 'fs';
import { join, sep } from 'path';

export const CODE_INDEX_MAX_BYTES = 1024 * 1024;

export interface ListedFile {
  /** Posix path relative to the repository root. */
  path: string;
  size: number;
  mtimeMs: number;
}

/** The indexable files of the repository at root, sorted by path. Throws when root is not a git repository. */
export function listCodeFiles(root: string): ListedFile[] {
  const output = execFileSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const files: ListedFile[] = [];
  const realRoot = realpathSync(root);
  for (const path of output.split('\0')) {
    if (path === '' || path.startsWith('.omc/')) continue;
    let stats;
    try {
      // A symlink counts only when its target stays inside the repository: the content of the target is read later.
      const target = realpathSync(join(root, path));
      if (!target.startsWith(realRoot + sep)) continue;
      stats = statSync(target);
    } catch {
      // Listed but deleted in the working tree, or a link that does not resolve.
      continue;
    }
    if (!stats.isFile() || stats.size > CODE_INDEX_MAX_BYTES) continue;
    files.push({ path, size: stats.size, mtimeMs: stats.mtimeMs });
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

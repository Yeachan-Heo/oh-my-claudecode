// Files of the owner-goals store under .omc/owner-goals/ of the project: the git common root of the working directory (the main checkout for
// a worktree, so worktrees of one repo share the store), or the working directory itself outside git.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

// The git common root of a working directory: the main checkout for a worktree, the repository itself otherwise. Null outside git.
export function projectRootOf(cwd) {
  if (!cwd) return null;
  const result = spawnSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf-8' });
  if (result.status !== 0) return null;
  const common = resolve(cwd, result.stdout.trim());
  return realpathSync(basename(common) === '.git' ? dirname(common) : common);
}

export const storeDir = (cwd = process.cwd()) => resolve(projectRootOf(cwd) ?? cwd, '.omc', 'owner-goals');

// Writes through a temporary file, so a reader never sees half of a file.
export function writeAtomic(file, text) {
  mkdirSync(resolve(file, '..'), { recursive: true });
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, file);
}

export function readJsonIfExists(file, fallback) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : fallback;
}

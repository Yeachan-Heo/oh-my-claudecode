// Files of the owner-goals store under .omc/owner-goals/ of the project: the git common root of the working directory (the main checkout for
// a worktree, so worktrees of one repo share the store), or the working directory itself outside git.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

// The git common root of a working directory: the main checkout for a worktree, the repository itself otherwise. Null outside git.
export function projectRootOf(cwd) {
  if (!cwd) return null;
  const result = spawnSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf-8' });
  if (result.status !== 0) return null;
  const common = resolve(cwd, result.stdout.trim());
  return realpathSync(basename(common) === '.git' ? dirname(common) : common);
}

export const storeDir = (cwd = process.cwd()) => resolve(projectRootOf(cwd) ?? cwd, '.omc', 'owner-goals');

// Adds the files the script writes into the output folder to the checkout's local exclude file when git would otherwise track them. The
// entries are the files themselves (`/docs/timeline.md`), so the rest of the folder stays under git's control. The owner-goals store
// (.omc/owner-goals) is excluded as a whole when the output folder sits inside it, because the store holds the quotes too. A folder outside
// the checkout, or the checkout itself, gets no entry. Reports to stderr.
export function keepOutOfGit(out, files) {
  const git = (args) => spawnSync('git', ['-C', out, ...args], { encoding: 'utf-8' });
  if (git(['rev-parse', '--is-inside-work-tree']).status !== 0) return;
  if (git(['check-ignore', '-q', '.']).status === 0) return;
  const top = realpathSync(git(['rev-parse', '--show-toplevel']).stdout.trim());
  const inside = relative(top, realpathSync(out)).split(sep).join('/');
  if (inside === '' || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) return;
  const entries = /^\.omc\/owner-goals(\/|$)/.test(inside) ? ['/.omc/owner-goals/'] : files.map((name) => `/${inside}/${name}`);
  const exclude = resolve(out, git(['rev-parse', '--git-path', 'info/exclude']).stdout.trim());
  const present = existsSync(exclude) ? readFileSync(exclude, 'utf-8').split('\n') : [];
  const missing = entries.filter((entry) => !present.includes(entry));
  if (missing.length === 0) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `\n${missing.join('\n')}\n`);
  process.stderr.write(`added ${missing.join(' ')} to ${exclude} so the prompts stay out of git\n`);
}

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

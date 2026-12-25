// Files of the owner-goals store under .omc/owner-goals/ of the project: the git common root of the working directory (the main checkout for
// a worktree, so worktrees of one repo share the store; a repository with a separate git directory is the exception, see SKILL.md), the
// working tree of a submodule, or the working directory itself outside git.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const STORE_EXCLUDE = '/.omc/owner-goals/';

function gitIn(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf-8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

// The nearest directory that exists, from cwd upwards: a removed worktree still belongs to the repository its folder sat in.
function existingDirOf(cwd) {
  let dir = resolve(cwd);
  while (!existsSync(dir)) {
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return dir;
}

// The first entry of git worktree list is the main working tree, or the bare repository itself; null when that entry is bare.
function mainWorktreeOf(dir) {
  const [main = ''] = (gitIn(dir, ['worktree', 'list', '--porcelain']) ?? '').split('\n\n');
  const lines = main.split('\n');
  if (lines.includes('bare')) return null;
  const path = lines.find((line) => line.startsWith('worktree '));
  return path === undefined ? null : path.slice('worktree '.length);
}

// The git root of a working directory: the main checkout for a worktree, the working tree of a submodule (its git directory is not named
// .git), the main working tree otherwise, or the bare repository itself. Null outside git.
export function projectRootOf(cwd) {
  if (!cwd) return null;
  const dir = existingDirOf(cwd);
  if (dir === null) return null;
  const common = gitIn(dir, ['rev-parse', '--git-common-dir']);
  if (common === null) return null;
  const commonDir = resolve(dir, common);
  if (basename(commonDir) === '.git') return realpathSync(dirname(commonDir));
  // Outside a submodule a bare repository is its own root, and a linked worktree shares the store of the main working tree. The main checkout
  // falls through to its top level even when its git directory lies apart. Git worktree list names that directory as the main worktree, so a
  // linked worktree of such a repository keeps its store there, apart from the main checkout (SKILL.md, Limits).
  if (gitIn(dir, ['rev-parse', '--show-superproject-working-tree']) === '') {
    if (gitIn(dir, ['rev-parse', '--is-bare-repository']) === 'true') return realpathSync(commonDir);
    // --path-format needs git 2.31: the git directory is resolved here, relative to the directory git ran in, as git printed it.
    const gitDir = gitIn(dir, ['rev-parse', '--git-dir']);
    if (gitDir !== null && realpathSync(resolve(dir, gitDir)) !== realpathSync(commonDir)) return realpathSync(mainWorktreeOf(dir) ?? commonDir);
  }
  const top = gitIn(dir, ['rev-parse', '--show-toplevel']);
  return top === null ? null : realpathSync(top);
}

// The project root the store belongs to: the git root, or the working directory itself outside git.
export const rootOf = (cwd = process.cwd()) => projectRootOf(cwd) ?? resolve(cwd);

// Adds the store to the local exclude file of the checkout once, so git never tracks quotes or titles. Outside git there is no such file.
function keepOutOfGit(root) {
  const exclude = gitIn(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (exclude === null) return;
  const file = resolve(root, exclude);
  if (existsSync(file) && readFileSync(file, 'utf-8').split('\n').some((line) => line.trim() === STORE_EXCLUDE)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `\n${STORE_EXCLUDE}\n`);
}

// The store folder of a working directory. Every caller reads or writes the store through this function, so the folder is kept out of git
// on each access, including the first one.
export function storeDir(cwd = process.cwd()) {
  const root = rootOf(cwd);
  keepOutOfGit(root);
  return resolve(root, '.omc', 'owner-goals');
}

// Adds the files the script writes into the output folder to the checkout's local exclude file when git would otherwise track them. The
// entries are the files themselves (`/docs/timeline.md`), so the rest of the folder stays under git's control. The owner-goals store
// (.omc/owner-goals) is excluded as a whole when the output folder sits inside it, because the store holds the quotes too. A folder outside
// the checkout, or the checkout itself, gets no entry. Reports to stderr.
export function keepFilesOutOfGit(out, files) {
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

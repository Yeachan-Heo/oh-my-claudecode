import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve } from 'node:path';

export interface WorktreeRemovalSafetyOptions {
  candidatePath: string;
  expectedRoots: string[];
  mainRepoRoots?: string[];
  requireExisting?: boolean;
}

export interface WorktreeRemovalSafetyResult {
  resolvedPath: string;
  matchedRoot: string;
}

function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function assertSafeBoundary(path: string, label: string): string {
  const trimmed = path.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label}_empty`);
  }
  if (trimmed.includes('\0')) {
    throw new Error(`${label}_contains_nul`);
  }

  const resolved = realpathOrResolve(trimmed);
  const root = parse(resolved).root;
  const home = realpathOrResolve(homedir());
  if (resolved === root) {
    throw new Error(`${label}_is_filesystem_root:${resolved}`);
  }
  if (resolved === home) {
    throw new Error(`${label}_is_home_directory:${resolved}`);
  }
  return resolved;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

const GIT_TIMEOUT_MS = 15_000;
/** Variables that point git at another repository; a hook may export them. */
const GIT_REPOSITORY_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'];

/** Stdout of one git call in `dir`, or null when git fails or does not finish in time. */
function gitStdout(dir: string, args: string[]): string | null {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_REPOSITORY_VARS) delete env[key];
  const run = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', dir, ...args], {
    env,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return run.status === 0 && !run.error ? run.stdout : null;
}

type PathState = 'missing' | 'directory' | 'other' | 'unreadable';

function pathState(path: string): PathState {
  try {
    return lstatSync(path).isDirectory() ? 'directory' : 'other';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/**
 * Why git cannot remove the copy at `copy` because of its submodules, or null when nothing blocks it.
 *
 * Blocks when the copy has a `modules` directory, when a submodule is checked out, when a submodule path is not an
 * empty directory (git worktree remove deletes whatever is there, even when git status does not show it), or when any
 * of this cannot be read. A submodule path that does not exist, or is an empty directory, does not block.
 */
export function submoduleBlocker(copy: string): string | null {
  const modules = gitStdout(copy, ['rev-parse', '--git-path', 'modules']);
  if (modules === null) return `git could not read the submodules of ${copy}; check this copy by hand`;
  const modulesDir = resolve(copy, modules.replace(/\r?\n$/, ''));
  const modulesState = pathState(modulesDir);
  if (modulesState === 'unreadable') return `could not read ${modulesDir}; check this copy by hand`;
  if (modulesState === 'directory') return `git keeps submodule data in ${modulesDir}; git cannot remove this copy`;

  const status = gitStdout(copy, ['submodule', 'status']);
  if (status === null) return `git submodule status failed in ${copy}; check this copy by hand`;
  for (const line of status.split('\n')) {
    if (line === '') continue;
    // The first character is the status: '-' uninitialized, a space or '+' or 'U' when checked out. Then comes the sha.
    const body = line.slice(1);
    const space = body.indexOf(' ');
    if (space < 0) return `git submodule status printed an unreadable line in ${copy}; check this copy by hand`;
    const rest = body.slice(space + 1);
    // A name that is not valid UTF-8 comes back with U+FFFD in its place, so its path cannot be checked: it blocks.
    if (rest.includes('\uFFFD')) return `submodule path in ${copy} is not valid UTF-8; check this copy by hand`;
    if (!line.startsWith('-')) {
      // A checked-out submodule may end with " (describe)"; that suffix is not part of the path.
      const checkedOut = resolve(copy, rest.replace(/ \([^()]*\)$/, ''));
      return `submodule ${checkedOut} is checked out; git cannot remove this copy`;
    }
    const dir = resolve(copy, rest);
    const state = pathState(dir);
    if (state === 'missing') continue;
    if (state === 'unreadable') return `could not read submodule path ${dir}; check it by hand`;
    if (state === 'other') return `submodule path ${dir} is not an empty directory; git would delete what is there`;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return `could not read submodule directory ${dir}; check it by hand`;
    }
    if (entries.length > 0) return `submodule directory ${dir} is not empty; git would delete its files`;
  }
  return null;
}

/**
 * Validate that a destructive cleanup target is a concrete worktree-like child
 * under one of the OMC-owned worktree roots. This is intentionally small and
 * path-focused: callers still own git/dirty-state checks, while this helper
 * fails closed for path confusion, symlinks, main repositories, and root/home
 * accidents before any recursive removal can run.
 */
export function validateWorktreeRemovalTarget(
  options: WorktreeRemovalSafetyOptions,
): WorktreeRemovalSafetyResult {
  const { candidatePath, expectedRoots, mainRepoRoots = [], requireExisting = true } = options;
  if (expectedRoots.length === 0) {
    throw new Error('expected_worktree_roots_empty');
  }

  const rawCandidate = candidatePath.trim();
  if (rawCandidate.length === 0) {
    throw new Error('worktree_path_empty');
  }
  if (rawCandidate.includes('\0')) {
    throw new Error('worktree_path_contains_nul');
  }
  if (rawCandidate === '.' || rawCandidate === '..' || rawCandidate === '~') {
    throw new Error(`worktree_path_suspicious:${rawCandidate}`);
  }

  const lexicalPath = resolve(rawCandidate);
  if (!existsSync(lexicalPath)) {
    if (requireExisting) {
      throw new Error(`worktree_path_missing:${lexicalPath}`);
    }
  } else {
    const stat = lstatSync(lexicalPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`worktree_path_is_symlink:${lexicalPath}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`worktree_path_not_directory:${lexicalPath}`);
    }
  }

  const resolvedPath = assertSafeBoundary(candidatePath, 'worktree_path');

  const matchedRoot = expectedRoots
    .map(root => assertSafeBoundary(root, 'worktree_root'))
    .find(root => isInside(root, resolvedPath));

  if (!matchedRoot) {
    throw new Error(`worktree_path_outside_expected_roots:${resolvedPath}`);
  }

  for (const repoRoot of mainRepoRoots) {
    if (repoRoot.trim().length === 0) continue;
    const resolvedRepoRoot = realpathOrResolve(repoRoot);
    if (resolvedPath === resolvedRepoRoot) {
      throw new Error(`worktree_path_is_main_repo:${resolvedPath}`);
    }
  }

  if (existsSync(join(resolvedPath, '.git'))) {
    const gitStat = lstatSync(join(resolvedPath, '.git'));
    if (gitStat.isDirectory()) {
      throw new Error(`worktree_path_is_main_repo:${resolvedPath}`);
    }
  }

  return { resolvedPath, matchedRoot };
}

/**
 * A path as one shell word, so that a printed command can be pasted as it is. Windows gets double quotes, which both
 * PowerShell and cmd read as one argument; POSIX shells get single quotes.
 */
export function shellQuote(path: string): string {
  if (process.platform === 'win32') return `"${path}"`;
  return `'${path.replace(/'/g, "'\\''")}'`;
}

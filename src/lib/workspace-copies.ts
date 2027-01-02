/**
 * Task folders with one git worktree per repository of a multi-repo workspace.
 *
 * Every copy of a task folder is created in one call: the folder comes out whole
 * or not at all. A failed call removes only what it created itself.
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { sameCanonicalPath } from './worktree-paths.js';

export interface WorkspaceRepo {
  name: string;
  repoRoot: string;
}

export interface WorkspaceCopy {
  name: string;
  repoRoot: string;
  path: string;
  branch: string | null;
  baseCommit: string;
}

export interface WorkspaceCopyPlan extends WorkspaceRepo {
  baseCommit: string;
  branch: string | null;
}

/**
 * `code` is the text before the first colon of the message. `leftovers` lists the paths
 * and refs that a failed rollback could not remove.
 */
export class WorkspaceCopyError extends Error {
  code: string;
  leftovers: string[];

  constructor(code: string, message: string, leftovers: string[] = []) {
    super(message);
    this.name = 'WorkspaceCopyError';
    this.code = code;
    this.leftovers = leftovers;
  }
}

function fail(code: string, detail: string, leftovers: string[] = []): WorkspaceCopyError {
  const suffix = leftovers.length > 0 ? ` (not removed: ${leftovers.join(', ')})` : '';
  return new WorkspaceCopyError(code, `${code}: ${detail}${suffix}`, leftovers);
}

/**
 * The process environment without the variables that point git at another repository, index or object store.
 * A git hook exports them for its own checkout, and they would redirect every command here.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) {
    delete env[key];
  }
  return env;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

/** git's own error text: its stderr when it wrote any, otherwise the error message. */
function gitErrorText(err: unknown): string {
  const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
  if (stderr) return stderr;
  return err instanceof Error ? err.message : String(err);
}

/** Runs git and returns null on success, or git's error text on failure. */
function tryGit(cwd: string, args: string[]): string | null {
  try {
    git(cwd, args);
    return null;
  } catch (err) {
    return gitErrorText(err);
  }
}

function branchExists(repoRoot: string, branch: string): boolean {
  return tryGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) === null;
}

/**
 * Reads the `repos` list of a workspace marker: folder names under `workspaceRoot`.
 * Each must be a git repository whose top level is that folder and whose HEAD has a commit.
 */
export function resolveWorkspaceRepos(workspaceRoot: string, names: unknown): WorkspaceRepo[] {
  if (!Array.isArray(names) || names.length === 0 || !names.every((name) => typeof name === 'string' && name.trim() !== '')) {
    throw fail('workspace_repos_invalid', '"repos" must be a list of folder names');
  }
  const repos: WorkspaceRepo[] = [];
  const seen = new Set<string>();
  for (const entry of names as string[]) {
    const repo = resolveWorkspaceRepo(workspaceRoot, entry);
    const key = repo.name.toLowerCase();
    if (seen.has(key)) throw fail('workspace_repo_duplicate', repo.name);
    seen.add(key);
    repos.push(repo);
  }
  return repos;
}

function resolveWorkspaceRepo(workspaceRoot: string, entry: string): WorkspaceRepo {
  const name = basename(resolve(workspaceRoot, entry));
  if (isAbsolute(entry) || entry.split(/[\\/]/).includes('..')) {
    throw fail('workspace_repo_outside', name);
  }
  let repoRoot: string;
  try {
    repoRoot = realpathSync(resolve(workspaceRoot, entry));
  } catch {
    throw fail('workspace_repo_not_git', name);
  }
  const inside = relative(realpathSync(workspaceRoot), repoRoot);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw fail('workspace_repo_outside', name);
  }
  if (!isGitRepoRoot(repoRoot)) throw fail('workspace_repo_not_git', name);
  return { name, repoRoot };
}

function isGitRepoRoot(dir: string): boolean {
  try {
    if (!sameCanonicalPath(git(dir, ['rev-parse', '--show-toplevel']), dir)) return false;
    git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a folder with one copy per planned repository, each on its planned branch or detached.
 * Everything is checked before anything is created. When a copy fails, the copies made by this
 * call are removed again, and so is the folder if this call created it.
 */
export function createWorkspaceCopies(
  folder: string,
  plans: WorkspaceCopyPlan[],
  onChecked?: (copies: WorkspaceCopy[]) => void,
): WorkspaceCopy[] {
  // Relative paths are resolved once: git runs in each repository, while existsSync runs in process.cwd().
  const root = resolve(folder);
  const copies = checkWorkspaceCopyPlans(root, plans);
  onChecked?.(copies);

  // mkdirSync returns the first directory it created, or undefined when root already existed.
  const createdFolder = mkdirSync(root, { recursive: true }) !== undefined;
  const made: Claim[] = [];
  for (const copy of copies) {
    const claim: Claim = { copy, pathMade: false, branchMade: false };
    const error = addCopy(claim);
    if (error === null) {
      made.push(claim);
      continue;
    }
    const leftovers: string[] = [];
    for (const undo of [claim, ...[...made].reverse()]) rollbackCopy(undo, leftovers);
    if (createdFolder) removeFolder(root, leftovers);
    throw fail('workspace_copy_failed', `${copy.name}: ${error}`, leftovers);
  }
  return copies;
}

function checkWorkspaceCopyPlans(folder: string, plans: WorkspaceCopyPlan[]): WorkspaceCopy[] {
  const seen = new Set<string>();
  return plans.map((plan) => {
    const { name, repoRoot, baseCommit, branch } = plan;
    if (name === '' || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw fail('workspace_repo_outside', name);
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw fail('workspace_repo_duplicate', name);
    seen.add(key);
    const path = join(folder, name);
    if (existsSync(path)) throw fail('workspace_copy_exists', name);
    // A folder deleted by hand leaves its worktree registered; git refuses such a path, so reject it before anything is created.
    if (isRegisteredWorktree(repoRoot, path)) {
      throw fail('workspace_copy_registered', `${name}: ${path} is still registered as a worktree; run "git worktree prune" in ${repoRoot}`);
    }
    if (branch !== null) checkBranch(repoRoot, name, branch);
    return { name, repoRoot, path, branch, baseCommit };
  });
}

function checkBranch(repoRoot: string, name: string, branch: string): void {
  let formatted: string;
  try {
    formatted = git(repoRoot, ['check-ref-format', '--branch', branch]);
  } catch {
    throw fail('workspace_branch_invalid', branch);
  }
  if (formatted !== branch) throw fail('workspace_branch_invalid', branch);
  if (branchExists(repoRoot, branch)) throw fail('workspace_branch_exists', `${branch} in ${name}`);
}

/** What one call made for a copy. Only these are removed on rollback; anything else is left alone. */
interface Claim {
  copy: WorkspaceCopy;
  pathMade: boolean;
  branchMade: boolean;
}

/**
 * Creates the path and the branch of one copy, recording in `claim` what this call made.
 * Returns git's error text, or null on success.
 */
function addCopy(claim: Claim): string | null {
  const { copy } = claim;
  // mkdir without recursion fails if the path exists, so the path is claimed atomically.
  try {
    mkdirSync(copy.path);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EEXIST'
      ? 'path appeared after the check'
      : (err instanceof Error ? err.message : String(err));
  }
  claim.pathMade = true;

  if (copy.branch !== null) {
    // A zero old value makes update-ref create the branch only if it is absent, in one step.
    const absent = '0'.repeat(copy.baseCommit.length);
    const error = tryGit(copy.repoRoot, ['update-ref', `refs/heads/${copy.branch}`, copy.baseCommit, absent]);
    if (error !== null) return error;
    claim.branchMade = true;
  }

  const args = copy.branch === null
    ? ['worktree', 'add', '--detach', '--', copy.path, copy.baseCommit]
    : ['worktree', 'add', '--', copy.path, copy.branch];
  return tryGit(copy.repoRoot, args);
}

/**
 * Removes what `claim` made. The branch goes only while it still points at the base commit,
 * and never while a kept worktree has it checked out. Whatever stays is added to `leftovers`.
 */
function rollbackCopy(claim: Claim, leftovers: string[]): void {
  const { copy } = claim;
  const pathKept = claim.pathMade && removeOwnPath(copy, leftovers);
  if (!claim.branchMade || copy.branch === null) return;
  const ref = `refs/heads/${copy.branch}`;
  if (pathKept) {
    leftovers.push(`${ref} in ${copy.name}`);
    return;
  }
  if (tryGit(copy.repoRoot, ['update-ref', '-d', ref, copy.baseCommit]) === null) return;
  if (branchExists(copy.repoRoot, copy.branch)) leftovers.push(`${ref} in ${copy.name}`);
}

/** Removes a path this call created: its worktree if git registered it, then the folder. Returns true if it stays. */
function removeOwnPath(copy: WorkspaceCopy, leftovers: string[]): boolean {
  try {
    if (isRegisteredWorktree(copy.repoRoot, copy.path)) {
      tryGit(copy.repoRoot, ['worktree', 'remove', '--force', '--', copy.path]);
      if (isRegisteredWorktree(copy.repoRoot, copy.path)) {
        leftovers.push(copy.path);
        return true;
      }
    }
  } catch {
    // git cannot list the worktrees, so the registration is unknown: keep the path rather than delete a registered worktree.
    leftovers.push(copy.path);
    return true;
  }
  try {
    rmSync(copy.path, { recursive: true, force: true });
  } catch {
    // Reported below as a leftover if it is still there.
  }
  if (existsSync(copy.path)) {
    leftovers.push(copy.path);
    return true;
  }
  return false;
}

/** Removes the folder only if this call created it and it is empty. */
function removeFolder(folder: string, leftovers: string[]): void {
  try {
    rmdirSync(folder);
  } catch {
    if (existsSync(folder)) leftovers.push(folder);
  }
}

/**
 * Reports whether git still lists `path` as a worktree of `repoRoot`. Throws when git cannot list the worktrees,
 * with git's error text, so no caller treats an unknown registration as a known one.
 */
function isRegisteredWorktree(repoRoot: string, path: string): boolean {
  let listing: string;
  try {
    listing = git(repoRoot, ['worktree', 'list', '--porcelain']);
  } catch (err) {
    throw fail('workspace_worktree_list_failed', `${repoRoot}: ${gitErrorText(err)}`);
  }
  return listing
    .split('\n')
    .some((line) => line.startsWith('worktree ') && samePath(line.slice('worktree '.length), path));
}

/**
 * Compares two paths through their real paths. sameCanonicalPath is not used here: it returns false for a path
 * that does not exist, and a deleted task folder is exactly the registered path that must still match.
 */
function samePath(left: string, right: string): boolean {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Real path of an existing path, or of a missing one resolved through its nearest existing ancestor,
 * so /var and /private/var compare equal.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const tail: string[] = [];
  let existing = absolute;
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...tail);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return absolute;
      tail.unshift(basename(existing));
      existing = parent;
    }
  }
}

/**
 * Entries of `folder` that are not in `allowed`. A `.claude` folder that is empty or holds only
 * `settings.local.json` is not reported.
 */
export function strayFolderEntries(folder: string, allowed: readonly string[]): string[] {
  const known = new Set(allowed);
  return readdirSync(folder)
    .filter((entry) => !known.has(entry) && !(entry === '.claude' && isOnlyLocalSettings(join(folder, entry))))
    .sort();
}

function isOnlyLocalSettings(dir: string): boolean {
  try {
    return readdirSync(dir).every((entry) => entry === 'settings.local.json');
  } catch {
    return false;
  }
}

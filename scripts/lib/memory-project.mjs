/**
 * The memory project of a directory: which checkout's memory the directory writes to, and the identity that names its
 * per-checkout state. One rule for the TypeScript resolver (src/lib/memory-location.ts) and the standalone scripts, so both
 * name the same project. Synchronous; it imports only node built-ins and regular-file.mjs.
 *
 * Outside git a directory is its own project. Inside a repository the project is the main checkout of the repository (for a
 * linked worktree, its main worktree; for a submodule, its place in the main worktree of its outermost superproject), or the
 * workspace root when the caller passes one. A bare repository, or a container whose .git names one, is its own project. A
 * home directory or a filesystem root is never a project. When git is absent or refuses the repository's owner, a directory
 * holding a .git directory is still the project, with identity '.'; a .git file is then refused, and any other git failure
 * is refused as transient. A search for a repository climbs no further than git does: it never enters a directory listed in
 * GIT_CEILING_DIRECTORIES, though it always searches the directory it starts from.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readRegularFile } from './regular-file.mjs';

// The limit on every git call that decides a memory project. The TypeScript resolver and the scripts use the same limit.
const GIT_TIMEOUT_MS = 5000;
// Submodule nesting is bounded; a longer chain is a loop or a broken repository.
const MAX_SUPERPROJECT_DEPTH = 32;

/** Realpath of a path that exists, or the resolved path otherwise. */
function canonicalOf(path) {
  try {
    return realpathSync.native(resolve(path));
  } catch {
    return resolve(path);
  }
}

/** True for the home directory and for a filesystem root. */
export function isHomeOrFilesystemRoot(path) {
  const real = canonicalOf(path);
  return real === canonicalOf(homedir()) || dirname(real) === real;
}

/**
 * A git call run in `cwd`: `{ out }` with its stdout, or `{ failure }`: `absent` when the program is not installed, `dubious`
 * when git refuses the owner of the repository, `other` for every other failure, the timeout included.
 */
function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) return { failure: result.error.code === 'ENOENT' ? 'absent' : 'other' };
  if (result.status === 0) return { out: result.stdout };
  return { failure: /dubious ownership/i.test(result.stderr ?? '') ? 'dubious' : 'other' };
}

/** The trimmed stdout of a git call, or null when it fails. */
function gitText(cwd, args) {
  const result = git(cwd, args);
  return 'out' in result ? result.out.trim() : null;
}

function refusal(reason, transient) {
  return { ok: false, reason, transient };
}

/** A refusal caused by a failed git call. Absence and a refused owner give the same answer every time, so they are not transient. */
function gitRefusal(failure, reason) {
  return refusal(reason, failure === 'other');
}

/** The value of `compute` for `key`, asked once per `memo`: one memoryProjectOf call asks git about each checkout once. */
function once(memo, key, compute) {
  if (!memo.has(key)) memo.set(key, compute());
  return memo.get(key);
}

/** The absolute, canonical directories of GIT_CEILING_DIRECTORIES: a search for a repository never climbs into them. */
function ceilingDirectories() {
  const value = process.env.GIT_CEILING_DIRECTORIES ?? '';
  return new Set(value.split(delimiter).filter((entry) => isAbsolute(entry)).map(canonicalOf));
}

/** The directory a repository search climbs to from `dir`, or null when it stops: at a filesystem root or at a ceiling. */
function searchParentOf(dir, ceilings) {
  const parent = dirname(dir);
  return parent === dir || ceilings.has(parent) ? null : parent;
}

/** True when a `.git` entry, or a bare repository's HEAD and objects, lies in `dir` or above it, within the search of git. */
function repositoryAbove(dir) {
  const ceilings = ceilingDirectories();
  for (let cursor = dir; cursor !== null; cursor = searchParentOf(cursor, ceilings)) {
    if (existsSync(join(cursor, '.git')) || (existsSync(join(cursor, 'HEAD')) && existsSync(join(cursor, 'objects')))) return true;
  }
  return false;
}

/** The nearest directory, `dir` or above it within the search of git, that holds a `.git` entry; null when there is none. */
function nearestGitEntryOf(dir) {
  const ceilings = ceilingDirectories();
  for (let cursor = dir; cursor !== null; cursor = searchParentOf(cursor, ceilings)) {
    if (existsSync(join(cursor, '.git'))) return cursor;
  }
  return null;
}

/** The git directory a `.git` file names, canonical, when it exists; null otherwise. A linked worktree's administrative directory names its `.git` back. */
function backPointerOf(gitPath) {
  try {
    return canonicalOf(resolve(gitPath, readRegularFile(join(gitPath, 'gitdir')).trim()));
  } catch {
    return null;
  }
}

function isBareDir(gitDir, cwd) {
  return gitText(cwd, ['--git-dir', gitDir, 'rev-parse', '--is-bare-repository']) === 'true';
}

/**
 * The main checkout of a linked worktree's repository: core.worktree of the common directory, or the directory above it when the
 * common directory is named `.git`. It counts only when git run there resolves its git directory to the common directory, so
 * a --separate-git-dir repository without core.worktree has none. Null otherwise.
 */
function mainCheckoutOf(commonPath, anchor) {
  const configured = gitText(anchor, ['--git-dir', commonPath, 'config', '--get', 'core.worktree']);
  const candidate = configured ? resolve(commonPath, configured) : basename(commonPath) === '.git' ? dirname(commonPath) : null;
  if (candidate === null || !existsSync(candidate)) return null;
  const main = canonicalOf(candidate);
  const gitDir = gitText(main, ['rev-parse', '--git-dir']);
  return gitDir && canonicalOf(resolve(main, gitDir)) === commonPath ? main : null;
}

/** The outermost superproject working tree of a checkout (canonical), or null for a checkout that is not a submodule. */
function superprojectOf(checkout, memo) {
  return once(memo, `superproject:${checkout}`, () => {
    let anchor = null;
    let cwd = checkout;
    for (let depth = 0; depth < MAX_SUPERPROJECT_DEPTH; depth++) {
      const result = git(cwd, ['rev-parse', '--show-superproject-working-tree']);
      if ('failure' in result) return result;
      const root = result.out.trim();
      if (root === '') break;
      anchor = canonicalOf(root);
      cwd = anchor;
    }
    return { root: anchor };
  });
}

/**
 * The git directories of the checkout at `dir`, and its top level; or the failure of git. A bare repository has no top level. The
 * facts are kept for the top level as well: a checkout's top level has the same git directories.
 */
function factsOf(dir, memo) {
  return once(memo, `facts:${dir}`, () => {
    const head = git(dir, ['rev-parse', '--is-bare-repository', '--git-dir', '--git-common-dir']);
    if ('failure' in head) return head;
    const [isBare, gitDir, commonDir] = head.out.split(/\r?\n/);
    const gitPath = canonicalOf(resolve(dir, gitDir));
    const commonPath = canonicalOf(resolve(dir, commonDir));
    if (isBare === 'true') return { bare: true, gitPath, commonPath, top: null };
    const top = git(dir, ['rev-parse', '--show-toplevel']);
    if ('failure' in top) return top;
    const facts = { bare: false, gitPath, commonPath, top: canonicalOf(top.out.trim()) };
    memo.set(`facts:${facts.top}`, facts);
    return facts;
  });
}

/** The project at `root`, or the directory itself when `root` is a home directory or a filesystem root (not a project then). */
function rootAt(root, dir, facts) {
  return isHomeOrFilesystemRoot(root)
    ? { ok: true, root: dir, folder: true, facts: null }
    : { ok: true, root, folder: false, facts };
}

/**
 * The project root of a checkout whose memory is shared with the main worktree of its superproject. A submodule maps to the same
 * path inside the main worktree of its superproject, and that checkout must be initialized there (it has a .git entry).
 */
function submoduleProjectOf(checkout, superproject, memo) {
  const shared = sharedRootOf(superproject, memo);
  if (!shared.ok) return shared;
  const mapped = canonicalOf(join(shared.root, relative(superproject, checkout)));
  if (!existsSync(join(mapped, '.git'))) {
    return refusal('submodule checkout is missing or not initialized in the main worktree of its superproject', false);
  }
  return { ok: true, root: mapped };
}

/**
 * The root that holds the memory of an anchor. A main worktree stands for itself, and a repository whose git directory is its
 * main worktree's `.git` (or a bare repository) belongs to the directory above it. A submodule belongs to its place in the main
 * worktree of its superproject. A linked worktree belongs to its main worktree, and only when its `.git` and the worktree's
 * administrative directory name each other; otherwise it is refused with the reason.
 */
function sharedRootOf(anchor, memo) {
  return once(memo, `shared:${anchor}`, () => sharedRootUncached(anchor, memo));
}

function sharedRootUncached(anchor, memo) {
  const dotGit = join(anchor, '.git');
  // A linked worktree and a submodule have a .git file; a main worktree has a .git directory and needs no git call.
  if (statSync(dotGit, { throwIfNoEntry: false })?.isFile() !== true) return { ok: true, root: anchor };
  const facts = factsOf(anchor, memo);
  if ('failure' in facts) return gitRefusal(facts.failure, 'belongs to a git repository that cannot be read');
  const { gitPath, commonPath } = facts;
  if (gitPath === commonPath) {
    // A checkout whose git directory is its own: a submodule (its git directory sits in the superproject's .git), or a checkout
    // that stands for itself, such as a main worktree with a --separate-git-dir repository.
    const superproject = superprojectOf(anchor, memo);
    if ('failure' in superproject) return gitRefusal(superproject.failure, 'belongs to a git repository that cannot be read');
    if (superproject.root !== null) return submoduleProjectOf(anchor, superproject.root, memo);
    return { ok: true, root: isBareDir(commonPath, anchor) ? commonPath : anchor };
  }

  // A linked worktree: its administrative directory must name this .git back.
  if (backPointerOf(gitPath) !== canonicalOf(dotGit)) {
    return refusal('the git directory of this linked worktree does not name it back', false);
  }
  if (isBareDir(commonPath, anchor)) return { ok: true, root: commonPath };
  const main = mainCheckoutOf(commonPath, anchor);
  return main === null ? refusal('core.worktree does not name the main worktree', false) : { ok: true, root: main };
}

/** The project root of a directory, without its identity: the directory itself as a folder when it is in no project. */
function locateRoot(dir, workspace, memo) {
  if (!repositoryAbove(dir)) {
    return workspace === null ? { ok: true, root: dir, folder: true, facts: null } : rootAt(workspace, dir, null);
  }
  const facts = factsOf(dir, memo);
  if ('failure' in facts) {
    return facts.failure === 'other' ? refusal('git cannot read the repository', true) : withoutGit(dir, workspace);
  }
  if (facts.bare && workspace === null) return rootAt(facts.commonPath, dir, null);
  const shared = sharedRootOf(workspace ?? facts.top, memo);
  return shared.ok ? rootAt(shared.root, dir, facts) : shared;
}

/**
 * The root when git is absent or refuses the owner: the workspace, or the directory holding a .git directory, is the project.
 * A .git file there cannot be read without git, so it is refused.
 */
function withoutGit(dir, workspace) {
  const holder = workspace ?? nearestGitEntryOf(dir);
  if (holder === null) return refusal('git cannot read the repository', false);
  if (statSync(join(holder, '.git'), { throwIfNoEntry: false })?.isFile() === true) {
    return refusal('git cannot read the repository', false);
  }
  return rootAt(holder, dir, null);
}

/**
 * The identity of a checkout: its git directory relative to the common directory, which does not change when the checkout
 * moves. `.` for the main worktree, `worktrees/<name>` for a linked worktree. A submodule takes the identity of its outermost
 * superproject. A checkout other than the project root's own is prefixed with its main worktree's path from that root, as
 * `a:.`. A checkout outside the project root has no prefix, since a path with `..` must not name a directory outside the state.
 */
function identityOf(facts, located, workspace, memo) {
  if (facts.top === null) return { ok: true, identity: '.' };
  const superproject = superprojectOf(facts.top, memo);
  if ('failure' in superproject) return gitRefusal(superproject.failure, 'git cannot name the superproject');
  const owner = superproject.root ?? facts.top;
  const owned = owner === facts.top ? facts : factsOf(owner, memo);
  if ('failure' in owned) return gitRefusal(owned.failure, 'git cannot read the repository');
  const main = sharedRootOf(owner, memo);
  if (!main.ok) return main;
  // The checkout's own root, as locateRoot found it, unless the owner is a superproject with a root of its own.
  const memory = owner === facts.top ? located : locateRoot(owner, workspace, memo);
  if (!memory.ok) return memory;
  const gitIdentity = relative(owned.commonPath, owned.gitPath).split(sep).join('/') || '.';
  const prefix = relative(memory.root, main.root).split(sep).join('/');
  if (prefix === '' || prefix === '..' || prefix.startsWith('../') || isAbsolute(prefix)) return { ok: true, identity: gitIdentity };
  return { ok: true, identity: `${prefix}:${gitIdentity}` };
}

/**
 * The memory project of a directory. `workspaceRoot` is the safe workspace root of the caller, or null. The directory is canonical
 * (realpath) first; a missing directory, a file, a home directory or a filesystem root is refused. Each git answer is asked once per
 * call, and the root and the facts located for the directory are reused for its identity.
 */
export function memoryProjectOf(directory, workspaceRoot) {
  let dir;
  try {
    dir = realpathSync.native(resolve(directory));
  } catch {
    return { state: 'refused', reason: `${directory}: cannot be read`, transient: false };
  }
  if (!statSync(dir).isDirectory()) return { state: 'refused', reason: `${directory}: not a directory`, transient: false };
  if (isHomeOrFilesystemRoot(dir)) {
    return { state: 'refused', reason: `${directory}: a home directory or a filesystem root, not a project`, transient: false };
  }
  const workspace = workspaceRoot === null ? null : canonicalOf(workspaceRoot);
  const memo = new Map();
  const located = locateRoot(dir, workspace, memo);
  if (!located.ok) return { state: 'refused', reason: `${directory}: ${located.reason}`, transient: located.transient };
  if (located.folder) return { state: 'folder', root: located.root, identity: '.' };
  const identity = located.facts === null ? { ok: true, identity: '.' } : identityOf(located.facts, located, workspace, memo);
  if (!identity.ok) return { state: 'refused', reason: `${directory}: ${identity.reason}`, transient: identity.transient };
  return { state: 'project', root: located.root, identity: identity.identity };
}

/** The common git directory of the checkout at `directory`, absolute, or null when git cannot say. */
export function gitCommonDirOf(directory) {
  const dir = resolve(directory);
  const commonDir = gitText(dir, ['rev-parse', '--git-common-dir']);
  return commonDir ? resolve(dir, commonDir) : null;
}

// Turn commits (OMC_AUTO_COMMIT=1). Plain git, no model: the user's own dirty tracked files are saved in a commit of their own
// before the agent's first write of a turn, and at Stop the files the turn changed are committed with trailers. The commits
// run the user's git hooks (nothing is passed as --no-verify). A failed commit leaves the files as they were, staged or not;
// nothing retries it. During a merge, rebase, cherry-pick or revert, or with unmerged paths, nothing is committed.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import secretFileName from '../provider/lib/secret-file-name.cjs';
import { hardenWindowsExeSearch } from './windows-search.mjs';

hardenWindowsExeSearch();

const GIT = { maxBuffer: 64 * 1024 * 1024, timeout: 30_000, windowsHide: true, encoding: 'utf8' };
// The turn commit runs the user's git hooks, which can take a while. All git calls of the Stop path share this budget.
// The Stop hook has 10 s (hooks/hooks.json); run.cjs kills it at 9.5 s on POSIX and 8.5 s on Windows, and the Windows start
// takes about 600 ms. The budget, the index restore (RESTORE_TIMEOUT_MS) and that start must fit 8.5 s:
// 5000 + 2000 + 600 = 7600 ms, so the failure cleanup and the notice still run inside the hook.
export const COMMIT_TIMEOUT_MS = 5_000;
export const RESTORE_TIMEOUT_MS = 2_000;
const OMC_STATE_EXCLUDE = ':(exclude,glob)**/.omc/**';
const MID_OPERATION = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];
// Files HEAD does not know that look like credentials are never committed by the turn; they stay dirty for the user.
const CREDENTIAL_NAME = secretFileName.AUTO_COMMIT;
const SUBJECT_CHARS = 60;
export const SAVE_SUBJECT = 'chore(omc): save uncommitted changes';

function git(cwd, args, input, timeout = GIT.timeout) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { ...GIT, timeout, cwd, input });
}

/** Timeout for the next git call: what is left of the Stop budget, never more than the default. */
function timeFor(budget) {
  return budget ? Math.max(1, Math.min(GIT.timeout, budget.deadline - Date.now())) : GIT.timeout;
}

/** Toplevel of the repository of a directory, or null outside git. */
export function repoRoot(cwd, budget) {
  try {
    return git(cwd, ['rev-parse', '--show-toplevel'], undefined, timeFor(budget)).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Status entries (tracked and untracked, excluding .omc state): { code, path }, paths relative to the toplevel. Renames are off, so a
 * rename is a deletion and an addition, and each rule below works on the two names alone. A submodule added to the index is an
 * addition in the status, so the entries are kept whole here; fileEntries drops the directories.
 */
function statusEntries(root, budget) {
  const raw = git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--', '.', OMC_STATE_EXCLUDE], undefined, timeFor(budget));
  return raw
    .split('\0')
    .filter((field) => field)
    .map((field) => ({ code: field.slice(0, 2), path: field.slice(3) }));
}

/** The entries that are files: a directory in the status (a nested repository, an untracked directory, a submodule) is no file a turn can commit. */
function fileEntries(root, entries) {
  return entries.filter((entry) => !entry.path.endsWith('/') && lstatSync(join(root, entry.path), { throwIfNoEntry: false })?.isDirectory() !== true);
}

/** The file entries of the status: see statusEntries and fileEntries. */
function dirtyEntries(root, budget) {
  return fileEntries(root, statusEntries(root, budget));
}

/** The entries a turn can commit: a file added to the index and deleted from the worktree (AD) has no HEAD entry, and its index entry is the user's. */
function turnEntries(entries) {
  return entries.filter((entry) => entry.code !== 'AD');
}

/**
 * A path HEAD does not know: untracked (`??`) or added to the index (`A `, `AM`, ` A` from `git add -N`, or `AD`). An unmerged path HEAD
 * has (`AA`, `AU`) is not one: HEAD holds its "ours" side.
 */
function unknownToHead(entry) {
  return entry.code === '??' || (entry.code.includes('A') && entry.code !== 'AA' && entry.code !== 'AU');
}

/** True during a merge, rebase, cherry-pick or revert, or when a path is unmerged: the index is the user's then. */
function indexIsBusy(root, entries, budget) {
  const gitDir = resolve(root, git(root, ['rev-parse', '--git-dir'], undefined, timeFor(budget)).trim());
  if (MID_OPERATION.some((name) => existsSync(join(gitDir, name)))) return true;
  return entries.some((entry) => entry.code.includes('U') || entry.code === 'AA' || entry.code === 'DD');
}

/**
 * path -> state of each worktree path: its blob hash, the target of a symlink, 'dir' for a directory, or 'deleted' when it is
 * gone. One `hash-object` process hashes most regular files; it reads one path per line, so a path with a line break, a path that
 * starts with a quote and a path that ends with a carriage return are hashed alone, because git reads those lines with its own unquoting
 * and line-ending handling.
 */
function worktreeStates(root, paths, budget) {
  const states = new Map();
  const files = [];
  for (const path of paths) {
    const stats = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (!stats) states.set(path, 'deleted');
    else if (stats.isDirectory()) states.set(path, 'dir');
    else if (stats.isSymbolicLink()) states.set(path, `link:${readlinkSync(join(root, path))}`);
    else files.push(path);
  }
  const lines = files.filter((path) => !path.includes('\n') && !path.startsWith('"') && !path.endsWith('\r'));
  if (lines.length > 0) {
    const hashes = git(root, ['hash-object', '--stdin-paths'], `${lines.join('\n')}\n`, timeFor(budget)).trim().split('\n');
    lines.forEach((path, index) => states.set(path, hashes[index]));
  }
  for (const path of files) {
    if (!states.has(path)) states.set(path, git(root, ['hash-object', '--', path], undefined, timeFor(budget)).trim());
  }
  return states;
}

/** Blob hash of a path in HEAD, or null when HEAD has no such file. */
function headBlob(root, path, budget) {
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', `HEAD:${path}`], undefined, timeFor(budget)).trim() || null;
  } catch {
    return null;
  }
}

/** The commit HEAD points to, or null when there is none. A read that fails (timeout, git error) throws. */
function headOf(root, budget) {
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], undefined, timeFor(budget)).trim() || null;
  } catch (error) {
    // With --quiet, git exits 1 alone when HEAD names no commit.
    if (error.status === 1) return null;
    throw error;
  }
}

/**
 * path -> state for every dirty path now; taken at the start of a turn. A path HEAD does not know (see unknownToHead) is the user's
 * file and is recorded as 'untracked', whatever other entry the same path has, so the order of the entries does not matter.
 */
export function dirtySnapshot(cwd) {
  const root = repoRoot(cwd);
  if (!root) return {};
  // An untracked path is only looked up by name at Stop, so it is recorded without a hash. That includes AD (added to the index,
  // deleted from disk): the user's file, which the turn commit does not take, whatever the agent later does with it.
  const entries = dirtyEntries(root);
  const untracked = new Set(entries.filter(unknownToHead).map((entry) => entry.path));
  const states = worktreeStates(root, entries.filter((entry) => !untracked.has(entry.path)).map((entry) => entry.path));
  return Object.fromEntries(entries.map((entry) => [entry.path, untracked.has(entry.path) ? 'untracked' : states.get(entry.path)]));
}

function commitMessage(subject, paths, trailers = []) {
  const lines = [subject, '', ...paths.map((path) => `- ${path}`)];
  if (trailers.length > 0) lines.push('', ...trailers);
  return `${lines.join('\n')}\n`;
}

/** True when the path was untracked at the start of the turn: the user's file, which the turn does not commit. */
function untrackedAtStart(startDirty, path) {
  return Object.hasOwn(startDirty, path) && startDirty[path] === 'untracked';
}

/** Pathspecs that match these exact names only: a name with * or [ is not a pattern. */
function literal(paths) {
  return paths.map((path) => `:(literal)${path}`);
}

/** Run fn with the commit message in a file, because `git commit` then reads its pathspecs from stdin. */
function withMessageFile(message, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'omc-commit-'));
  try {
    const file = join(dir, 'MESSAGE');
    writeFileSync(file, message);
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Stage exactly these paths and commit only them; returns false when the staged change is empty. */
function commitPaths(root, paths, message, budget) {
  // A path gone from the worktree can only be staged as a removal: `git add` refuses a pathspec that matches nothing.
  // The pathspecs go to git on stdin (`git add`, `git rm` and `git commit` all read them), so no argument list grows with the number of files.
  const present = paths.filter((path) => lstatSync(join(root, path), { throwIfNoEntry: false }) !== undefined);
  const gone = paths.filter((path) => !present.includes(path));
  if (present.length > 0) git(root, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], literal(present).join('\0'), timeFor(budget));
  if (gone.length > 0) git(root, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], literal(gone).join('\0'), timeFor(budget));
  const staged = git(root, ['diff', '--cached', '--name-only', '--no-renames', '-z'], undefined, timeFor(budget)).split('\0');
  if (!paths.some((path) => staged.includes(path))) return false;
  withMessageFile(message, (file) =>
    git(root, ['commit', '-q', '-o', '-F', file, '--pathspec-from-file=-', '--pathspec-file-nul'], literal(paths).join('\0'), timeFor(budget)));
  return true;
}

/** The index as a tree, taken before staging, so a refused commit puts the user's staged state back. */
function saveIndex(root, budget) {
  return git(root, ['write-tree'], undefined, timeFor(budget)).trim();
}

/** Put the index back as it was before staging. The working files are not touched. */
function restoreIndex(root, tree, budget = { deadline: Date.now() + RESTORE_TIMEOUT_MS }) {
  try {
    git(root, ['read-tree', tree], undefined, timeFor(budget));
  } catch {
    // The index could not be written (for example a lock held by a hook process): the staged paths stay staged.
  }
}

/**
 * Paths of the save commit: the paths HEAD knows, modified or deleted. Left as the user has them: a path with an untracked entry (`??`,
 * which includes a `D ` of a tracked file whose name a new untracked file took), an addition (see unknownToHead), and, while the status
 * holds any addition, a deletion, because it may be the old name of a rename whose new name is that addition. Such a rename stays in
 * the index and on disk, and the turn commit does not touch it either.
 */
function savedPaths(entries, status) {
  const untracked = new Set(status.filter((entry) => entry.code === '??').map((entry) => entry.path));
  const anyAddition = status.some((entry) => entry.code.includes('A'));
  return entries
    .filter((entry) => !untracked.has(entry.path) && !unknownToHead(entry) && !(anyAddition && entry.code.includes('D')))
    .map((entry) => entry.path);
}

/**
 * Save the user's dirty tracked files in a commit of their own, before the agent's first write of the turn.
 * Returns { saved, failed }.
 */
export function saveDirtyTracked(cwd) {
  const root = repoRoot(cwd);
  if (!root) return { saved: false, failed: false };
  const status = statusEntries(root);
  const entries = fileEntries(root, status);
  if (indexIsBusy(root, entries)) return { saved: false, failed: false };
  const paths = savedPaths(entries, status);
  if (paths.length === 0) return { saved: false, failed: false };
  let index = null;
  try {
    index = saveIndex(root);
    return { saved: commitPaths(root, paths, commitMessage(SAVE_SUBJECT, paths)), failed: false };
  } catch {
    if (index) restoreIndex(root, index);
    return { saved: false, failed: true };
  }
}

/**
 * The paths of the turn that are new by their status and whose name looks like a credential; notInHead has the last word. A path that was there at the start of the
 * turn is the user's own. One recorded as 'deleted' was not there: the turn made it again.
 */
function credentialsOf(entries, startDirty) {
  return entries
    .filter((entry) => unknownToHead(entry) && CREDENTIAL_NAME.test(basename(entry.path)))
    .map((entry) => entry.path)
    .filter((path) => !Object.hasOwn(startDirty, path) || startDirty[path] === 'deleted');
}

/**
 * Commit the files the turn changed: dirty files whose state differs from the state at the start of the turn (or from
 * HEAD, for files that were clean then), and untracked files that did not exist at the start. Returns { committed, failed }.
 * `budgetMs` bounds all git calls of the call together. The paths that the commit leaves out for their name are added to `leftOut`.
 */
export function commitTurnChanges(cwd, { sessionId, turn, prompt, startDirty, budgetMs = COMMIT_TIMEOUT_MS, leftOut = [] }) {
  const budget = { deadline: Date.now() + budgetMs };
  const changed = [];
  let root;
  try {
    root = repoRoot(cwd, budget);
    if (!root) return { committed: false, failed: false };
    const entries = turnEntries(dirtyEntries(root, budget));
    if (indexIsBusy(root, entries, budget)) return { committed: false, failed: false };
    leftOut.push(...credentialsOf(entries, startDirty));
    // A path untracked at the start of the turn stays the user's even after the agent's `git add -A` has staged it.
    const own = entries.filter((entry) => !untrackedAtStart(startDirty, entry.path));
    const states = worktreeStates(root, own.filter((entry) => entry.code !== '??').map((entry) => entry.path), budget);
    for (const entry of own) {
      // A file HEAD does not know is the turn's only when its name is no credential.
      if (unknownToHead(entry) && CREDENTIAL_NAME.test(basename(entry.path))) continue;
      if (entry.code === '??') {
        if (!Object.hasOwn(startDirty, entry.path)) changed.push(entry.path);
        continue;
      }
      const baseline = Object.hasOwn(startDirty, entry.path) ? startDirty[entry.path] : headBlob(root, entry.path, budget);
      if (states.get(entry.path) !== baseline) changed.push(entry.path);
    }
  } catch {
    // A git failure before staging (the budget spent on the status, an unreadable file) fails the turn commit; nothing is staged.
    return { committed: false, failed: true };
  }
  if (changed.length === 0) return { committed: false, failed: false };

  const summary = (prompt ?? '').slice(0, SUBJECT_CHARS).trim() || `turn ${turn}`;
  const message = commitMessage(`chore(omc): ${summary}`, changed, [`OMC-Session: ${sessionId}`, `OMC-Turn: ${turn}`]);
  let headBefore;
  try {
    headBefore = headOf(root, budget);
  } catch {
    // Nothing is staged yet, so a HEAD that cannot be read is a failed turn commit with nothing to clean up.
    return { committed: false, failed: true };
  }
  let index = null;
  try {
    index = saveIndex(root, budget);
    return { committed: commitPaths(root, changed, message, budget), failed: false };
  } catch {
    // Whether a commit landed before the failure (a hook killed after it) decides the cleanup: restoring the index after a
    // landed commit would undo the turn. A HEAD that cannot be read leaves that unknown, so nothing is restored.
    const restore = { deadline: Date.now() + RESTORE_TIMEOUT_MS };
    let headAfter;
    try {
      headAfter = headOf(root, restore);
    } catch {
      return { committed: false, failed: true };
    }
    const landed = headAfter !== headBefore;
    if (index && !landed) restoreIndex(root, index, restore);
    return { committed: landed, failed: !landed };
  }
}

/** The paths that commitTurnChanges would leave out for their name, for a turn whose commit is not tried. Empty when git fails. */
export function leftOutFiles(cwd, startDirty) {
  const budget = { deadline: Date.now() + COMMIT_TIMEOUT_MS };
  try {
    const root = repoRoot(cwd, budget);
    if (!root) return [];
    const entries = turnEntries(dirtyEntries(root, budget));
    return indexIsBusy(root, entries, budget) ? [] : credentialsOf(entries, startDirty);
  } catch {
    return [];
  }
}

/**
 * The paths that HEAD does not hold. HEAD can hold one of them: a git hook added it to the commit, or the turn removed it from the
 * index only. Empty when git gives no answer before the deadline, because no notice is better than a wrong one.
 */
export function notInHead(cwd, paths, deadline) {
  const budget = { deadline };
  const held = new Set();
  try {
    const root = Date.now() < deadline ? repoRoot(cwd, budget) : null;
    if (!root) return [];
    if (!headOf(root, budget)) return paths;
    // 100 paths per call keep the command line under the limit of Windows.
    for (let start = 0; start < paths.length; start += 100) {
      if (Date.now() >= deadline) return [];
      const args = ['--literal-pathspecs', 'ls-tree', '-z', '--name-only', 'HEAD', '--', ...paths.slice(start, start + 100)];
      for (const path of git(root, args, undefined, timeFor(budget)).split('\0')) held.add(path);
    }
  } catch {
    return [];
  }
  return paths.filter((path) => !held.has(path));
}

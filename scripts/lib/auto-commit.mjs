// Turn commits (OMC_AUTO_COMMIT=1). Plain git, no model: the user's own dirty tracked files are saved in a commit of their own
// before the agent's first write of a turn, and at Stop the files the turn changed are committed with trailers. The commits
// run the user's git hooks (nothing is passed as --no-verify). A failed commit leaves the files dirty; nothing retries it.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hardenWindowsExeSearch } from './windows-search.mjs';

hardenWindowsExeSearch();

const GIT = { maxBuffer: 64 * 1024 * 1024, timeout: 30_000, windowsHide: true, encoding: 'utf8' };
// The turn commit runs the user's git hooks, which can take a while. It must end before the Stop hook's own timeout
// (hooks/hooks.json, 10 s), so the failure cleanup (unstage) and the notice still run.
export const COMMIT_TIMEOUT_MS = 8_000;
const OMC_STATE_EXCLUDE = ':(exclude,glob)**/.omc/**';
const SUBJECT_CHARS = 60;
export const SAVE_SUBJECT = 'chore(omc): save uncommitted changes';

function git(cwd, args, input, timeout = GIT.timeout) {
  return execFileSync('git', args, { ...GIT, timeout, cwd, input });
}

/** Toplevel of the repository of a directory, or null outside git. */
function repoRoot(cwd) {
  try {
    return git(cwd, ['rev-parse', '--show-toplevel']).trim() || null;
  } catch {
    return null;
  }
}

/** Dirty entries (tracked and untracked, excluding .omc state): { code, path }, paths relative to the toplevel. */
function dirtyEntries(root) {
  const raw = git(root, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--', '.', OMC_STATE_EXCLUDE]);
  return raw.split('\0').filter(Boolean).map((field) => ({ code: field.slice(0, 2), path: field.slice(3) }));
}

/** Blob hash of the worktree file, or 'deleted' when it is gone. */
function worktreeState(root, path) {
  if (!existsSync(join(root, path))) return 'deleted';
  return git(root, ['hash-object', '--', path]).trim();
}

/** Blob hash of a path in HEAD, or null when HEAD has no such file. */
function headBlob(root, path) {
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', `HEAD:${path}`]).trim() || null;
  } catch {
    return null;
  }
}

/** path -> state for every dirty path now; taken at the start of a turn. */
export function dirtySnapshot(cwd) {
  const root = repoRoot(cwd);
  if (!root) return {};
  const snapshot = {};
  for (const entry of dirtyEntries(root)) snapshot[entry.path] = worktreeState(root, entry.path);
  return snapshot;
}

function commitMessage(subject, paths, trailers = []) {
  const lines = [subject, '', ...paths.map((path) => `- ${path}`)];
  if (trailers.length > 0) lines.push('', ...trailers);
  return `${lines.join('\n')}\n`;
}

/** Stage exactly these paths and commit only them; returns false when the staged change is empty. */
function commitPaths(root, paths, message) {
  git(root, ['add', '-A', '--', ...paths]);
  if (git(root, ['diff', '--cached', '--name-only', '--', ...paths]).trim() === '') return false;
  git(root, ['commit', '-q', '-o', '-F', '-', '--', ...paths], message, COMMIT_TIMEOUT_MS);
  return true;
}

/** Unstage paths after a refused commit, so the files stay as the working changes they were. */
function unstage(root, paths) {
  try {
    git(root, ['reset', '-q', '--', ...paths]);
  } catch {
    // Nothing staged for these paths, or no commit yet: the files keep their state.
  }
}

/**
 * Save the user's dirty tracked files in a commit of their own, before the agent's first write of the turn.
 * Returns { saved, failed }.
 */
export function saveDirtyTracked(cwd) {
  const root = repoRoot(cwd);
  if (!root) return { saved: false, failed: false };
  const paths = dirtyEntries(root).filter((entry) => entry.code !== '??').map((entry) => entry.path);
  if (paths.length === 0) return { saved: false, failed: false };
  try {
    return { saved: commitPaths(root, paths, commitMessage(SAVE_SUBJECT, paths)), failed: false };
  } catch {
    unstage(root, paths);
    return { saved: false, failed: true };
  }
}

/**
 * Commit the files the turn changed: dirty files whose state differs from the state at the start of the turn (or from
 * HEAD, for files that were clean then), and untracked files that did not exist at the start. Returns { committed, failed }.
 */
export function commitTurnChanges(cwd, { sessionId, turn, prompt, startDirty }) {
  const root = repoRoot(cwd);
  if (!root) return { committed: false, failed: false };
  const changed = [];
  for (const entry of dirtyEntries(root)) {
    if (entry.code === '??') {
      if (!Object.hasOwn(startDirty, entry.path)) changed.push(entry.path);
      continue;
    }
    const baseline = Object.hasOwn(startDirty, entry.path) ? startDirty[entry.path] : headBlob(root, entry.path);
    if (worktreeState(root, entry.path) !== baseline) changed.push(entry.path);
  }
  if (changed.length === 0) return { committed: false, failed: false };

  const summary = (prompt ?? '').slice(0, SUBJECT_CHARS).trim() || `turn ${turn}`;
  const message = commitMessage(`chore(omc): ${summary}`, changed, [`OMC-Session: ${sessionId}`, `OMC-Turn: ${turn}`]);
  try {
    return { committed: commitPaths(root, changed, message), failed: false };
  } catch {
    unstage(root, changed);
    return { committed: false, failed: true };
  }
}

/**
 * Merges a sandbox branch, or a linked worktree of this repository, back into the main working tree.
 *
 * The change is the source's difference from its base: the snapshot a sandbox branch was forked from, or the merge base
 * of the source's HEAD and the main HEAD for any other worktree. It is applied with `git apply --3way`, so a file the
 * main tree changed elsewhere still merges. The refusal check and the main-tree snapshot run before anything is written,
 * and the source worktree is never removed. The merged result is left unstaged, so the main index keeps its state.
 */

import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import {
  CLAUDE_WORKTREES,
  LOCAL_WORKTREE_HANDLE,
  canonicalPath,
  commonGitDir,
  createLocalWorktreeProvider,
  git,
  registryPathFor,
  repoToplevel,
} from './local-worktree.js';
import { readRegistry, type BranchRecord } from './registry.js';
import { SandboxError } from './spi.js';

/** Paths never merged: OMC's run state, the sandboxes, and the checkouts under .claude/worktrees. */
const NEVER_MERGED = [':(exclude).omc/state', ':(exclude).omc/sandboxes', `:(exclude)${CLAUDE_WORKTREES}`];

/** Paths per `git reset` call, so a long change list stays under the command-line limit on Windows. */
const RESET_BATCH = 50;

export type MergeOutcome = 'nothing' | 'merged' | 'conflict';

export interface MergeResult {
  readonly outcome: MergeOutcome;
  /** The source worktree, which is kept whatever the outcome. */
  readonly source: string;
  /** Every path the change touches. */
  readonly files: readonly string[];
  /** Paths left with conflict markers in the main tree; empty unless the outcome is `conflict`. */
  readonly conflicts: readonly string[];
  /** The snapshot of the main tree taken before the merge; absent when nothing was merged. */
  readonly snapshot_id?: string;
}

interface SourceCheckout {
  readonly location: string;
  readonly base: string;
}

/**
 * Resolves `source` to a checkout of the repository at `main` and to the base its change is measured from. A branch id
 * names a sandbox branch, whose base is the snapshot it was forked from. A path names a worktree: a sandbox branch's
 * path takes the same base, and any other worktree takes the merge base with the main HEAD.
 */
function resolveSource(main: string, cwd: string, source: string): SourceCheckout {
  const branches = readRegistry(registryPathFor(main)).branches;
  if (Object.hasOwn(branches, source)) {
    const branch = branches[source];
    if (!existsSync(branch.location)) {
      throw new SandboxError('merge_source_unknown', `branch ${source} has no checkout at ${branch.location}`);
    }
    return { location: branch.location, base: branch.snapshot_ref };
  }
  const path = resolve(cwd, source);
  if (!existsSync(path)) {
    throw new SandboxError('merge_source_unknown', `${source} is neither a sandbox branch id nor an existing path`);
  }
  let checkout: string;
  try {
    checkout = repoToplevel(path);
  } catch {
    throw new SandboxError('merge_source_unknown', `${source} is not a git worktree`);
  }
  if (canonicalPath(checkout) === canonicalPath(main)) {
    throw new SandboxError('merge_source_unknown', `${source} is the main working tree, which is the merge target`);
  }
  if (canonicalPath(commonGitDir(checkout)) !== canonicalPath(commonGitDir(main))) {
    throw new SandboxError('merge_source_unknown', `${source} is a worktree of another repository`);
  }
  const owned = Object.values(branches).find(
    (branch: BranchRecord) => canonicalPath(branch.location) === canonicalPath(checkout),
  );
  if (owned) return { location: checkout, base: owned.snapshot_ref };
  const mainHead = git(main, ['rev-parse', 'HEAD']);
  return { location: checkout, base: git(checkout, ['merge-base', 'HEAD', mainHead]) };
}

interface Diff {
  /** Every path the change touches, renames given as both the old and the new name. */
  readonly files: string[];
  readonly patch: string;
}

/**
 * The change of a checkout from `base`, uncommitted files included. A temporary index holds the base tree, then the
 * checkout's files, so the checkout's own index is not touched.
 */
function diffFromBase(checkout: string, base: string): Diff {
  const dir = mkdtempSync(join(tmpdir(), 'omc-merge-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
    git(checkout, ['read-tree', base], { env });
    git(checkout, ['add', '-A', '--', '.', ...NEVER_MERGED], { env });
    const raw = git(checkout, ['diff', '--cached', '--no-renames', '--raw', '-z', base], { env, raw: true });
    const files: string[] = [];
    const fields = raw.split('\0');
    // A raw record is a header (`:oldmode newmode oldsha newsha status`) followed by one path.
    for (let i = 0; i + 1 < fields.length && fields[i].startsWith(':'); i += 2) {
      const [oldMode, newMode] = fields[i].slice(1).split(' ');
      if (oldMode === '160000' || newMode === '160000') {
        throw new SandboxError(
          'merge_unsupported_change',
          `submodule ${fields[i + 1]} changed; a submodule pointer is not merged`,
        );
      }
      files.push(fields[i + 1]);
    }
    if (files.length === 0) return { files, patch: '' };
    const patch = git(checkout, ['diff', '--cached', '--full-index', '--binary', '-M', '--no-ext-diff', base], {
      env,
      raw: true,
    });
    return { files, patch };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Paths the main tree has unsaved changes in: staged, unstaged or untracked. */
function unsavedPaths(main: string): Set<string> {
  const entries = git(main, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], { raw: true });
  return new Set(
    entries
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3)),
  );
}

/** Paths left unmerged by a failed `git apply --3way`. */
function unmergedPaths(main: string): string[] {
  return git(main, ['diff', '--name-only', '--diff-filter=U', '-z'], { raw: true }).split('\0').filter(Boolean);
}

/** Applies a patch to the main tree with a 3-way fallback. Returns the conflicted paths; other failures are thrown. */
function applyThreeWay(main: string, patch: string): string[] {
  try {
    git(main, ['apply', '--3way'], { input: patch });
    return [];
  } catch (error) {
    const conflicts = unmergedPaths(main);
    if (conflicts.length === 0) throw error;
    return conflicts;
  }
}

/** Unstages the merged paths, so the change sits in the working tree like the source's own edits. */
function unstage(main: string, files: readonly string[]): void {
  for (let i = 0; i < files.length; i += RESET_BATCH) {
    git(main, ['--literal-pathspecs', 'reset', '-q', '--', ...files.slice(i, i + RESET_BATCH)]);
  }
}

/**
 * Merges `source` (a sandbox branch id, or a path to a worktree of the repository `cwd` belongs to) into the main working
 * tree. Refuses with `merge_dirty_overlap`, before any write, when a file the change touches has unsaved changes in the
 * main tree. A conflict leaves the markers in the main tree and returns the conflicted paths.
 */
export function mergeIntoMainTree(cwd: string, source: string): MergeResult {
  const main = repoToplevel(cwd);
  const { location, base } = resolveSource(main, cwd, source);
  const diff = diffFromBase(location, base);
  if (diff.files.length === 0) return { outcome: 'nothing', source: location, files: [], conflicts: [] };

  const unsaved = unsavedPaths(main);
  const overlap = diff.files.filter((file) => unsaved.has(file));
  if (overlap.length > 0) {
    throw new SandboxError(
      'merge_dirty_overlap',
      `main tree has unsaved changes in ${overlap.join(', ')}; save or revert them, then merge`,
    );
  }

  // Taken after the refusal check, so a refused merge leaves no snapshot behind.
  const snapshot = createLocalWorktreeProvider(main).snapshot(LOCAL_WORKTREE_HANDLE, {
    target_tier: 'filesystem_only',
  });
  const conflicts = applyThreeWay(main, diff.patch);
  unstage(main, diff.files);
  return {
    outcome: conflicts.length > 0 ? 'conflict' : 'merged',
    source: location,
    files: diff.files,
    conflicts,
    snapshot_id: snapshot.snapshot_id,
  };
}

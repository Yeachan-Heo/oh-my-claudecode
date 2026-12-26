/**
 * Merges a sandbox branch, or a linked worktree of this repository, into the main working tree.
 *
 * The change is the source's difference from its base: the snapshot a sandbox branch was forked from, or the merge base
 * of the source's HEAD and the main HEAD for any other worktree. It is read from plumbing output as bytes, so no textconv,
 * prefix setting or text encoding alters it, and it is applied with `git apply --3way`. Every refusal runs before the main
 * tree is written: a merge, rebase or cherry-pick in progress, unmerged entries, unsaved or untracked files that overlap the
 * change, ignored files the source committed, and a binary conflict. The merged result is left unstaged.
 */

import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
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
const NEVER_MERGED = ['.omc/state', '.omc/sandboxes', CLAUDE_WORKTREES];

/** Operations that leave a merge unable to tell its own conflicts from earlier ones; the merge is refused while one runs. */
const OPERATIONS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];

/** Flags that make the change's bytes independent of the user's diff configuration. */
const PATCH_FLAGS = [
  '--cached',
  '--full-index',
  '--binary',
  '--no-renames',
  '--no-textconv',
  '--no-ext-diff',
  '--no-color',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

/** Paths per `git reset` call, so a long change list stays under the command-line limit on Windows. */
const RESET_BATCH = 50;

/** Name of the record of the last merge, kept in the git directory of the main tree. */
const UNDO_RECORD = 'omc-merge-undo.txt';

export type MergeOutcome = 'nothing' | 'merged' | 'conflict';

/** What a merge is about to do: shown before the first write and kept in the undo record. */
export interface MergePlan {
  readonly source: string;
  /** Every path the change touches. */
  readonly files: readonly string[];
  readonly snapshot_id: string;
  /** Shell commands that put the touched paths back to their state before the merge. */
  readonly undo: readonly string[];
}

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
  readonly undo: readonly string[];
}

interface SourceCheckout {
  readonly location: string;
  readonly base: string;
}

interface Diff {
  readonly files: string[];
  readonly patch: Buffer;
}

interface RunOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string | Buffer;
}

/** Runs git in `cwd` and returns its stdout as bytes, so a patch keeps every byte it has. Throws on a non-zero exit. */
function gitBytes(cwd: string, args: readonly string[], options: RunOptions = {}): Buffer {
  return execFileSync('git', [...args], {
    cwd,
    env: options.env ?? process.env,
    input: options.input,
    maxBuffer: 1024 * 1024 * 1024,
    windowsHide: true,
  });
}

function gitText(cwd: string, args: readonly string[], options: RunOptions = {}): string {
  return gitBytes(cwd, args, options).toString('utf8');
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** The main working tree: the first entry `git worktree list` gives, whatever worktree `cwd` is. */
function mainWorktree(cwd: string): string {
  repoToplevel(cwd);
  const line = gitText(cwd, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .find((entry) => entry.startsWith('worktree '));
  if (!line) throw new SandboxError('merge_source_unknown', `git lists no main worktree for ${cwd}`);
  return line.slice('worktree '.length).replace(/\r$/, '');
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

/** Refuses a checkout with a merge, rebase, cherry-pick or revert in progress, or with unmerged entries. */
function refuseInProgress(checkout: string): void {
  if (gitText(checkout, ['ls-files', '-u', '-z']).length > 0) {
    throw new SandboxError('merge_in_progress', `${checkout} has unmerged paths; resolve them first`);
  }
  for (const name of OPERATIONS) {
    const path = resolve(checkout, gitText(checkout, ['rev-parse', '--git-path', name]).trim());
    if (existsSync(path)) {
      throw new SandboxError('merge_in_progress', `${checkout} has a ${name} in progress; finish or abort it first`);
    }
  }
}

/** Takes the merge lock of the repository: a directory in its git directory, so a second merge is refused. */
function acquireLock(main: string): string {
  const lock = join(resolve(main, commonGitDir(main)), 'omc-merge.lock');
  try {
    mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new SandboxError(
        'merge_in_progress',
        `another omc sandbox merge holds ${lock}; when no merge runs, remove that directory`,
      );
    }
    throw error;
  }
  return lock;
}

/** Ignored paths among `paths`, judged by the checkout's ignore rules whether or not the paths are tracked. */
function ignoredPaths(checkout: string, paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  try {
    return gitText(checkout, ['check-ignore', '--no-index', '-z', '--stdin'], { input: paths.join('\0') })
      .split('\0')
      .filter(Boolean);
  } catch (error) {
    // Exit status 1 means that no path is ignored.
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

/**
 * The change of a checkout from `base`, uncommitted files included. A temporary index holds the checkout's files, so the
 * checkout's own index is not touched. Paths that never merge are dropped from that index by name, after staging.
 */
function diffFromBase(checkout: string, base: string): Diff {
  const dir = mkdtempSync(join(tmpdir(), 'omc-merge-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
    gitBytes(checkout, ['read-tree', base], { env });
    gitBytes(checkout, ['add', '-A', '--', '.'], { env });
    const listed = gitBytes(checkout, ['ls-files', '-z', '--', ...NEVER_MERGED], { env });
    if (listed.length > 0) {
      gitBytes(checkout, ['update-index', '--force-remove', '-z', '--stdin'], { env, input: listed });
    }
    const raw = gitText(checkout, ['diff', '--cached', '--raw', '-z', '--no-renames', base], { env });
    const files: string[] = [];
    const added: string[] = [];
    const fields = raw.split('\0');
    // A raw record is a header (`:oldmode newmode oldsha newsha status`) followed by one path.
    for (let i = 0; i + 1 < fields.length && fields[i].startsWith(':'); i += 2) {
      const [oldMode, newMode] = fields[i].slice(1).split(' ');
      const path = fields[i + 1];
      if (oldMode === '160000' || newMode === '160000') {
        throw new SandboxError('merge_unsupported_change', `submodule ${path} changed; a submodule pointer is not merged`);
      }
      files.push(path);
      if (oldMode === '000000') added.push(path);
    }
    const ignored = ignoredPaths(checkout, added);
    if (ignored.length > 0) {
      throw new SandboxError(
        'merge_ignored_change',
        `${checkout} committed files its .gitignore covers: ${ignored.join(', ')}. Remove them from the commit with git rm --cached, or stop ignoring them, then merge again.`,
      );
    }
    if (files.length === 0) return { files, patch: Buffer.alloc(0) };
    const patch = gitBytes(checkout, ['-c', 'diff.noprefix=false', 'diff', ...PATCH_FLAGS, base], { env });
    return { files, patch };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Paths the main tree has unsaved changes in: staged, unstaged or untracked. */
function unsavedPaths(main: string): Set<string> {
  const entries = gitText(main, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  return new Set(
    entries
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3)),
  );
}

interface Unmerged {
  readonly oid: string;
  readonly path: string;
}

/** The unmerged index entries, one per stage, of the index `env` selects. */
function unmergedEntries(cwd: string, env?: NodeJS.ProcessEnv): Unmerged[] {
  return gitText(cwd, ['ls-files', '-u', '-z'], { env })
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      return { oid: entry.slice(0, tab).split(' ')[1], path: entry.slice(tab + 1) };
    });
}

/** Git's own test: a NUL byte in the first 8000 bytes makes a blob binary. */
function isBinaryBlob(cwd: string, oid: string): boolean {
  return gitBytes(cwd, ['cat-file', 'blob', oid]).subarray(0, 8000).includes(0);
}

/**
 * Applies the patch to a temporary index built from the main HEAD, so the conflicts are known before the main tree is
 * written. Refuses with `merge_conflict_binary` when one of them is a binary file; a text conflict is left to the real apply.
 */
function refuseBinaryConflicts(main: string, patch: Buffer): void {
  const dir = mkdtempSync(join(tmpdir(), 'omc-merge-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
    gitBytes(main, ['read-tree', 'HEAD'], { env });
    try {
      gitBytes(main, ['apply', '--cached', '--3way', '--whitespace=nowarn'], { env, input: patch });
    } catch (error) {
      const entries = unmergedEntries(main, env);
      if (entries.length === 0) throw error;
      const binary = new Set(entries.filter((entry) => isBinaryBlob(main, entry.oid)).map((entry) => entry.path));
      if (binary.size > 0) {
        throw new SandboxError(
          'merge_conflict_binary',
          `binary files changed on both sides: ${[...binary].join(', ')}. Nothing was written; resolve them by hand.`,
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Applies the patch to the main tree with a 3-way fallback. Returns the conflicted paths; other failures are thrown. */
function applyThreeWay(main: string, patch: Buffer): string[] {
  try {
    gitBytes(main, ['apply', '--3way', '--whitespace=nowarn'], { input: patch });
    return [];
  } catch (error) {
    const conflicts = [...new Set(unmergedEntries(main).map((entry) => entry.path))];
    if (conflicts.length === 0) throw error;
    return conflicts;
  }
}

/** Unstages the merged paths, so the change sits in the working tree like the source's own edits. */
function unstage(main: string, files: readonly string[]): void {
  for (let i = 0; i < files.length; i += RESET_BATCH) {
    gitBytes(main, ['--literal-pathspecs', 'reset', '-q', '--', ...files.slice(i, i + RESET_BATCH)].map(String));
  }
}

/**
 * Commands that put the touched paths back to their state before the merge. The touched paths had no unsaved changes,
 * so the snapshot holds their state before the merge: a path it holds is restored from it, and a path it does not hold
 * was created by the merge and is removed.
 */
function undoCommands(main: string, snapshotId: string, files: readonly string[]): string[] {
  const inSnapshot = new Set(gitText(main, ['ls-tree', '-r', '-z', '--name-only', snapshotId]).split('\0'));
  const restore = files.filter((file) => inSnapshot.has(file));
  const remove = files.filter((file) => !inSnapshot.has(file));
  const commands: string[] = [];
  if (restore.length > 0) {
    commands.push(
      `git -C ${shellQuote(main)} --literal-pathspecs restore --source=${snapshotId} --staged --worktree -- ${restore
        .map(shellQuote)
        .join(' ')}`,
    );
  }
  if (remove.length > 0) {
    commands.push(`rm -f -- ${remove.map((file) => shellQuote(join(main, file))).join(' ')}`);
  }
  return commands;
}

function writeUndoRecord(main: string, plan: MergePlan): void {
  const lines = [
    `snapshot ${plan.snapshot_id}`,
    `source ${plan.source}`,
    ...plan.files.map((file) => `file ${file}`),
    ...plan.undo,
  ];
  writeFileSync(join(resolve(main, commonGitDir(main)), UNDO_RECORD), `${lines.join('\n')}\n`);
}

function mergeLocked(
  main: string,
  cwd: string,
  source: string,
  beforeWrite: ((plan: MergePlan) => void) | undefined,
): MergeResult {
  refuseInProgress(main);
  const { location, base } = resolveSource(main, cwd, source);
  refuseInProgress(location);
  const diff = diffFromBase(location, base);
  if (diff.files.length === 0) return { outcome: 'nothing', source: location, files: [], conflicts: [], undo: [] };

  const unsaved = unsavedPaths(main);
  const tracked = new Set(gitText(main, ['--literal-pathspecs', 'ls-files', '-z', '--', ...diff.files]).split('\0'));
  const overlap = diff.files.filter(
    (file) => unsaved.has(file) || (existsSync(join(main, file)) && !tracked.has(file)),
  );
  if (overlap.length > 0) {
    throw new SandboxError(
      'merge_dirty_overlap',
      `main tree has unsaved, untracked or ignored files at ${overlap.join(', ')}; save or revert them, then merge`,
    );
  }
  refuseBinaryConflicts(main, diff.patch);

  // Taken after every refusal, so a refused merge leaves no snapshot behind.
  const snapshot = createLocalWorktreeProvider(main).snapshot(LOCAL_WORKTREE_HANDLE, {
    target_tier: 'filesystem_only',
  });
  const plan: MergePlan = {
    source: location,
    files: diff.files,
    snapshot_id: snapshot.snapshot_id,
    undo: undoCommands(main, snapshot.snapshot_id, diff.files),
  };
  writeUndoRecord(main, plan);
  beforeWrite?.(plan);

  let conflicts: string[];
  try {
    conflicts = applyThreeWay(main, diff.patch);
  } catch (error) {
    throw new SandboxError(
      'merge_apply_failed',
      `git apply --3way failed: ${(error as Error).message.trim()}. The merge may have written: ${diff.files.join(', ')}. ` +
        `Snapshot of the main tree before the merge: ${plan.snapshot_id}. To undo, run: ${plan.undo.join(' ; ')}. ` +
        'If the message names .git/index.lock and no git process runs, delete that file first.',
    );
  }
  unstage(main, diff.files);
  return {
    outcome: conflicts.length > 0 ? 'conflict' : 'merged',
    source: location,
    files: diff.files,
    conflicts,
    snapshot_id: plan.snapshot_id,
    undo: plan.undo,
  };
}

/**
 * Merges `source` (a sandbox branch id, or a path to a worktree of the repository `cwd` belongs to) into the main working
 * tree. `beforeWrite` receives the plan (files, snapshot, undo commands) before the first write. Every refusal happens
 * before any write. A conflict leaves the markers in the main tree and returns the conflicted paths.
 */
export function mergeIntoMainTree(
  cwd: string,
  source: string,
  beforeWrite?: (plan: MergePlan) => void,
): MergeResult {
  const main = mainWorktree(cwd);
  const lock = acquireLock(main);
  try {
    return mergeLocked(main, cwd, source, beforeWrite);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

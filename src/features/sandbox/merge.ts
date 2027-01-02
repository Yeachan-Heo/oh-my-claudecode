/**
 * Merges a sandbox branch, or a linked worktree of this repository, into the main working tree.
 *
 * The change is the source's difference from its base: the snapshot a sandbox branch was forked from, or the merge base
 * of the source's HEAD and the main HEAD for any other worktree. It is read from plumbing output as bytes, so no textconv,
 * prefix setting or text encoding alters it, and it is applied with `git apply --3way`. Every refusal runs before the main
 * tree is written: a merge, rebase or cherry-pick in progress, unmerged entries, unsaved or untracked files that overlap the
 * change, a changed path that names a tracked file under another letter case, a symbolic link above a changed path,
 * ignored files the source tracks, a path that is not valid UTF-8, and a binary conflict. The merged result is left unstaged.
 */

import { execFileSync } from 'child_process';
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { posix, resolve, join } from 'path';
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
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';

/** Paths never merged: OMC's run state, the sandboxes, and the checkouts under .claude/worktrees. */
const NEVER_MERGED = ['.omc/state', '.omc/sandboxes', CLAUDE_WORKTREES];

/** Symlinks with these names are tool links, never content: a link to a state directory is not merged. */
const TOOL_LINKS = ['.omc', '.claude'];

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

export type MergeOutcome = 'nothing' | 'merged' | 'conflict';

/** What a merge is about to do: shown before the first write and kept in the undo record. */
export interface MergePlan {
  readonly source: string;
  /** Every path the change touches. */
  readonly files: readonly string[];
  readonly snapshot_id: string;
  /** Shell commands that put the main tree back to its state before the merge, run in order. */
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

function isNeverMerged(path: string): boolean {
  return NEVER_MERGED.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * The working tree the merge writes into. Its git directory is its common git directory in the main worktree of a
 * repository, which includes a submodule and a `--separate-git-dir` checkout: there it is the top of the working tree
 * `cwd` is in. From a linked worktree it is the first entry of `git worktree list`, but only when git answers
 * `rev-parse --show-toplevel` in that entry with the entry's own path; a submodule's first entry is its git directory,
 * which is refused here.
 */
function mainWorktree(cwd: string): string {
  const top = repoToplevel(cwd);
  const gitDir = canonicalPath(resolve(cwd, gitText(cwd, ['rev-parse', '--git-dir']).trim()));
  if (gitDir === commonGitDir(cwd)) return top;
  const line = gitText(cwd, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .find((entry) => entry.startsWith('worktree '));
  const first = line ? line.slice('worktree '.length).replace(/\r$/, '') : '';
  let answer = '';
  try {
    answer = first ? gitText(first, ['rev-parse', '--show-toplevel']).trim() : '';
  } catch {
    // A git directory or a bare repository has no working tree to answer for; the refusal below names it.
  }
  if (!answer || canonicalPath(answer) !== canonicalPath(first)) {
    throw new SandboxError(
      'merge_target_unknown',
      `the main worktree of ${cwd} is not a working tree (${first || 'none listed'}); run the merge from a checkout of the repository`,
    );
  }
  return first;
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
  // `add` skips ignored paths, so a path the checkout tracks that the base lacks and its .gitignore covers is refused by
  // name here, before the temporary index is built. It covers a file committed with `add -f` and a file only staged.
  const inBase = new Set(gitText(checkout, ['ls-tree', '-r', '-z', '--name-only', base]).split('\0'));
  const indexNames = new Set(gitText(checkout, ['ls-files', '-z']).split('\0'));
  const tracked = [...indexNames].filter((path) => path && !inBase.has(path) && !isNeverMerged(path));
  const ignored = ignoredPaths(checkout, tracked);
  if (ignored.length > 0) {
    throw new SandboxError(
      'merge_ignored_change',
      `${checkout} tracks files its .gitignore covers, which the base does not have: ${ignored.join(', ')}. ` +
        'Remove them with git rm --cached, or stop ignoring them, then merge again.',
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'omc-merge-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
    gitBytes(checkout, ['read-tree', base], { env });
    gitBytes(checkout, ['add', '-A', '--', '.'], { env });
    // The paths the merge never takes go back to their state in the base, so the change holds none of them. A path the
    // base lacks is dropped from the temporary index; one the base holds (a tracked tool link or state file) is restored.
    const indexed = gitText(checkout, ['ls-files', '-z'], { env }).split('\0');
    const restore = [...new Set([...inBase, ...indexed])].filter(
      (path) => path !== '' && (isNeverMerged(path) || TOOL_LINKS.includes(path)),
    );
    for (let i = 0; i < restore.length; i += RESET_BATCH) {
      gitBytes(checkout, ['--literal-pathspecs', 'reset', '-q', base, '--', ...restore.slice(i, i + RESET_BATCH)], {
        env,
      });
    }
    const rawBytes = gitBytes(checkout, ['diff', '--cached', '--raw', '-z', '--no-renames', base], { env });
    const raw = rawBytes.toString('utf8');
    // Decoding replaces each byte of a path that is not valid UTF-8 with U+FFFD, a name no file has. The patch keeps the
    // bytes, so such a change is refused here, before any name is checked.
    if (!Buffer.from(raw, 'utf8').equals(rawBytes)) refuseInvalidPaths(rawBytes);
    const files: string[] = [];
    const fields = raw.split('\0');
    // A raw record is a header (`:oldmode newmode oldsha newsha status`) followed by one path.
    for (let i = 0; i + 1 < fields.length && fields[i].startsWith(':'); i += 2) {
      const [, newMode] = fields[i].slice(1).split(' ');
      const oldMode = fields[i].slice(1).split(' ')[0];
      const path = fields[i + 1];
      if (oldMode === '160000' || newMode === '160000') {
        throw new SandboxError('merge_unsupported_change', `submodule ${path} changed; a submodule pointer is not merged`);
      }
      files.push(path);
    }
    // On a case-insensitive file system a case-only rename changes no content, so the temporary index may see no change.
    // Such a name is refused here, before any write. The check covers the whole index, but a pair the index already holds
    // does not block a merge that takes no path in it.
    const touched = [...new Set([...tracked, ...files])];
    const indexList = [...indexNames];
    const recased = ignoresLetterCase(checkout, indexList)
      ? letterCaseChanges(indexList, inBase, touched, (folder) => namesOnDisk(join(checkout, folder)))
      : [];
    if (recased.length > 0) {
      throw new SandboxError(
        'merge_unsupported_change',
        `${checkout} renames by letter case only in the source: ${recased.join(', ')}; nothing was written. ` +
          'Undo the rename in the source, merge, then run git mv in the main tree.',
      );
    }
    if (files.length === 0) return { files, patch: Buffer.alloc(0) };
    const patch = gitBytes(checkout, ['diff', ...PATCH_FLAGS, base], { env });
    return { files, patch };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The key a file system that ignores letter case compares a name by: Unicode composed, then lower-cased. */
function caseKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

function addToGroup(groups: Map<string, string[]>, key: string, name: string): void {
  const group = groups.get(key);
  if (group) group.push(name);
  else groups.set(key, [name]);
}

/** Swaps the case of each character of `text`; a character whose swap changes its length is kept as it is. */
function swapLetterCase(text: string): string {
  return [...text]
    .map((char) => {
      const swapped = char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase();
      return swapped.length === char.length ? swapped : char;
    })
    .join('');
}

/**
 * Whether the file system of `checkout` ignores letter case. Judged on the first tracked file that exists and has a letter
 * to swap: its name with the case swapped is the same file there, and another file, or none, on one that keeps case.
 */
function ignoresLetterCase(checkout: string, indexNames: readonly string[]): boolean {
  for (const path of indexNames) {
    const file = join(checkout, path);
    if (!existsSync(file)) continue;
    const slash = path.lastIndexOf('/');
    const name = path.slice(slash + 1);
    const swapped = swapLetterCase(name);
    if (swapped === name) continue;
    return sameFile(file, join(checkout, path.slice(0, slash + 1), swapped));
  }
  return false;
}

/** The names one folder holds on disk. A folder that is not on disk holds none. */
function namesOnDisk(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    // Missing, or not a folder: there is no name on disk to compare with.
    return [];
  }
}

/**
 * The letter-case changes of a merge on a file system that ignores letter case, where one file holds both names: a merge
 * would write them into that file. Each is named as `old -> new`. `indexNames` is the checkout's index, `inBase` the names
 * of the base, `touched` the paths the merge takes, and `namesIn(folder)` the names a folder holds on disk.
 *
 * A name the change adds is compared with a base name the index no longer has. Every indexed path is compared, component by
 * component, with the names its folders hold on disk, so a rename git does not see is still found. A prefix the index holds
 * under two spellings (a folder or a name that already differed by case before the merge, such as Docs and docs) is a pair:
 * its mismatches are skipped unless a touched path lies in it. Two Unicode forms of one name are not a letter change.
 */
export function letterCaseChanges(
  indexNames: readonly string[],
  inBase: ReadonlySet<string>,
  touched: readonly string[],
  namesIn: (folder: string) => readonly string[],
): string[] {
  const changes: string[] = [];
  const paths = indexNames.filter((path) => path !== '' && !isNeverMerged(path));
  const names = new Set(indexNames);
  const removed = new Map<string, string[]>();
  for (const path of inBase) {
    if (path && !names.has(path) && !isNeverMerged(path)) addToGroup(removed, caseKey(path), path);
  }
  for (const path of paths) {
    if (inBase.has(path)) continue;
    for (const old of removed.get(caseKey(path)) ?? []) {
      if (old.normalize('NFC') !== path.normalize('NFC')) changes.push(`${old} -> ${path}`);
    }
  }
  // Each prefix of an indexed path, keyed by `caseKey`; a key with two spellings in the index is a pair.
  const spellings = new Map<string, Set<string>>();
  for (const path of paths) {
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const prefix = parts.slice(0, i + 1).join('/');
      const key = caseKey(prefix);
      const set = spellings.get(key) ?? new Set<string>();
      set.add(prefix.normalize('NFC'));
      spellings.set(key, set);
    }
  }
  const pairs = new Set([...spellings].filter(([, set]) => set.size > 1).map(([key]) => key));
  const inTouched = new Set<string>();
  for (const path of touched) {
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const key = caseKey(parts.slice(0, i + 1).join('/'));
      if (pairs.has(key)) inTouched.add(key);
    }
  }
  const listings = new Map<string, Map<string, string[]>>();
  for (const path of paths) {
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const key = caseKey(parts.slice(0, i + 1).join('/'));
      if (pairs.has(key) && !inTouched.has(key)) continue;
      const folder = parts.slice(0, i).join('/');
      let listing = listings.get(folder);
      if (listing === undefined) {
        listing = new Map<string, string[]>();
        for (const entry of namesIn(folder)) addToGroup(listing, caseKey(entry), entry);
        listings.set(folder, listing);
      }
      const name = parts[i];
      for (const disk of listing.get(caseKey(name)) ?? []) {
        if (disk.normalize('NFC') === name.normalize('NFC')) continue;
        const onDisk = [...parts.slice(0, i), disk, ...parts.slice(i + 1)].join('/');
        changes.push(`${path} -> ${onDisk}`);
      }
    }
  }
  return changes;
}

/** Whether `bytes` is valid UTF-8: decoding and encoding it again returns the same bytes. */
function isValidUtf8(bytes: Buffer): boolean {
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

/** `bytes` as printable text: each byte outside printable ASCII, and each backslash, becomes `\xHH`. */
function printable(bytes: Buffer): string {
  return [...bytes]
    .map((byte) =>
      byte >= 0x20 && byte < 0x7f && byte !== 0x5c ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`,
    )
    .join('');
}

/** Refuses a raw diff whose paths include one that is not valid UTF-8. `raw` is the NUL-separated output as bytes. */
function refuseInvalidPaths(raw: Buffer): never {
  // Latin-1 maps each byte to one character, so the fields hold the exact bytes; the raw header fields are ASCII.
  const invalid = raw
    .toString('latin1')
    .split('\0')
    .map((field) => Buffer.from(field, 'latin1'))
    .filter((field) => !isValidUtf8(field))
    .map(printable);
  throw new SandboxError(
    'merge_unsupported_change',
    `the change touches a path that is not valid UTF-8: ${invalid.join(', ')}. ` +
      'A path that is not valid UTF-8 is not merged; nothing was written. Rename it, then merge again.',
  );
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
 * The paths among `paths` that git never merges as text: merge attribute `unset` (`-merge`, and the `binary` macro, which
 * expands to it) or `binary`. Git writes conflict markers only into the text ones, so the others would lose one side.
 */
function nonTextMerge(main: string, paths: readonly string[]): Set<string> {
  const fields = gitText(main, ['check-attr', '-z', '--stdin', 'merge'], {
    input: paths.map((path) => `${path}\0`).join(''),
  }).split('\0');
  const result = new Set<string>();
  // Each record is a path, the attribute name and its value, each ended by NUL.
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] === 'unset' || fields[i + 2] === 'binary') result.add(fields[i]);
  }
  return result;
}

/**
 * Applies the patch to a temporary index built from the main HEAD, so the conflicts are known before the main tree is
 * written. Refuses with `merge_conflict_binary` when one of them is a binary file or a file git does not merge as text; a
 * text conflict is left to the real apply.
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
      const notText = nonTextMerge(main, [...new Set(entries.map((entry) => entry.path))]);
      const binary = new Set(
        entries.filter((entry) => notText.has(entry.path) || isBinaryBlob(main, entry.oid)).map((entry) => entry.path),
      );
      if (binary.size > 0) {
        throw new SandboxError(
          'merge_conflict_binary',
          `files git does not merge as text changed on both sides: ${[...binary].join(', ')}. Nothing was written; resolve them by hand.`,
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

/** Directories the merge creates: those above a file it adds that do not exist yet, deepest first. */
function missingDirs(main: string, files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== '.' && !existsSync(join(main, dir)); dir = posix.dirname(dir)) {
      dirs.add(dir);
    }
  }
  return [...dirs].sort((a, b) => b.split('/').length - a.split('/').length);
}

/**
 * Commands that put the main tree back to its state before the merge. The touched paths had no unsaved changes, so the
 * snapshot holds their state before the merge: a path it holds is restored from it, and a path it does not hold was
 * created by the merge and is removed, then the directories the merge created are removed, deepest first.
 */
function undoCommands(main: string, snapshotId: string, files: readonly string[], dirs: readonly string[]): string[] {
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
  if (dirs.length > 0) {
    commands.push(`rmdir -- ${dirs.map((dir) => shellQuote(join(main, dir))).join(' ')}`);
  }
  return commands;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    // Missing, or a parent that is a file: nothing there to write through.
    return false;
  }
}

/**
 * The symbolic link above `file` in the main tree, judged by lstat so a broken one counts. The directories are checked from
 * the top down, so nothing below a link is looked at through it. A tracked link the change replaces (a type change to a
 * directory) is removed before the new files are written, so it is not one.
 */
function linkAbove(main: string, file: string, tracked: ReadonlySet<string>): string | undefined {
  const parts = file.split('/');
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join('/');
    if (!isSymlink(join(main, dir))) continue;
    return tracked.has(dir) ? undefined : dir;
  }
  return undefined;
}

/** Whether `a` and `b` are one file on disk, by device and inode. A file system without inodes never matches. */
function sameFile(a: string, b: string): boolean {
  try {
    const first = lstatSync(a);
    const second = lstatSync(b);
    return first.ino !== 0 && first.dev === second.dev && first.ino === second.ino;
  } catch {
    return false;
  }
}

function writeUndoRecord(main: string, plan: MergePlan): void {
  const lines = [
    `snapshot ${plan.snapshot_id}`,
    `source ${plan.source}`,
    ...plan.files.map((file) => `file ${file}`),
    ...plan.undo,
  ];
  writeFileSync(join(resolve(main, commonGitDir(main)), 'omc-merge-undo.txt'), `${lines.join('\n')}\n`);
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
  const behindLink = diff.files
    .map((file) => ({ file, link: linkAbove(main, file, tracked) }))
    .filter((entry): entry is { file: string; link: string } => entry.link !== undefined);
  if (behindLink.length > 0) {
    throw new SandboxError(
      'merge_dirty_overlap',
      `main tree has a symbolic link above ${behindLink.map(({ file, link }) => `${file} (through ${link})`).join(', ')}; ` +
        'the merge would write through it. Replace or remove the link, then merge',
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
    undo: undoCommands(main, snapshot.snapshot_id, diff.files, missingDirs(main, diff.files)),
  };
  writeUndoRecord(main, plan);
  beforeWrite?.(plan);

  let conflicts: string[];
  try {
    conflicts = applyThreeWay(main, diff.patch);
  } catch (error) {
    // A git process killed mid-write leaves its index.lock behind; the undo commands remove it first.
    const indexLock = join(resolve(main, gitText(main, ['rev-parse', '--git-dir']).trim()), 'index.lock');
    const undo = existsSync(indexLock) ? [`rm -f -- ${shellQuote(indexLock)}`, ...plan.undo] : [...plan.undo];
    throw new SandboxError(
      'merge_apply_failed',
      [
        `git apply --3way failed: ${(error as Error).message.trim()}`,
        'The write may have stopped part way.',
        `Snapshot of the main tree before the merge: ${plan.snapshot_id}`,
        `Files the merge touched: ${diff.files.join(', ')}`,
        'To return the main tree to its state before the merge, run these commands in order:',
        ...undo.map((command) => `  ${command}`),
      ].join('\n'),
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
 * before any write. A conflict leaves the markers in the main tree and returns the conflicted paths. A second merge that
 * starts while one runs is refused; a lock left by a killed merge is taken over by the file lock.
 */
export function mergeIntoMainTree(
  cwd: string,
  source: string,
  beforeWrite?: (plan: MergePlan) => void,
): MergeResult {
  const main = mainWorktree(cwd);
  const lock = acquireFileLockSync(lockPathFor(join(resolve(main, commonGitDir(main)), 'omc-merge')));
  if (!lock) {
    throw new SandboxError(
      'merge_in_progress',
      `another omc sandbox merge holds the lock of ${main}. A lock left by a killed merge is released after about 30 seconds.`,
    );
  }
  try {
    return mergeLocked(main, cwd, source, beforeWrite);
  } finally {
    releaseFileLockSync(lock);
  }
}

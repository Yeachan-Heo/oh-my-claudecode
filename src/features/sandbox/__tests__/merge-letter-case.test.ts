import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../local-worktree.js';
import { letterCaseChanges, mergeIntoMainTree } from '../merge.js';
import { codeOf, git, initRepo } from './local-worktree-fixtures.js';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newRepo(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-merge-case-')));
  created.push(dir);
  initRepo(dir);
  // Merged files are compared byte for byte, whatever core.autocrlf the machine sets.
  git(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

/** The message of the error `fn` throws, or an empty string. */
function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

/** Whether the temp directory's file system ignores letter case: a lower-case name is found in upper case. */
function ignoresLetterCase(): boolean {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-merge-case-probe-')));
  try {
    writeFileSync(join(dir, 'case-probe.txt'), '');
    return existsSync(join(dir, 'CASE-PROBE.TXT'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CASE_INSENSITIVE = ignoresLetterCase();

/** Forks a sandbox from `repo` in which a.txt is renamed to A.txt with git mv. */
function renamedSandbox(repo: string) {
  const provider = createLocalWorktreeProvider(repo);
  const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
  const sandbox = provider.fork(snapshot.snapshot_id);
  git(sandbox.location, ['mv', 'a.txt', 'A.txt']);
  return sandbox;
}

/** A case-insensitive disk listing: folder names match without regard to case, as the default macOS and Windows disks do. */
function diskOf(tree: Record<string, string[]>): (folder: string) => string[] {
  return (folder) => {
    const found = Object.keys(tree).find((dir) => dir.toLowerCase() === folder.toLowerCase());
    return found === undefined ? [] : tree[found];
  };
}

describe('omc sandbox letter-case changes by name', () => {
  // Runs on every file system: the disk is simulated, so the rule is checked without a case-insensitive disk.
  const disk = diskOf({ '': ['Docs', 'other'], Docs: ['a.txt', 'b.txt'], other: ['c.txt'] });
  const index = ['Docs/a.txt', 'docs/b.txt', 'other/c.txt'];
  const base = new Set(index);

  it('lets a merge take a path outside a letter-case pair of folders', () => {
    expect(letterCaseChanges(index, base, ['other/c.txt'], disk)).toEqual([]);
  });

  it('refuses a change inside the letter-case pair of folders', () => {
    expect(letterCaseChanges(index, base, ['docs/b.txt'], disk)).toEqual(['docs/b.txt -> Docs/b.txt']);
  });

  it('refuses a case-only rename that git does not see, when the index holds no pair', () => {
    const tree = diskOf({ '': ['A.txt'] });
    expect(letterCaseChanges(['a.txt'], new Set(['a.txt']), [], tree)).toEqual(['a.txt -> A.txt']);
  });

  it('refuses a git mv of a.txt to A.txt, named once', () => {
    const tree = diskOf({ '': ['A.txt'] });
    expect(letterCaseChanges(['A.txt'], new Set(['a.txt']), ['A.txt'], tree)).toEqual(['a.txt -> A.txt']);
  });
});

/**
 * A repository whose index holds two folders that differ only by letter case, Docs and docs, beside other. The index is
 * written by hand for docs/b.txt, because a case-insensitive disk has one folder for both names.
 */
function repoWithCasePair(): string {
  const repo = newRepo();
  mkdirSync(join(repo, 'Docs'));
  writeFileSync(join(repo, 'Docs', 'a.txt'), 'doc a\n');
  git(repo, ['add', 'Docs/a.txt']);
  writeFileSync(join(repo, 'Docs', 'b.txt'), 'doc b\n');
  const blob = git(repo, ['hash-object', '-w', 'Docs/b.txt']);
  git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},docs/b.txt`]);
  mkdirSync(join(repo, 'other'));
  writeFileSync(join(repo, 'other', 'c.txt'), 'other\n');
  git(repo, ['add', 'other/c.txt']);
  git(repo, ['commit', '-qm', 'folders that differ by letter case']);
  return repo;
}

describe('omc sandbox merge of letter-case names', () => {
  it.runIf(CASE_INSENSITIVE)('refuses a rename that differs only by letter case, names it, and writes nothing', () => {
    const repo = newRepo();
    const provider = createLocalWorktreeProvider(repo);
    const sandbox = renamedSandbox(repo);
    const statusBefore = git(repo, ['status', '--porcelain', '--ignored']);
    const snapshotsBefore = provider.list().snapshots.length;
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_unsupported_change');
    expect(messageOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toContain('A.txt');
    expect(messageOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toContain('in the source');
    expect(git(repo, ['status', '--porcelain', '--ignored'])).toBe(statusBefore);
    expect(provider.list().snapshots.length).toBe(snapshotsBefore);
  });

  it.runIf(CASE_INSENSITIVE)('refuses a rename made without git, names the new name, and writes nothing', () => {
    const repo = newRepo();
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    renameSync(join(sandbox.location, 'a.txt'), join(sandbox.location, 'A.txt'));
    const statusBefore = git(repo, ['status', '--porcelain', '--ignored']);
    const snapshotsBefore = provider.list().snapshots.length;
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_unsupported_change');
    expect(messageOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toContain('a.txt -> A.txt');
    expect(messageOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toContain('in the source');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('original\n');
    expect(git(repo, ['status', '--porcelain', '--ignored'])).toBe(statusBefore);
    expect(provider.list().snapshots.length).toBe(snapshotsBefore);
  });

  it.runIf(CASE_INSENSITIVE)('refuses a case-only rename together with an edit, and writes nothing', () => {
    const repo = newRepo();
    const provider = createLocalWorktreeProvider(repo);
    const sandbox = renamedSandbox(repo);
    writeFileSync(join(sandbox.location, 'A.txt'), 'AGENT\n');
    const statusBefore = git(repo, ['status', '--porcelain', '--ignored']);
    const snapshotsBefore = provider.list().snapshots.length;
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_unsupported_change');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('original\n');
    expect(git(repo, ['status', '--porcelain', '--ignored'])).toBe(statusBefore);
    expect(provider.list().snapshots.length).toBe(snapshotsBefore);
  });

  it.runIf(!CASE_INSENSITIVE)('merges a.txt and A.txt as two different files on a case-sensitive file system', () => {
    const repo = newRepo();
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    writeFileSync(join(sandbox.location, 'a.txt'), 'ONE\n');
    writeFileSync(join(sandbox.location, 'A.txt'), 'UPPER\n');

    const result = mergeIntoMainTree(repo, sandbox.branch_isolation_id);
    expect(result.outcome).toBe('merged');
    expect([...result.files].sort()).toEqual(['A.txt', 'a.txt']);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('ONE\n');
    expect(readFileSync(join(repo, 'A.txt'), 'utf8')).toBe('UPPER\n');
  });

  it.runIf(CASE_INSENSITIVE)('merges a change in another folder while two folders differ only by letter case', () => {
    const repo = repoWithCasePair();
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    writeFileSync(join(sandbox.location, 'other', 'c.txt'), 'changed\n');

    const result = mergeIntoMainTree(repo, sandbox.branch_isolation_id);
    expect(result.outcome).toBe('merged');
    expect(readFileSync(join(repo, 'other', 'c.txt'), 'utf8')).toBe('changed\n');
  });

  it.runIf(CASE_INSENSITIVE)('refuses a change inside the letter-case pair, and writes nothing', () => {
    const repo = repoWithCasePair();
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    writeFileSync(join(sandbox.location, 'docs', 'b.txt'), 'changed\n');
    const statusBefore = git(repo, ['status', '--porcelain', '--ignored']);
    const snapshotsBefore = provider.list().snapshots.length;
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_unsupported_change');
    expect(messageOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toContain('docs/b.txt');
    expect(readFileSync(join(repo, 'Docs', 'b.txt'), 'utf8')).toBe('doc b\n');
    expect(git(repo, ['status', '--porcelain', '--ignored'])).toBe(statusBefore);
    expect(provider.list().snapshots.length).toBe(snapshotsBefore);
  });
});

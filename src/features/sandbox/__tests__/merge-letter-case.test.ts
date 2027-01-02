import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../local-worktree.js';
import { mergeIntoMainTree } from '../merge.js';
import { codeOf, git, initRepo } from './local-worktree-fixtures.js';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newRepo(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-merge-case-')));
  created.push(dir);
  initRepo(dir);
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
});

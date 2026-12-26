import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../local-worktree.js';
import { mergeIntoMainTree } from '../merge.js';
import { codeOf, git, initRepo } from './local-worktree-fixtures.js';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-merge-')));
  created.push(dir);
  initRepo(dir);
  return dir;
}

function edit(path: string, from: string, to: string): void {
  writeFileSync(path, readFileSync(path, 'utf8').replace(from, to));
}

/** The sha-256 of every file under `dir` except `.git` entries, so a refused merge can be shown to change nothing. */
function digest(dir: string): string {
  const lines: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      if (entry.name === '.git') continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else lines.push(`${relative(dir, path)} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
    }
  };
  walk(dir);
  return lines.join('\n');
}

const LINES = 'one\ntwo\nthree\nfour\nfive\n';

describe('omc sandbox merge', () => {
  it('merges two sandboxes that changed different lines, once the owner commits the first', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'a.txt'), LINES);
    git(repo, ['commit', '-q', '-am', 'lines']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const first = provider.fork(snapshot.snapshot_id);
    const second = provider.fork(snapshot.snapshot_id);
    edit(join(first.location, 'a.txt'), 'one', 'ONE');
    edit(join(second.location, 'a.txt'), 'five', 'FIVE');

    const merged = mergeIntoMainTree(repo, first.branch_isolation_id);
    expect(merged.outcome).toBe('merged');
    expect(merged.files).toEqual(['a.txt']);
    expect(merged.snapshot_id).toBeDefined();
    git(repo, ['commit', '-q', '-am', 'owner commit']);

    const secondMerge = mergeIntoMainTree(repo, second.branch_isolation_id);
    expect(secondMerge.outcome).toBe('merged');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('ONE\ntwo\nthree\nfour\nFIVE\n');
    // The sandbox worktree is never removed by a merge.
    expect(existsSync(first.location)).toBe(true);
    expect(existsSync(second.location)).toBe(true);
  });

  it('reports a same-line conflict, keeps both versions, leaves the index alone and keeps the sandbox', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'a.txt'), LINES);
    git(repo, ['commit', '-q', '-am', 'lines']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const first = provider.fork(snapshot.snapshot_id);
    const second = provider.fork(snapshot.snapshot_id);
    edit(join(first.location, 'a.txt'), 'three', 'THREE-1');
    edit(join(second.location, 'a.txt'), 'three', 'THREE-2');

    expect(mergeIntoMainTree(repo, first.branch_isolation_id).outcome).toBe('merged');
    git(repo, ['commit', '-q', '-am', 'owner commit']);

    const result = mergeIntoMainTree(repo, second.branch_isolation_id);
    expect(result.outcome).toBe('conflict');
    expect(result.conflicts).toEqual(['a.txt']);
    const text = readFileSync(join(repo, 'a.txt'), 'utf8');
    expect(text).toContain('<<<<<<<');
    expect(text).toContain('THREE-1');
    expect(text).toContain('THREE-2');
    expect(git(repo, ['diff', '--cached', '--name-only'])).toBe('');
    expect(readFileSync(join(second.location, 'a.txt'), 'utf8')).toContain('THREE-2');
    expect(existsSync(second.location)).toBe(true);
  });

  it('refuses a change that overlaps unsaved changes in the main tree, and changes no file', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'a.txt'), LINES);
    git(repo, ['commit', '-q', '-am', 'lines']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    edit(join(sandbox.location, 'a.txt'), 'one', 'ONE');
    edit(join(repo, 'a.txt'), 'five', 'FIVE-UNSAVED');

    const before = digest(repo);
    const snapshotsBefore = provider.list().snapshots.length;
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_dirty_overlap');
    expect(digest(repo)).toBe(before);
    expect(provider.list().snapshots.length).toBe(snapshotsBefore);
  });

  it('merges a change in other files while the main tree has unsaved changes elsewhere', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'a.txt'), LINES);
    git(repo, ['commit', '-q', '-am', 'lines']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    edit(join(sandbox.location, 'a.txt'), 'one', 'ONE');
    writeFileSync(join(repo, 'unrelated.txt'), 'owner work\n');

    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'unrelated.txt'), 'utf8')).toBe('owner work\n');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toMatch(/^ONE\n/);
  });

  it('merges a committed change, new, deleted, renamed, binary, spaced and mode-changed paths from a worktree under .claude/worktrees', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'ren.txt'), 'rename me\n');
    writeFileSync(join(repo, 'del.txt'), 'delete me\n');
    writeFileSync(join(repo, 'mode.sh'), '#!/bin/sh\n');
    writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3, 250]));
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    const agent = join(repo, '.claude', 'worktrees', 'agent-1');
    git(repo, ['worktree', 'add', '-q', '--detach', agent]);
    writeFileSync(join(agent, 'committed.txt'), 'committed in the worktree\n');
    git(agent, ['add', 'committed.txt']);
    git(agent, ['commit', '-q', '-m', 'agent commit']);
    writeFileSync(join(agent, 'new file.txt'), 'new with a space\n');
    mkdirSync(join(agent, 'dir with space'));
    writeFileSync(join(agent, 'dir with space', 'x y.txt'), 'nested\n');
    git(agent, ['mv', 'ren.txt', 'ren2.txt']);
    git(agent, ['rm', '-q', 'del.txt']);
    writeFileSync(join(agent, 'bin.dat'), Buffer.from([9, 8, 7, 0, 0, 255]));
    if (process.platform !== 'win32') chmodSync(join(agent, 'mode.sh'), 0o755);

    const result = mergeIntoMainTree(repo, agent);
    expect(result.outcome).toBe('merged');
    for (const file of ['committed.txt', 'new file.txt', 'dir with space/x y.txt', 'ren.txt', 'ren2.txt', 'del.txt', 'bin.dat', 'mode.sh']) {
      expect(result.files).toContain(file);
    }
    expect(result.files.some((file) => file.startsWith('.claude/'))).toBe(false);
    expect(readFileSync(join(repo, 'committed.txt'), 'utf8')).toBe('committed in the worktree\n');
    expect(readFileSync(join(repo, 'new file.txt'), 'utf8')).toBe('new with a space\n');
    expect(readFileSync(join(repo, 'dir with space', 'x y.txt'), 'utf8')).toBe('nested\n');
    expect(existsSync(join(repo, 'ren.txt'))).toBe(false);
    expect(readFileSync(join(repo, 'ren2.txt'), 'utf8')).toBe('rename me\n');
    expect(existsSync(join(repo, 'del.txt'))).toBe(false);
    expect(readFileSync(join(repo, 'bin.dat'))).toEqual(Buffer.from([9, 8, 7, 0, 0, 255]));
    if (process.platform !== 'win32') expect(statSync(join(repo, 'mode.sh')).mode & 0o111).not.toBe(0);
    // The agent worktree is kept, with its own files.
    expect(existsSync(join(agent, 'committed.txt'))).toBe(true);
  });

  it('reports nothing to merge for a sandbox with no change, and takes no snapshot', () => {
    const repo = newRepo();
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    const snapshotsBefore = provider.list().snapshots.length;

    const result = mergeIntoMainTree(repo, sandbox.branch_isolation_id);
    expect(result.outcome).toBe('nothing');
    expect(result.files).toEqual([]);
    expect(result.snapshot_id).toBeUndefined();
    expect(provider.list().snapshots.length).toBe(snapshotsBefore);
  });

  it('refuses a source that is neither a branch id nor a worktree, and the main tree itself', () => {
    const repo = newRepo();
    expect(codeOf(() => mergeIntoMainTree(repo, 'no-such-branch'))).toBe('merge_source_unknown');
    expect(codeOf(() => mergeIntoMainTree(repo, repo))).toBe('merge_source_unknown');
  });
});

// src/team/__tests__/merge-tip-refs.test.ts

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadMergedTips, mergedTipRef, pinMergedTip, pinPendingMergedTip, removeMergedTipRefs } from '../merge-tip-refs.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

describe('merged tip ref records', () => {
  let repo: string;
  let nonRepo: string;

  beforeEach(() => {
    nonRepo = mkdtempSync(join(realpathSync(tmpdir()), 'omc-merge-tip-nonrepo-'));
    repo = mkdtempSync(join(realpathSync(tmpdir()), 'omc-merge-tip-repo-'));
    git(repo, 'init', '-q', '-b', 'lead');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test User');
    writeFileSync(join(repo, 'work.txt'), 'work\n');
    git(repo, 'add', 'work.txt');
    git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(nonRepo, { recursive: true, force: true });
  });

  it('lists only exact merged tip refs and drops only a record whose object is missing', () => {
    const first = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'more.txt'), 'more\n');
    git(repo, 'add', 'more.txt');
    git(repo, 'commit', '-q', '-m', 'second');
    const second = git(repo, 'rev-parse', 'HEAD');

    expect(pinMergedTip(repo, 'team-x', first)).toBe(true);
    expect(pinMergedTip(repo, 'team-x', second)).toBe(true);
    expect(pinMergedTip(repo, 'other-team', first)).toBe(true);
    const prefix = mergedTipRef(repo, 'team-x', '');
    git(repo, 'update-ref', `${mergedTipRef(repo, 'team-x', 'e'.repeat(40))}/blocker`, second);

    const missing = 'f'.repeat(40);
    const missingRef = mergedTipRef(repo, 'team-x', missing);
    const gitPath = git(repo, 'rev-parse', '--git-path', missingRef);
    const missingPath = gitPath.startsWith('/') ? gitPath : join(repo, gitPath);
    mkdirSync(join(missingPath, '..'), { recursive: true });
    writeFileSync(missingPath, `${missing}\n`);

    expect(new Set(loadMergedTips(repo, 'team-x', 'lead'))).toEqual(new Set([first, second]));
    expect(git(repo, 'for-each-ref', '--format=%(refname)', prefix)).not.toContain(missing);
    expect(git(repo, 'rev-parse', mergedTipRef(repo, 'team-x', first))).toBe(first);
    expect(git(repo, 'rev-parse', mergedTipRef(repo, 'team-x', second))).toBe(second);
    expect(loadMergedTips(repo, 'other-team', 'lead')).toEqual([first]);
  });

  it('settles a pending record only when the leader contains the merge or its reflog shows it', () => {
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', '-b', 'worker');
    writeFileSync(join(repo, 'worker.txt'), 'worker\n');
    git(repo, 'add', 'worker.txt');
    git(repo, 'commit', '-q', '-m', 'worker work');
    const tip = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'lead');

    // A merge commit that was prepared but never reached the leader.
    const pendingTree = git(repo, 'merge-tree', '--write-tree', 'lead', 'worker').split('\n')[0]!.trim();
    const pendingMerge = git(repo, 'commit-tree', pendingTree, '-p', base, '-p', tip, '-m', 'pending merge');
    expect(pinPendingMergedTip(repo, 'team-x', tip, pendingMerge)).toBe('pending');
    expect(loadMergedTips(repo, 'team-x', 'lead')).toEqual([]);
    expect(git(repo, 'for-each-ref', '--format=%(refname)', mergedTipRef(repo, 'team-x', ''))).toBe('');

    // Landed then reset: the leader reflog remembers the merge commit, so settlement keeps it.
    git(repo, 'merge', '--no-ff', '-q', '-m', 'merge worker', 'worker');
    const mergeCommit = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'reset', '-q', '--hard', base);
    expect(pinPendingMergedTip(repo, 'team-x', tip, mergeCommit)).toBe('pending');
    expect(loadMergedTips(repo, 'team-x', 'lead')).toEqual([tip]);
    expect(git(repo, 'rev-parse', mergedTipRef(repo, 'team-x', tip))).toBe(tip);

    // A settled record is not downgraded to pending before another attempt.
    expect(pinPendingMergedTip(repo, 'team-x', tip, pendingMerge)).toBe('settled');
    expect(git(repo, 'rev-parse', mergedTipRef(repo, 'team-x', tip))).toBe(tip);
  });

  it('throws when merged tip refs cannot be listed', () => {
    expect(() => loadMergedTips(nonRepo, 'team-x', 'lead')).toThrow();
  });

  it('keeps records separate for same-name teams in linked worktrees and cleanup scoped to one', () => {
    const first = git(repo, 'rev-parse', 'HEAD');
    const linkedBase = mkdtempSync(join(realpathSync(tmpdir()), 'omc-merge-tip-linked-'));
    const linked = join(linkedBase, 'worktree');
    try {
      git(repo, 'worktree', 'add', '-q', '-b', 'linked-lead', linked, 'HEAD');
      writeFileSync(join(linked, 'linked.txt'), 'linked work\n');
      git(linked, 'add', 'linked.txt');
      git(linked, 'commit', '-q', '-m', 'linked work');
      const linkedSha = git(linked, 'rev-parse', 'HEAD');
      expect(pinMergedTip(repo, 'same-team', first)).toBe(true);
      expect(pinMergedTip(linked, 'same-team', linkedSha)).toBe(true);

      expect(mergedTipRef(repo, 'same-team', first)).not.toBe(mergedTipRef(linked, 'same-team', linkedSha));
      expect(loadMergedTips(repo, 'same-team', 'lead')).toEqual([first]);
      expect(loadMergedTips(linked, 'same-team', 'linked-lead')).toEqual([linkedSha]);
      // Cleanup from a subdirectory of the workspace resolves to the same identity.
      const subdir = join(repo, 'sub');
      mkdirSync(subdir);
      removeMergedTipRefs(subdir, 'same-team');
      expect(loadMergedTips(repo, 'same-team', 'lead')).toEqual([]);
      expect(loadMergedTips(linked, 'same-team', 'linked-lead')).toEqual([linkedSha]);
      expect(existsSync(join(linked, '.git'))).toBe(true);
    } finally {
      rmSync(linkedBase, { recursive: true, force: true });
    }
  });
});

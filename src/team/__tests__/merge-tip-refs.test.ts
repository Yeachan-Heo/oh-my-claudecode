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
    expect(pinPendingMergedTip(repo, 'team-x', tip, pendingMerge, 'lead')).toBe('pending');
    expect(loadMergedTips(repo, 'team-x', 'lead')).toEqual([]);
    expect(git(repo, 'for-each-ref', '--format=%(refname)', mergedTipRef(repo, 'team-x', ''))).toBe('');

    // Landed then reset: the leader reflog remembers the merge commit, so settlement keeps it.
    git(repo, 'merge', '--no-ff', '-q', '-m', 'merge worker', 'worker');
    const mergeCommit = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'reset', '-q', '--hard', base);
    expect(pinPendingMergedTip(repo, 'team-x', tip, mergeCommit, 'lead')).toBe('pending');
    expect(loadMergedTips(repo, 'team-x', 'lead')).toEqual([tip]);
    expect(git(repo, 'rev-parse', mergedTipRef(repo, 'team-x', tip))).toBe(tip);

    // A settled record is not downgraded to pending before another attempt.
    expect(pinPendingMergedTip(repo, 'team-x', tip, pendingMerge, 'lead')).toBe('settled');
    expect(git(repo, 'rev-parse', mergedTipRef(repo, 'team-x', tip))).toBe(tip);
  });

  it('replaces an unlanded pending target and settles a landed pending record instead', () => {
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', '-b', 'worker');
    writeFileSync(join(repo, 'worker.txt'), 'worker\n');
    git(repo, 'add', 'worker.txt');
    git(repo, 'commit', '-q', '-m', 'worker work');
    const tip = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'lead');
    const tree = git(repo, 'merge-tree', '--write-tree', 'lead', 'worker').split('\n')[0]!.trim();
    const firstPending = git(repo, 'commit-tree', tree, '-p', base, '-p', tip, '-m', 'first pending merge');
    const secondPending = git(repo, 'commit-tree', tree, '-p', base, '-p', tip, '-m', 'second pending merge');
    expect(secondPending).not.toBe(firstPending);

    expect(pinPendingMergedTip(repo, 'team-x', tip, firstPending, 'lead')).toBe('pending');
    expect(pinPendingMergedTip(repo, 'team-x', tip, secondPending, 'lead')).toBe('pending');
    expect(git(repo, 'rev-parse', mergedTipRef(repo, 'team-x', tip))).toBe(secondPending);

    // The merge lands and is reset; its reflog evidence keeps the record protected.
    git(repo, 'merge', '--no-ff', '-q', '-m', 'merge worker', 'worker');
    const landedMerge = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'reset', '-q', '--hard', base);
    git(repo, 'update-ref', mergedTipRef(repo, 'team-x', tip), landedMerge);
    const thirdPending = git(repo, 'commit-tree', tree, '-p', base, '-p', tip, '-m', 'third pending merge');

    expect(pinPendingMergedTip(repo, 'team-x', tip, thirdPending, 'lead')).toBe('settled');
    expect(git(repo, 'rev-parse', mergedTipRef(repo, 'team-x', tip))).toBe(tip);
    expect(loadMergedTips(repo, 'team-x', 'lead')).toEqual([tip]);
  });

  it('reports merged-tip removal failures and succeeds once a ref lock is gone', () => {
    const sha = git(repo, 'rev-parse', 'HEAD');
    expect(pinMergedTip(repo, 'team-x', sha)).toBe(true);
    const ref = mergedTipRef(repo, 'team-x', sha);
    const gitPath = git(repo, 'rev-parse', '--git-path', ref);
    const refPath = gitPath.startsWith('/') ? gitPath : join(repo, gitPath);
    mkdirSync(join(refPath, '..'), { recursive: true });
    writeFileSync(`${refPath}.lock`, '');

    const failed = removeMergedTipRefs(repo, 'team-x');
    expect(failed.ok).toBe(false);
    expect(git(repo, 'rev-parse', ref)).toBe(sha);

    rmSync(`${refPath}.lock`, { force: true });
    expect(removeMergedTipRefs(repo, 'team-x')).toEqual({ ok: true });
    expect(git(repo, 'for-each-ref', '--format=%(refname)', mergedTipRef(repo, 'team-x', ''))).toBe('');
    // A ref that is already absent is also a successful cleanup.
    expect(removeMergedTipRefs(repo, 'team-x')).toEqual({ ok: true });
  });

  it('treats a non-Git or missing workspace as having no merged-tip refs to remove', () => {
    expect(removeMergedTipRefs(nonRepo, 'team-x')).toEqual({ ok: true });
    expect(removeMergedTipRefs(join(nonRepo, 'missing-workspace'), 'team-x')).toEqual({ ok: true });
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

// src/team/__tests__/merge-tip-refs.test.ts

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listMergedTips, mergedTipRef, pinMergedTip } from '../merge-tip-refs.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

describe('merged tip ref records', () => {
  let repo: string;
  let nonRepo: string;

  beforeEach(() => {
    nonRepo = mkdtempSync(join(realpathSync(tmpdir()), 'omc-merge-tip-nonrepo-'));
    repo = mkdtempSync(join(realpathSync(tmpdir()), 'omc-merge-tip-repo-'));
    git(repo, 'init', '-q');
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
    git(repo, 'update-ref', `${mergedTipRef('team-x', 'e'.repeat(40))}/blocker`, second);

    const missing = 'f'.repeat(40);
    const missingDir = join(repo, '.git', 'refs', 'omc', 'team-merge', 'team-x');
    mkdirSync(missingDir, { recursive: true });
    writeFileSync(join(missingDir, missing), `${missing}\n`);

    expect(new Set(listMergedTips(repo, 'team-x'))).toEqual(new Set([first, second]));
    expect(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/omc/team-merge/team-x/'))
      .not.toContain(missing);
    expect(git(repo, 'rev-parse', mergedTipRef('team-x', first))).toBe(first);
    expect(git(repo, 'rev-parse', mergedTipRef('team-x', second))).toBe(second);
    expect(listMergedTips(repo, 'other-team')).toEqual([first]);
  });

  it('throws when merged tip refs cannot be listed', () => {
    expect(() => listMergedTips(nonRepo, 'team-x')).toThrow();
  });
});

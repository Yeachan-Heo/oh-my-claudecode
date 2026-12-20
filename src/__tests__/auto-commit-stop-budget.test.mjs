/* global process */
// The Stop hook that commits the turn is killed by run.cjs at its hook timeout. The git commit inside it must give up before
// that, so the failure cleanup (unstaging the turn's files) and the notice still run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as autoCommit from '../../scripts/lib/auto-commit.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('turn commit inside the Stop hook budget', () => {
  it('gives the git commit less time than the Stop auto-commit hook timeout', () => {
    const hooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
    const entries = hooks.hooks.Stop.flatMap((group) => group.hooks);
    const entry = entries.find((hook) => hook.args?.some((arg) => arg.endsWith('/scripts/auto-commit.mjs')));
    expect(entry).toBeDefined();
    expect(autoCommit.COMMIT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(autoCommit.COMMIT_TIMEOUT_MS).toBeLessThanOrEqual((entry.timeout - 2) * 1000);
  });
});

describe('turn commit behaviour in a temporary repository', () => {
  const dirs = [];
  const saved = {};
  const identity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

  beforeAll(() => {
    for (const [name, value] of Object.entries(identity)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });

  afterAll(() => {
    for (const name of Object.keys(identity)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
  });

  function repo() {
    const dir = mkdtempSync(join(tmpdir(), 'omc-turn-commit-'));
    dirs.push(dir);
    git(dir, ['init', '-q']);
    mkdirSync(join(dir, 'pages'));
    writeFileSync(join(dir, 'a.txt'), 'base\n');
    writeFileSync(join(dir, 'pages', '[id].ts'), 'id base\n');
    writeFileSync(join(dir, 'pages', 'd.ts'), 'd base\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    return dir;
  }

  function git(dir, args) {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  }

  const turn = { sessionId: 's1', turn: 1, prompt: 'edit', startDirty: {} };

  it('commits nothing and leaves the index alone during a merge', () => {
    const dir = repo();
    git(dir, ['checkout', '-q', '-b', 'other']);
    writeFileSync(join(dir, 'a.txt'), 'other\n');
    git(dir, ['commit', '-q', '-am', 'other']);
    git(dir, ['checkout', '-q', '-']);
    writeFileSync(join(dir, 'a.txt'), 'main\n');
    git(dir, ['commit', '-q', '-am', 'main']);
    expect(() => git(dir, ['merge', '-q', 'other'])).toThrow();
    const before = git(dir, ['ls-files', '-s']);

    const outcome = autoCommit.commitTurnChanges(dir, turn);

    expect(outcome).toEqual({ committed: false, failed: false });
    expect(git(dir, ['ls-files', '-s'])).toBe(before);
    // HEAD is main on top of init; the other branch is not in HEAD's history.
    expect(git(dir, ['log', '--oneline']).split('\n')).toHaveLength(2);
  });

  it('stages and commits a file whose name has glob characters as that file only', () => {
    const dir = repo();
    writeFileSync(join(dir, 'pages', 'd.ts'), 'd user\n');
    const startDirty = autoCommit.dirtySnapshot(dir);
    writeFileSync(join(dir, 'pages', '[id].ts'), 'id agent\n');

    const outcome = autoCommit.commitTurnChanges(dir, { ...turn, startDirty });

    expect(outcome).toEqual({ committed: true, failed: false });
    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['pages/[id].ts']);
    expect(git(dir, ['status', '--porcelain'])).toContain('pages/d.ts');
  });

  it('leaves untracked credential files out of the turn commit', () => {
    const dir = repo();
    writeFileSync(join(dir, '.env'), 'TOKEN=1\n');
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    const outcome = autoCommit.commitTurnChanges(dir, turn);

    expect(outcome).toEqual({ committed: true, failed: false });
    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['a.txt']);
    expect(git(dir, ['status', '--porcelain'])).toContain('?? .env');
  });

  it('keeps the user staged files staged when a git hook refuses the commit', () => {
    const dir = repo();
    writeFileSync(join(dir, 'staged.txt'), 'staged\n');
    git(dir, ['add', 'staged.txt']);
    writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(dir, '.git', 'hooks', 'pre-commit'), 0o755);
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    const outcome = autoCommit.commitTurnChanges(dir, turn);

    expect(outcome).toEqual({ committed: false, failed: true });
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('staged.txt');
  });

  it('gives up on a commit that runs past the budget and leaves the index clean', () => {
    const dir = repo();
    writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nsleep 3\n');
    chmodSync(join(dir, '.git', 'hooks', 'pre-commit'), 0o755);
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    const outcome = autoCommit.commitTurnChanges(dir, { ...turn, budgetMs: 300 });

    expect(outcome).toEqual({ committed: false, failed: true });
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('');
  });
});

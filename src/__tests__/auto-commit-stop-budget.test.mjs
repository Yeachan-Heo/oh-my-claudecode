/* global process */
// The Stop hook that commits the turn is killed by run.cjs at its hook timeout. The git commit inside it must give up before
// that, so the failure cleanup (unstaging the turn's files) and the notice still run.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as autoCommit from '../../scripts/lib/auto-commit.mjs';

// Reads of HEAD made by the turn commit: `pass` reads run for real, then `fail` reads throw as a timed-out git call does.
const headReads = vi.hoisted(() => ({ pass: 0, fail: 0 }));
// The arguments of every git call, to check what the turn commit hands to git.
const gitCalls = vi.hoisted(() => []);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  const execFileSync = (file, args, options) => {
    if (file === 'git') gitCalls.push(args);
    if (file === 'git' && args[0] === 'rev-parse' && args[1] === '--verify' && args[3] === 'HEAD') {
      if (headReads.pass > 0) headReads.pass -= 1;
      else if (headReads.fail > 0) {
        headReads.fail -= 1;
        throw Object.assign(new Error('git rev-parse timed out'), { code: 'ETIMEDOUT' });
      }
    }
    return actual.execFileSync(file, args, options);
  };
  return { ...actual, execFileSync };
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// scripts/lib/hook-timeout.cjs: run.cjs ends a Windows hook this much before the manifest timeout.
const WINDOWS_TIMEOUT_CUSHION_MS = 1500;
// scripts/lib/hook-timeout.cjs: WINDOWS_GENERIC_STARTUP_MS, the hook process start on Windows.
const WINDOWS_HOOK_START_MS = 600;

describe('turn commit inside the Stop hook budget', () => {
  it('gives the git commit less time than the Stop auto-commit hook timeout', () => {
    const hooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
    const entries = hooks.hooks.Stop.flatMap((group) => group.hooks);
    const entry = entries.find((hook) => hook.args?.some((arg) => arg.endsWith('/scripts/auto-commit.mjs')));
    expect(entry).toBeDefined();
    expect(autoCommit.COMMIT_TIMEOUT_MS).toBeGreaterThan(0);
    // The budget, the index restore after a failure and the Windows hook start must fit the Windows kill point.
    expect(autoCommit.COMMIT_TIMEOUT_MS + autoCommit.RESTORE_TIMEOUT_MS + WINDOWS_HOOK_START_MS).toBeLessThanOrEqual(
      entry.timeout * 1000 - WINDOWS_TIMEOUT_CUSHION_MS,
    );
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

  afterEach(() => {
    headReads.pass = 0;
    headReads.fail = 0;
    gitCalls.length = 0;
  });

  it('commits a rename and a deletion by their paths', () => {
    const dir = repo();
    git(dir, ['mv', 'a.txt', 'renamed.txt']);
    rmSync(join(dir, 'pages', 'd.ts'));

    expect(autoCommit.commitTurnChanges(dir, turn)).toEqual({ committed: true, failed: false });
    expect(git(dir, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').sort()).toEqual(['pages/[id].ts', 'renamed.txt']);
  });

  it.skipIf(process.platform === 'win32')('skips a nested repository and a directory symlink, and commits the file beside them', () => {
    const dir = repo();
    git(dir, ['init', '-q', 'nested']);
    symlinkSync(join(dir, 'pages'), join(dir, 'link'), 'dir');
    writeFileSync(join(dir, 'a.txt'), 'turn edit\n');

    expect(autoCommit.commitTurnChanges(dir, turn)).toEqual({ committed: true, failed: false });
    const files = git(dir, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n');
    expect(files).toContain('a.txt');
    expect(files).toContain('link');
    expect(files.some((file) => file.startsWith('nested'))).toBe(false);
    expect(git(dir, ['status', '--porcelain'])).toContain('?? nested/');
  });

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

  it('leaves an untracked file of the turn start out of the turn commit, even when the agent stages it with git add -A', () => {
    const dir = repo();
    writeFileSync(join(dir, 'notes.txt'), 'user notes\n');
    const startDirty = autoCommit.dirtySnapshot(dir);
    git(dir, ['add', '-A']);
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    const outcome = autoCommit.commitTurnChanges(dir, { ...turn, startDirty });

    expect(outcome).toEqual({ committed: true, failed: false });
    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['a.txt']);
  });

  it.each([
    ['git add -A', ['add', '-A']],
    ['git add -N', ['add', '-N', 'notes.txt', '.env']],
  ])('keeps a file untracked at the turn start, which the agent then added with %s, out of every commit', (_how, stage) => {
    const dir = repo();
    writeFileSync(join(dir, 'notes.txt'), 'user notes\n');
    writeFileSync(join(dir, '.env'), 'TOKEN=user\n');
    const startDirty = autoCommit.dirtySnapshot(dir);
    git(dir, stage);
    writeFileSync(join(dir, 'a.txt'), 'agent\n');
    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty })).toEqual({ committed: true, failed: false });

    // The next turn's first write saves the user's dirty files; the two files must stay out of that commit too.
    const nextStart = autoCommit.dirtySnapshot(dir);
    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: false, failed: false });
    writeFileSync(join(dir, 'b.txt'), 'agent again\n');
    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty: nextStart })).toEqual({ committed: true, failed: false });

    const committed = git(dir, ['log', '--format=', '--name-only', 'HEAD']).split('\n');
    expect(committed).toEqual(expect.arrayContaining(['a.txt', 'b.txt']));
    expect(committed).not.toContain('notes.txt');
    expect(committed).not.toContain('.env');
    expect(git(dir, ['ls-files']).split('\n')).toEqual(expect.arrayContaining(['.env', 'notes.txt']));
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('user notes\n');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('TOKEN=user\n');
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

  it('leaves a file added to the index and deleted from disk out of the turn commit', () => {
    const dir = repo();
    writeFileSync(join(dir, 'staged.txt'), 'staged\n');
    git(dir, ['add', 'staged.txt']);
    rmSync(join(dir, 'staged.txt'));
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    expect(autoCommit.commitTurnChanges(dir, turn)).toEqual({ committed: true, failed: false });
    expect(git(dir, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')).not.toContain('staged.txt');
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('staged.txt');
  });

  it('hashes all dirty tracked files in one git call', () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'a user\n');
    writeFileSync(join(dir, 'pages', 'd.ts'), 'd user\n');
    writeFileSync(join(dir, 'pages', '[id].ts'), 'id user\n');
    gitCalls.length = 0;

    const snapshot = autoCommit.dirtySnapshot(dir);

    expect(Object.keys(snapshot).sort()).toEqual(['a.txt', 'pages/[id].ts', 'pages/d.ts']);
    expect(gitCalls.filter((args) => args[0] === 'hash-object')).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('hashes a name that starts with a quote or ends with a carriage return as that file', () => {
    const dir = repo();
    const names = ['x.txt', '"x.txt"', 'Icon\r'];
    for (const name of names) writeFileSync(join(dir, name), `${name} base\n`);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'names']);
    for (const name of ['"x.txt"', 'Icon\r']) writeFileSync(join(dir, name), `${name} user\n`);

    const snapshot = autoCommit.dirtySnapshot(dir);

    expect(Object.keys(snapshot).sort()).toEqual(['"x.txt"', 'Icon\r'].sort());
    for (const name of ['"x.txt"', 'Icon\r']) expect(snapshot[name]).toBe(git(dir, ['hash-object', '--', name]));
  });

  it('gives the turn pathspecs to git on stdin, not in argv, for added, removed and committed paths', () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'agent\n');
    rmSync(join(dir, 'pages', 'd.ts'));
    gitCalls.length = 0;

    expect(autoCommit.commitTurnChanges(dir, turn)).toEqual({ committed: true, failed: false });
    const staging = gitCalls.filter((args) => ['add', 'rm', 'commit'].includes(args[0]));
    expect(staging.map((args) => args[0])).toEqual(['add', 'rm', 'commit']);
    for (const args of staging) {
      expect(args.join(' ')).not.toContain('a.txt');
      expect(args.join(' ')).not.toContain('pages/d.ts');
    }
    expect(git(dir, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')).not.toContain('pages/d.ts');
  });

  it('fails without staging when HEAD cannot be read before the commit', () => {
    const dir = repo();
    writeFileSync(join(dir, 'a.txt'), 'agent\n');
    const head = git(dir, ['rev-parse', 'HEAD']);
    headReads.fail = 1;

    const outcome = autoCommit.commitTurnChanges(dir, { ...turn, budgetMs: 5000 });

    expect(outcome).toEqual({ committed: false, failed: true });
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it('fails, and does not report a commit, when HEAD cannot be read after a refused commit', () => {
    const dir = repo();
    writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(dir, '.git', 'hooks', 'pre-commit'), 0o755);
    writeFileSync(join(dir, 'a.txt'), 'agent\n');
    const head = git(dir, ['rev-parse', 'HEAD']);
    headReads.pass = 1;
    headReads.fail = 1;

    const outcome = autoCommit.commitTurnChanges(dir, { ...turn, budgetMs: 5000 });

    expect(outcome).toEqual({ committed: false, failed: true });
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(head);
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

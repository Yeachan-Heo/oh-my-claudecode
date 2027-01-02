/* global process */
// The Stop hook that commits the turn is killed by run.cjs at its hook timeout. The git commit inside it must give up before
// that, so the failure cleanup (unstaging the turn's files) and the notice still run.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    // The git helper prefixes -c core.fsmonitor=false; the subcommand is what these checks read.
    const sub = file === 'git' && args[0] === '-c' && args[1] === 'core.fsmonitor=false' ? args.slice(2) : args;
    if (file === 'git') gitCalls.push(sub);
    if (file === 'git' && sub[0] === 'rev-parse' && sub[1] === '--verify' && sub[3] === 'HEAD') {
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

  function git(dir, args, input) {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', input }).trim();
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

  it('names no left-out file when git cannot read the status or HEAD, or the time is over', () => {
    const dir = repo();
    writeFileSync(join(dir, 'b.pem'), 'x\n');
    expect(autoCommit.leftOutFiles(dir, {})).toEqual(['b.pem']);
    const later = Date.now() + 60_000;
    // A leading colon is pathspec syntax unless git is told to read names literally.
    const many = Array.from({ length: 150 }, (_, n) => `k${n}.pem`);
    expect(autoCommit.notInHead(dir, ['a.txt', ':a.txt', ...many, 'pages/d.ts'], later)).toEqual([':a.txt', ...many]);
    expect(autoCommit.notInHead(dir, ['b.pem'], Date.now() - 1)).toEqual([]);

    writeFileSync(join(dir, '.git', 'index'), 'not an index');
    expect(autoCommit.leftOutFiles(dir, {})).toEqual([]);
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/none\n');
    expect(autoCommit.notInHead(dir, ['b.pem'], later)).toEqual(['b.pem']);
    writeFileSync(join(dir, '.git', 'HEAD'), 'no ref');
    expect(autoCommit.notInHead(dir, ['b.pem'], later)).toEqual([]);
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
    writeFileSync(join(dir, 'notes.txt'), 'user notes, edited\n');
    writeFileSync(join(dir, '.env'), 'TOKEN=edited\n');
    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: false, failed: false });
    writeFileSync(join(dir, 'b.txt'), 'agent again\n');
    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty: nextStart })).toEqual({ committed: true, failed: false });

    const committed = git(dir, ['log', '--format=', '--name-only', 'HEAD']).split('\n');
    expect(committed).toEqual(expect.arrayContaining(['a.txt', 'b.txt']));
    expect(committed).not.toContain('notes.txt');
    expect(committed).not.toContain('.env');
    expect(git(dir, ['ls-files']).split('\n')).toEqual(expect.arrayContaining(['.env', 'notes.txt']));
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('user notes, edited\n');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('TOKEN=edited\n');
  });

  it('leaves a rename the user made before the turn out of both commits, with the untracked file that took its old name', () => {
    const dir = repo();
    writeFileSync(join(dir, 'config.json'), 'base\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'config']);
    git(dir, ['mv', 'config.json', 'config.example.json']);
    writeFileSync(join(dir, 'config.json'), 'REAL-SECRET\n');
    const startDirty = autoCommit.dirtySnapshot(dir);
    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: false, failed: false });
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty })).toEqual({ committed: true, failed: false });

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['a.txt']);
    expect(git(dir, ['show', 'HEAD:config.json'])).toBe('base');
    expect(() => git(dir, ['cat-file', '-e', 'HEAD:config.example.json'])).toThrow();
    expect(git(dir, ['diff', '--cached', '--name-status', '--no-renames']).split('\n').sort()).toEqual(['A\tconfig.example.json', 'D\tconfig.json']);
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe('REAL-SECRET\n');
    expect(readFileSync(join(dir, 'config.example.json'), 'utf8')).toBe('base\n');
  });

  it('leaves a file the user moved and marked with git add -N out of both commits, also after the agent edits it', () => {
    const dir = repo();
    renameSync(join(dir, 'a.txt'), join(dir, 'moved.txt'));
    git(dir, ['add', '-N', 'moved.txt']);
    const startDirty = autoCommit.dirtySnapshot(dir);
    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: false, failed: false });
    writeFileSync(join(dir, 'moved.txt'), 'agent\n');
    writeFileSync(join(dir, 'pages', 'd.ts'), 'agent\n');

    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty })).toEqual({ committed: true, failed: false });

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['pages/d.ts']);
    const status = git(dir, ['status', '--porcelain']);
    expect(status).toContain('A moved.txt');
    expect(status).toContain('D a.txt');
    expect(readFileSync(join(dir, 'moved.txt'), 'utf8')).toBe('agent\n');
  });

  it('leaves a rename whose content the user rewrote out of both commits, also after the agent edits it', () => {
    const dir = repo();
    git(dir, ['mv', 'a.txt', 'renamed.txt']);
    writeFileSync(join(dir, 'renamed.txt'), 'user rewrite\n');
    git(dir, ['add', 'renamed.txt']);
    const startDirty = autoCommit.dirtySnapshot(dir);
    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: false, failed: false });
    writeFileSync(join(dir, 'renamed.txt'), 'agent edit\n');
    writeFileSync(join(dir, 'pages', 'd.ts'), 'agent\n');

    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty })).toEqual({ committed: true, failed: false });

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['pages/d.ts']);
    expect(git(dir, ['show', 'HEAD:a.txt'])).toBe('base');
    expect(git(dir, ['diff', '--cached', '--name-status', '--no-renames']).split('\n').sort()).toEqual(['A\trenamed.txt', 'D\ta.txt']);
    expect(readFileSync(join(dir, 'renamed.txt'), 'utf8')).toBe('agent edit\n');
  });

  it('leaves a file the user staged with git add out of both commits, also after the agent edits it', () => {
    const dir = repo();
    writeFileSync(join(dir, 'feature.js'), 'user feature\n');
    git(dir, ['add', 'feature.js']);
    const startDirty = autoCommit.dirtySnapshot(dir);
    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: false, failed: false });
    writeFileSync(join(dir, 'feature.js'), 'agent edit\n');
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty })).toEqual({ committed: true, failed: false });

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['a.txt']);
    expect(() => git(dir, ['cat-file', '-e', 'HEAD:feature.js'])).toThrow();
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('feature.js');
    expect(readFileSync(join(dir, 'feature.js'), 'utf8')).toBe('agent edit\n');
  });

  it('saves the other changed tracked file and leaves a rename whose target the user deleted out of both commits', () => {
    const dir = repo();
    git(dir, ['mv', 'a.txt', 'c.txt']);
    rmSync(join(dir, 'c.txt'));
    writeFileSync(join(dir, 'pages', 'd.ts'), 'user d\n');
    const startDirty = autoCommit.dirtySnapshot(dir);

    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: true, failed: false });
    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['pages/d.ts']);
    expect(git(dir, ['show', 'HEAD:pages/d.ts'])).toBe('user d');
    writeFileSync(join(dir, 'pages', '[id].ts'), 'agent\n');

    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty })).toEqual({ committed: true, failed: false });

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['pages/[id].ts']);
    expect(git(dir, ['show', 'HEAD:a.txt'])).toBe('base');
    expect(() => git(dir, ['cat-file', '-e', 'HEAD:c.txt'])).toThrow();
    expect(git(dir, ['diff', '--cached', '--name-status', '--no-renames']).split('\n').sort()).toEqual(['A\tc.txt', 'D\ta.txt']);
    expect(() => readFileSync(join(dir, 'a.txt'))).toThrow();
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

  it('keeps a deletion out of the save commit while the status holds a submodule addition', () => {
    const dir = repo();
    const sub = join(dir, 'vendor', 'lib');
    mkdirSync(sub, { recursive: true });
    git(sub, ['init', '-q']);
    git(sub, ['commit', '-q', '--allow-empty', '-m', 'sub']);
    git(dir, ['add', 'vendor/lib']);
    rmSync(join(dir, 'pages', 'd.ts'));

    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: false, failed: false });
    expect(git(dir, ['show', 'HEAD:pages/d.ts'])).toBe('d base');
  });

  it('saves a deletion of a tracked file while the status holds no addition', () => {
    const dir = repo();
    rmSync(join(dir, 'pages', 'd.ts'));

    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: true, failed: false });
    expect(git(dir, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')).not.toContain('pages/d.ts');
  });

  it('keeps a tracked file the user removed from the index out of the save commit when an untracked file has its name', () => {
    const dir = repo();
    git(dir, ['rm', '-q', '--cached', 'a.txt']);
    writeFileSync(join(dir, 'a.txt'), 'untracked\n');

    expect(autoCommit.saveDirtyTracked(dir)).toEqual({ saved: false, failed: false });
    expect(git(dir, ['show', 'HEAD:a.txt'])).toBe('base');
  });

  it('leaves a file added to the index and deleted from disk at the turn start out of the turn commit, also when the agent writes it again', () => {
    const dir = repo();
    writeFileSync(join(dir, 'staged.txt'), 'staged\n');
    git(dir, ['add', 'staged.txt']);
    rmSync(join(dir, 'staged.txt'));
    const startDirty = autoCommit.dirtySnapshot(dir);
    writeFileSync(join(dir, 'staged.txt'), 'agent\n');
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty })).toEqual({ committed: true, failed: false });

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['a.txt']);
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('staged.txt');
  });

  it('leaves a credential file the agent adds with git add out of the turn commit', () => {
    const dir = repo();
    const startDirty = autoCommit.dirtySnapshot(dir);
    writeFileSync(join(dir, '.env'), 'TOKEN=agent\n');
    git(dir, ['add', '-A']);
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty })).toEqual({ committed: true, failed: false });

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['a.txt']);
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('.env');
  });

  it.each([
    ['AA', [2, 3]],
    ['AU', [2]],
  ])('commits the resolution of an unmerged %s path that HEAD has', (code, stages) => {
    const dir = repo();
    writeFileSync(join(dir, 'c.txt'), 'head\n');
    git(dir, ['add', 'c.txt']);
    git(dir, ['commit', '-q', '-m', 'c']);
    const blob = git(dir, ['rev-parse', 'HEAD:c.txt']);
    git(dir, ['rm', '-q', '--cached', 'c.txt']);
    git(dir, ['update-index', '--index-info'], stages.map((stage) => `100644 ${blob} ${stage}\tc.txt\n`).join(''));
    expect(git(dir, ['status', '--porcelain'])).toContain(`${code} c.txt`);
    const startDirty = autoCommit.dirtySnapshot(dir);
    writeFileSync(join(dir, 'c.txt'), 'resolved\n');
    git(dir, ['add', 'c.txt']);
    writeFileSync(join(dir, 'a.txt'), 'agent\n');

    expect(autoCommit.commitTurnChanges(dir, { ...turn, startDirty })).toEqual({ committed: true, failed: false });

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n')).toEqual(['a.txt', 'c.txt']);
    expect(git(dir, ['show', 'HEAD:c.txt'])).toBe('resolved');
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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createPostMergeSuppressedHookDir } from '../merge-config.js';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeValidator(path: string, log: string, mode = 0o755, exitCode = 1): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, ['#!/bin/sh', 'echo validator-ran >&2', `echo validator >> ${JSON.stringify(log)}`, `exit ${exitCode}`, ''].join('\n'), { mode });
}

type HookSetup = { tracked(root: string): string[]; untracked(root: string, writeHook: (path: string) => void): void };

/** Ways a hook can work in the leader while the merge checkout lacks a part of it. All use `.hooks` as hooks path. */
const SETUPS: Array<[string, HookSetup]> = [
  ['a tracked link to an untracked file', {
    tracked: (root) => link(root, '../validator', '.hooks/pre-merge-commit'),
    untracked: (root, writeHook) => writeHook(join(root, 'validator')),
  }],
  ['a tracked link to a chain of untracked links', {
    tracked: (root) => link(root, '../validator', '.hooks/pre-merge-commit'),
    untracked: (root, writeHook) => {
      writeHook(join(root, 'private', 'validator'));
      link(root, 'private/validator', 'second');
      link(root, 'second', 'validator');
    },
  }],
  ['a tracked link into an untracked linked folder', {
    tracked: (root) => link(root, '../tools/validator', '.hooks/pre-merge-commit'),
    untracked: (root, writeHook) => {
      writeHook(join(root, 'private', 'validator'));
      link(root, 'private', 'tools');
    },
  }],
  ['a tracked folder link to an untracked linked folder', {
    tracked: (root) => link(root, 'tools', '.hooks'),
    untracked: (root, writeHook) => {
      writeHook(join(root, 'private', 'pre-merge-commit'));
      link(root, 'private', 'tools');
    },
  }],
  ['an untracked folder', {
    tracked: () => [],
    untracked: (root, writeHook) => writeHook(join(root, '.hooks', 'pre-merge-commit')),
  }],
  ['an untracked file in a tracked folder', {
    tracked: (root) => {
      mkdirSync(join(root, '.hooks'));
      writeFileSync(join(root, '.hooks', 'README'), 'hooks\n');
      return ['.hooks/README'];
    },
    untracked: (root, writeHook) => writeHook(join(root, '.hooks', 'pre-merge-commit')),
  }],
  ['an untracked link to a folder in the repository', {
    tracked: () => [],
    untracked: (root, writeHook) => {
      writeHook(join(root, 'private', 'pre-merge-commit'));
      link(root, 'private', '.hooks');
    },
  }],
  ['an untracked link to a folder outside the repository', {
    tracked: () => [],
    untracked: (root, writeHook) => {
      const shared = mkdtempSync(join(tmpdir(), 'omc-shared-hooks-'));
      tempDirs.push(shared);
      writeHook(join(shared, 'pre-merge-commit'));
      link(root, shared, '.hooks');
    },
  }],
];
const SETUP_CASES = SETUPS.flatMap(([name, setup]) => ([['passes', 0], ['rejects', 1]] as const).map(
  ([result, exitCode]) => [name, result, setup, exitCode] as const,
));

function link(root: string, target: string, path: string): string[] {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  symlinkSync(target, join(root, path));
  return [path];
}

function initLeader(): { root: string; leader: string; scratch: string; log: string } {
  const root = mkdtempSync(join(tmpdir(), 'omc-hook-link-'));
  tempDirs.push(root);
  const leader = join(root, 'leader');
  mkdirSync(leader);
  git(leader, 'init', '-q', '-b', 'main');
  git(leader, 'config', 'user.name', 't');
  git(leader, 'config', 'user.email', 't@t');
  writeFileSync(join(leader, 'a.txt'), 'a\n');
  return { root, leader, scratch: join(root, 'scratch'), log: join(root, 'validator.log') };
}

function commitLeader(leader: string, scratch: string): string {
  git(leader, 'add', '.');
  git(leader, 'commit', '-qm', 'base');
  const sha = git(leader, 'rev-parse', 'HEAD');
  git(leader, 'worktree', 'add', '-q', '--detach', scratch, sha);
  git(leader, 'config', 'core.hooksPath', '.hooks');
  return sha;
}

function runWrapper(leader: string, sha: string, scratch: string) {
  const hooks = createPostMergeSuppressedHookDir({ source: { checkout: leader, leaderSha: sha } });
  tempDirs.push(hooks);
  return spawnSync(join(hooks, 'pre-merge-commit'), [], { cwd: scratch, encoding: 'utf-8' });
}

describe.skipIf(process.platform === 'win32')('dangling hook links through the merge hook wrapper', () => {
  it.each(SETUP_CASES)('runs %s whose validator %s', (_name, _result, setup, exitCode) => {
    const { leader, scratch, log } = initLeader();
    setup.tracked(leader);
    const sha = commitLeader(leader, scratch);
    setup.untracked(leader, (path) => writeValidator(path, log, 0o755, exitCode));

    const result = runWrapper(leader, sha, scratch);

    expect(result.stderr).toBe('validator-ran\n');
    expect(result.status).toBe(exitCode);
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
  });

  it('runs an untracked hook when the merge deletes the tracked files of its folder', () => {
    const { leader, scratch, log } = initLeader();
    mkdirSync(join(leader, '.hooks'));
    writeFileSync(join(leader, '.hooks', 'README'), 'hooks\n');
    const sha = commitLeader(leader, scratch);
    writeValidator(join(leader, '.hooks', 'pre-merge-commit'), log);
    rmSync(join(scratch, '.hooks'), { recursive: true });

    expect(runWrapper(leader, sha, scratch).status).toBe(1);
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
  });

  it.each([
    ['nothing for a hook that only the commit of the source has', 'hook', 0],
    ['nothing for a hook behind a folder link that only the commit of the source has', 'link', 0],
    ['an untracked hook beside a file that only the commit of the source has', 'untracked', 1],
  ])('runs %s, when the source is detached at an older commit than the leader', (_name, how, status) => {
    const { leader, scratch, log } = initLeader();
    const hook = join(leader, how === 'link' ? 'tools' : '.hooks', 'pre-merge-commit');
    if (how === 'link') link(leader, 'tools', '.hooks');
    if (how === 'untracked') {
      mkdirSync(join(leader, '.hooks'));
      writeFileSync(join(leader, '.hooks', 'README'), 'hooks\n');
    } else {
      writeValidator(hook, log);
    }
    commitLeader(leader, scratch);
    git(leader, 'checkout', '-q', '--detach');
    if (how === 'untracked') writeValidator(hook, log);
    git(scratch, 'rm', '-qr', '.hooks');
    git(scratch, 'commit', '-qm', 'delete the hooks');

    const result = runWrapper(leader, git(scratch, 'rev-parse', 'HEAD'), scratch);

    expect(result.status).toBe(status);
    expect(existsSync(log)).toBe(status === 1);
  });

  it('runs nothing when the merge replaces a hooks folder link with a folder without the hook', () => {
    const { leader, scratch, log } = initLeader();
    link(leader, 'private-hooks', '.hooks');
    const sha = commitLeader(leader, scratch);
    writeValidator(join(leader, 'private-hooks', 'pre-merge-commit'), log);
    rmSync(join(scratch, '.hooks'));
    mkdirSync(join(scratch, '.hooks'));

    const result = runWrapper(leader, sha, scratch);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  it('runs a tracked hook link to an untracked validator file from the leader', () => {
    const { leader, scratch, log } = initLeader();
    mkdirSync(join(leader, '.hooks'));
    symlinkSync('../private-validator', join(leader, '.hooks', 'pre-merge-commit'));
    git(leader, 'add', '--', '.hooks/pre-merge-commit');
    const sha = commitLeader(leader, scratch);
    writeValidator(join(leader, 'private-validator'), log);

    const result = runWrapper(leader, sha, scratch);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('validator-ran');
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
  });

  it('runs a tracked hooks folder link to an untracked validator folder from the leader', () => {
    const { leader, scratch, log } = initLeader();
    symlinkSync('private-hooks', join(leader, '.hooks'));
    git(leader, 'add', '--', '.hooks');
    const sha = commitLeader(leader, scratch);
    writeValidator(join(leader, 'private-hooks', 'pre-merge-commit'), log);

    const result = runWrapper(leader, sha, scratch);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('validator-ran');
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
  });

  it('runs a chain of tracked links to an untracked validator from the leader', () => {
    const { leader, scratch, log } = initLeader();
    mkdirSync(join(leader, '.hooks'));
    symlinkSync('../link-two', join(leader, '.hooks', 'pre-merge-commit'));
    symlinkSync('private-validator', join(leader, 'link-two'));
    git(leader, 'add', '--', '.hooks/pre-merge-commit', 'link-two');
    const sha = commitLeader(leader, scratch);
    writeValidator(join(leader, 'private-validator'), log);

    const result = runWrapper(leader, sha, scratch);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('validator-ran');
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
  });

  it('runs an absolute tracked hook link target', () => {
    const { leader, scratch, log } = initLeader();
    const target = join(leader, 'private-validator');
    mkdirSync(join(leader, '.hooks'));
    symlinkSync(target, join(leader, '.hooks', 'pre-merge-commit'));
    git(leader, 'add', '--', '.hooks/pre-merge-commit');
    const sha = commitLeader(leader, scratch);
    writeValidator(target, log);

    const result = runWrapper(leader, sha, scratch);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('validator-ran');
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
  });

  it.each([
    ['hook link', (leader: string, scratch: string) => {
      mkdirSync(join(leader, '.hooks'));
      symlinkSync('../private-validator', join(leader, '.hooks', 'pre-merge-commit'));
      git(leader, 'add', '--', '.hooks/pre-merge-commit');
      return () => {
        rmSync(join(scratch, '.hooks', 'pre-merge-commit'));
        symlinkSync('../other-missing', join(scratch, '.hooks', 'pre-merge-commit'));
      };
    }],
    ['hooks folder link', (leader: string, scratch: string) => {
      symlinkSync('private-hooks', join(leader, '.hooks'));
      git(leader, 'add', '--', '.hooks');
      return () => {
        rmSync(join(scratch, '.hooks'));
        symlinkSync('other-missing', join(scratch, '.hooks'));
      };
    }],
  ])('stops the merge when the merge changes a dangling %s', (_label, arrange) => {
    const { leader, scratch, log } = initLeader();
    const mutate = arrange(leader, scratch);
    const sha = commitLeader(leader, scratch);
    writeValidator(join(leader, 'private-validator'), log);
    mkdirSync(join(leader, 'private-hooks'), { recursive: true });
    writeValidator(join(leader, 'private-hooks', 'pre-merge-commit'), log);
    mutate();

    const result = runWrapper(leader, sha, scratch);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('omc:');
    expect(result.stderr).toContain('dangling');
    expect(existsSync(log)).toBe(false);
  });

  it.each([
    ['hook link', (leader: string, scratch: string) => {
      mkdirSync(join(leader, '.hooks'));
      symlinkSync('../private-validator', join(leader, '.hooks', 'pre-merge-commit'));
      git(leader, 'add', '--', '.hooks/pre-merge-commit');
      return () => rmSync(join(scratch, '.hooks', 'pre-merge-commit'));
    }],
    ['hooks folder link', (leader: string, scratch: string) => {
      symlinkSync('private-hooks', join(leader, '.hooks'));
      git(leader, 'add', '--', '.hooks');
      return () => rmSync(join(scratch, '.hooks'));
    }],
  ])('does not run a %s the merge deleted', (_label, arrange) => {
    const { leader, scratch, log } = initLeader();
    const mutate = arrange(leader, scratch);
    const sha = commitLeader(leader, scratch);
    writeValidator(join(leader, 'private-validator'), log);
    mkdirSync(join(leader, 'private-hooks'), { recursive: true });
    writeValidator(join(leader, 'private-hooks', 'pre-merge-commit'), log);
    mutate();

    const result = runWrapper(leader, sha, scratch);

    expect(result.status).toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  it.each([
    ['hook link', (leader: string) => {
      mkdirSync(join(leader, '.hooks'));
      symlinkSync('../absent-validator', join(leader, '.hooks', 'pre-merge-commit'));
      git(leader, 'add', '--', '.hooks/pre-merge-commit');
    }],
    ['hooks folder link', (leader: string) => {
      symlinkSync('absent-hooks', join(leader, '.hooks'));
      git(leader, 'add', '--', '.hooks');
    }],
  ])('ignores a %s that is dangling in the leader too', (_label, arrange) => {
    const { leader, scratch, log } = initLeader();
    arrange(leader);
    const sha = commitLeader(leader, scratch);

    const result = runWrapper(leader, sha, scratch);

    expect(result.status).toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  it('runs a linked validator when the leader path goes through a symlink', () => {
    const { root, leader, scratch, log } = initLeader();
    mkdirSync(join(leader, '.hooks'));
    symlinkSync('../private-validator', join(leader, '.hooks', 'pre-merge-commit'));
    const sha = commitLeader(leader, scratch);
    writeValidator(join(leader, 'private-validator'), log);
    symlinkSync('leader', join(root, 'leader-link'));

    const result = runWrapper(join(root, 'leader-link'), sha, scratch);

    expect(result.stderr).toContain('validator-ran');
    expect(result.status).toBe(1);
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
  });

  it.each([
    ['ignores', 'nothing in the leader', false, 0],
    ['stops the merge for', 'an untracked file in the leader', true, 1],
  ])('%s a new dangling hook link that leads to %s', (_action, _target, present, status) => {
    const { leader, scratch, log } = initLeader();
    const sha = commitLeader(leader, scratch);
    if (present) writeValidator(join(leader, 'private-validator'), log);
    mkdirSync(join(scratch, '.hooks'));
    symlinkSync('../private-validator', join(scratch, '.hooks', 'pre-merge-commit'));

    const result = runWrapper(leader, sha, scratch);

    expect(result.status).toBe(status);
    expect(result.stderr.includes('dangling')).toBe(present);
    expect(existsSync(log)).toBe(false);
  });

  it('ignores a dangling link whose untracked target is not executable in the leader', () => {
    const { leader, scratch, log } = initLeader();
    mkdirSync(join(leader, '.hooks'));
    symlinkSync('../private-validator', join(leader, '.hooks', 'pre-merge-commit'));
    git(leader, 'add', '--', '.hooks/pre-merge-commit');
    const sha = commitLeader(leader, scratch);
    writeValidator(join(leader, 'private-validator'), log, 0o644);

    const result = runWrapper(leader, sha, scratch);

    expect(result.status).toBe(0);
    expect(existsSync(log)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('dangling hook links through the full merge path', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it.each(SETUP_CASES)('runs %s whose validator %s the merge', async (_name, _result, setup, exitCode) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'setup-validator.log');
    const tracked = setup.tracked(repoRoot);
    if (tracked.length > 0) {
      git(repoRoot, 'add', '--', ...tracked);
      git(repoRoot, 'commit', '-m', 'track hook files');
    }
    setup.untracked(repoRoot, (path) => writeValidator(path, log, 0o755, exitCode));
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.hooks');

    const handle = await start();
    await handle.registerWorker(worker.name, git(repoRoot, 'rev-parse', 'HEAD'));
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(exitCode);
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
  });

  it.each([
    ['relative', false],
    ['absolute', true],
  ])('runs a tracked hook link to an untracked validator and blocks the merge with a %s hooks path', async (_label, absolute) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'linked-file-validator.log');
    mkdirSync(join(repoRoot, '.hooks'));
    symlinkSync('../private-validator', join(repoRoot, '.hooks', 'pre-merge-commit'));
    git(repoRoot, 'add', '--', '.hooks/pre-merge-commit');
    git(repoRoot, 'commit', '-m', 'track hook link');
    writeValidator(join(repoRoot, 'private-validator'), log);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', absolute ? join(repoRoot, '.hooks') : '.hooks');
    const base = git(repoRoot, 'rev-parse', 'HEAD');

    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('merges when the leader deleted a rejecting hook that a detached main checkout still has', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'deleted-validator.log');
    writeValidator(join(repoRoot, '.hooks', 'pre-merge-commit'), log);
    git(repoRoot, 'add', '--', '.hooks');
    git(repoRoot, 'commit', '-m', 'track hook');
    const old = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'rm', '-qr', '.hooks');
    git(repoRoot, 'commit', '-m', 'delete hook');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    git(repoRoot, 'checkout', '--detach', old);
    git(repoRoot, 'config', 'core.hooksPath', '.hooks');

    const handle = await start();
    await handle.registerWorker(worker.name, git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`));
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  it('runs a tracked hooks folder link to an untracked validator and blocks the merge', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'linked-folder-validator.log');
    symlinkSync('private-hooks', join(repoRoot, '.hooks'));
    git(repoRoot, 'add', '--', '.hooks');
    git(repoRoot, 'commit', '-m', 'track hooks link');
    writeValidator(join(repoRoot, 'private-hooks', 'pre-merge-commit'), log);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.hooks');
    const base = git(repoRoot, 'rev-parse', 'HEAD');

    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(readFileSync(log, 'utf8')).toBe('validator\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });
});

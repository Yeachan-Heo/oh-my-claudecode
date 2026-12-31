import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostMergeSuppressedHookDir } from '../merge-config.js';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
import { createCommandCwdHelpers } from './helpers/leader-command-cwd-fixture.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('merge hook wrapper link targets', () => {
  it('preserves trailing newlines in tracked hook link targets', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-hook-newline-'));
    tempDirs.push(root);
    const leader = join(root, 'leader');
    const scratch = join(root, 'scratch');
    const trackedLog = join(root, 'tracked.log');
    const rejectLog = join(root, 'reject.log');
    mkdirSync(leader);
    git(leader, 'init', '-q', '-b', 'main');
    git(leader, 'config', 'user.name', 't');
    git(leader, 'config', 'user.email', 't@t');
    writeFileSync(join(leader, 'a.txt'), 'a\n');
    writeFileSync(join(leader, 'validator'), `#!/bin/sh\necho tracked >> ${JSON.stringify(trackedLog)}\nexit 0\n`, { mode: 0o755 });
    mkdirSync(join(leader, '.hooks'));
    symlinkSync('../validator\n', join(leader, '.hooks', 'pre-merge-commit'));
    git(leader, 'add', '.');
    git(leader, 'commit', '-qm', 'base');
    writeFileSync(join(leader, 'validator\n'), `#!/bin/sh\necho validator-ran >&2\necho rejecting >> ${JSON.stringify(rejectLog)}\nexit 1\n`, { mode: 0o755 });
    git(leader, 'config', 'core.hooksPath', '.hooks');
    const sha = git(leader, 'rev-parse', 'HEAD');
    git(leader, 'worktree', 'add', '-q', '--detach', scratch, sha);

    const native = spawnSync('.hooks/pre-merge-commit', [], { cwd: leader, encoding: 'utf-8' });
    expect(native.status).toBe(1);
    expect(native.stderr).toBe('validator-ran\n');
    expect(readFileSync(rejectLog, 'utf8')).toBe('rejecting\n');
    rmSync(rejectLog);

    const hooks = createPostMergeSuppressedHookDir({ source: { checkout: leader, leaderSha: sha } });
    tempDirs.push(hooks);
    const wrapped = spawnSync(join(hooks, 'pre-merge-commit'), [], { cwd: scratch, encoding: 'utf-8' });

    expect(wrapped.status).toBe(1);
    expect(wrapped.stderr).toBe('validator-ran\n');
    expect(readFileSync(rejectLog, 'utf8')).toBe('rejecting\n');
    expect(existsSync(trackedLog)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('merge hooks in a folder with a newline in its name', () => {
  const context = useMergeFixture();
  const { mergeWorkerData } = createCommandCwdHelpers(context);

  it.each([
    ['an absolute path, and publishes', false, 0],
    ['an absolute path, and obeys a rejecting hook', false, 1],
    ['a relative path to an untracked folder, and publishes', true, 0],
    ['a relative path to an untracked folder, and obeys a rejecting hook', true, 1],
  ])('runs a hook from %s', async (_name, relative, status) => {
    const { repoRoot } = context.config;
    const folder = 'my\nhooks\n';
    const hooks = join(repoRoot, relative ? '' : '..', folder);
    const log = join(repoRoot, '..', 'hook.log');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'pre-merge-commit'), `#!/bin/sh\necho ran >> '${log}'\nexit ${status}\n`, { mode: 0o755 });
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    git(repoRoot, 'config', 'core.hooksPath', relative ? folder : hooks);

    const { sha } = await mergeWorkerData();
    expect(readFileSync(log, 'utf8')).toContain('ran\n');
    expect(context.ancestryStatus(sha)).toBe(status);
  });
});

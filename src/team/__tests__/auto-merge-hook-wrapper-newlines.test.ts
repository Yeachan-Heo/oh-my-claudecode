import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostMergeSuppressedHookDir } from '../merge-config.js';
import { git } from './helpers/merge-fixture.js';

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

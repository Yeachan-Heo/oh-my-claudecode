import { execFileSync } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
import { gitConfigParameterWord } from '../merge-config.js';

describe('auto-merge absolute leader hooks path', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  type Case = readonly [path: 'absolute' | 'relative', helper: 'helper' | 'no helper', exit: 0 | 1, merged: boolean, ranFrom: string[]];

  it.each<Case>([
    ['absolute', 'helper', 0, true, ['leader']],
    ['absolute', 'helper', 1, false, ['leader']],
    ['absolute', 'no helper', 0, true, ['leader']],
    ['relative', 'helper', 0, false, []],
    ['relative', 'no helper', 0, true, ['merge checkout']],
  ])('%s hooks path, %s, exit %s runs the expected copy', async (path, helper, exit, merged, ranFrom) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'helper.log');
    mkdirSync(join(repoRoot, '.husky', '_'), { recursive: true });
    const hook = join(repoRoot, '.husky', 'pre-merge-commit');
    writeFileSync(hook, [
      '#!/usr/bin/env sh',
      ...(helper === 'helper' ? ['. "$(dirname -- "$0")/_/husky.sh"'] : []),
      `echo "ran $0" >> ${JSON.stringify(log)}`,
      `exit ${exit}`,
      '',
    ].join('\n'));
    chmodSync(hook, 0o755);
    // Keep the helper untracked by Git, as in the reported husky layout.
    writeFileSync(join(repoRoot, '.husky', '.gitignore'), '_\n');
    git(repoRoot, 'add', '--', '.husky/pre-merge-commit', '.husky/.gitignore');
    git(repoRoot, 'commit', '-m', 'track hook');
    writeFileSync(join(repoRoot, '.husky', '_', 'husky.sh'), ':\n');
    git(repoRoot, 'config', 'core.hooksPath', path === 'absolute' ? join(repoRoot, '.husky') : '.husky');
    const handle = await start();
    await handle.registerWorker(worker.name, git(repoRoot, 'rev-parse', 'HEAD'));
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    const ran = existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').map(line => (line.includes(`${repoRoot}/.husky`) ? 'leader' : 'merge checkout'))
      : [];
    expect(ancestryStatus(sha) === 0).toBe(merged);
    expect(ran).toEqual(ranFrom);
    if (merged) expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    else expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.each([
    ['untracked', 0, true, ['pre-merge-commit', 'post-merge']],
    ['untracked', 1, false, ['pre-merge-commit']],
    ['tracked on that branch only', 1, true, []],
  ] as const)('while the repository is on another branch, a relative folder of hooks that is %s, exit %s', async (kind, exit, merged, expected) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'parked.log');
    const handle = await start();
    await handle.registerWorker(worker.name, git(repoRoot, 'rev-parse', 'HEAD'));
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    git(repoRoot, 'config', 'core.hooksPath', 'review-hooks');
    git(repoRoot, 'checkout', '-b', 'parked');
    mkdirSync(join(repoRoot, 'review-hooks'));
    for (const [name, status] of [['pre-merge-commit', exit], ['post-merge', 0]] as const) {
      writeFileSync(join(repoRoot, 'review-hooks', name), `#!/bin/sh\necho ${name} >> ${JSON.stringify(log)}\nexit ${status}\n`, { mode: 0o755 });
    }
    if (kind !== 'untracked') {
      git(repoRoot, 'add', '--', 'review-hooks');
      git(repoRoot, 'commit', '-m', 'hooks of the other branch');
    }

    await handle.pollOnce();

    expect(ancestryStatus(sha) === 0).toBe(merged);
    expect(existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []).toEqual(expected);
  });

  it('runs the merged hook when the merge changes the tracked hook', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'changed-hook.log');
    const hookPath = '.husky/pre-merge-commit';
    mkdirSync(join(repoRoot, '.husky'), { recursive: true });
    writeFileSync(join(repoRoot, hookPath), `#!/bin/sh\necho "leader:$0" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
    git(repoRoot, 'add', '--', hookPath);
    git(repoRoot, 'commit', '-m', 'leader hook');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    await fixture.commitFile(worker.name, hookPath, `#!/bin/sh\necho "merged:$0" >> ${JSON.stringify(log)}\nexit 0\n`);
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    const line = readFileSync(log, 'utf8').trim();
    expect(line.startsWith('merged:')).toBe(true);
    expect(line).not.toContain(`${repoRoot}/.husky`);
  });

  /** An absolute hooks path that reaches the leader's `.husky` through a link outside the checkout. */
  function hooksPathThroughLink(via: 'the repo' | 'its parent folder' | 'the hooks folder'): string {
    const { repoRoot } = config;
    const link = join(repoRoot, '..', 'link');
    const target = { 'the repo': repoRoot, 'its parent folder': dirname(repoRoot), 'the hooks folder': join(repoRoot, '.husky') }[via];
    symlinkSync(target, link);
    return { 'the repo': join(link, '.husky'), 'its parent folder': join(link, basename(repoRoot), '.husky'), 'the hooks folder': link }[via];
  }

  it.each([
    ['the repo', false], ['its parent folder', false], ['the hooks folder', false],
    ['the repo', true], ['its parent folder', true], ['the hooks folder', true],
  ] as const)('treats a hooks path through a link to %s like the direct path (merge changes the hook: %s)', async (via, changes) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'through-link.log');
    const hookPath = '.husky/pre-merge-commit';
    const helper = '. "$(dirname -- "$0")/_/husky.sh"\n';
    mkdirSync(join(repoRoot, '.husky', '_'), { recursive: true });
    writeFileSync(join(repoRoot, hookPath), `#!/bin/sh\n${helper}echo leader >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
    writeFileSync(join(repoRoot, '.husky', '.gitignore'), '_\n');
    git(repoRoot, 'add', '--', hookPath, '.husky/.gitignore');
    git(repoRoot, 'commit', '-m', 'track hook');
    // Only the leader's checkout has the untracked helper.
    writeFileSync(join(repoRoot, '.husky', '_', 'husky.sh'), ':\n');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    git(repoRoot, 'config', 'core.hooksPath', hooksPathThroughLink(via));
    const handle = await start();
    await handle.registerWorker(worker.name, fixture.getBranchSha(leaderBranch));
    const sha = changes
      ? await fixture.commitFile(worker.name, hookPath, `#!/bin/sh\necho merged >> ${JSON.stringify(log)}\n`)
      : await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(log, 'utf8').trim()).toBe(changes ? 'merged' : 'leader');
  });

  it.each([
    ['scripts/../../shared-hooks', 0, ['shared']],
    ['scripts/../../shared-hooks', 1, ['shared']],
    ['missing/../../shared-hooks', 0, []],
    ['scripts/../../<repo>/.husky', 0, ['leader']],
    ['scripts/../../<repo>/.husky', 1, ['leader']],
  ] as const)('follows .. out of the leader in the hooks path <repo>/%s, exit %s', async (path, exit, ranFrom) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'dotdot.log');
    for (const [name, folder] of [['shared', join(repoRoot, '..', 'shared-hooks')], ['leader', join(repoRoot, '.husky')]] as const) {
      mkdirSync(folder, { recursive: true });
      const text = `#!/bin/sh\n. "$(dirname -- "$0")/helper.sh"\necho ${name} >> ${JSON.stringify(log)}\nexit ${exit}\n`;
      writeFileSync(join(folder, 'pre-merge-commit'), text, { mode: 0o755 });
    }
    mkdirSync(join(repoRoot, 'scripts'));
    writeFileSync(join(repoRoot, 'scripts', 'keep.txt'), 'keep\n');
    git(repoRoot, 'add', '--', 'scripts', '.husky');
    git(repoRoot, 'commit', '-m', 'track hook');
    // The helpers are untracked, so a hook that runs from the merge checkout fails.
    writeFileSync(join(repoRoot, '..', 'shared-hooks', 'helper.sh'), ':\n');
    writeFileSync(join(repoRoot, '.husky', 'helper.sh'), ':\n');
    git(repoRoot, 'config', 'core.hooksPath', `${repoRoot}/${path.replace('<repo>', basename(repoRoot))}`);
    const handle = await start();
    await handle.registerWorker(worker.name, git(repoRoot, 'rev-parse', 'HEAD'));
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []).toEqual(ranFrom);
    expect(ancestryStatus(sha)).toBe(exit);
  });

  it.each(['scripts/../../<repo>/.husky', 'scripts/../.husky', 'link/../.husky'])('runs the merged hook when the merge changes it at <repo>/%s', async (path) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'dotdot-changed.log');
    mkdirSync(join(repoRoot, '.husky'));
    mkdirSync(join(repoRoot, 'scripts'));
    writeFileSync(join(repoRoot, 'scripts', 'check.sh'), `#!/bin/sh\necho leader >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
    symlinkSync('../scripts/check.sh', join(repoRoot, '.husky', 'pre-merge-commit'));
    symlinkSync('scripts', join(repoRoot, 'link'));
    git(repoRoot, 'add', '--', 'scripts', '.husky', 'link');
    git(repoRoot, 'commit', '-m', 'linked hook');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    const sha = await fixture.commitFile(worker.name, 'scripts/check.sh', `#!/bin/sh\necho merged >> ${JSON.stringify(log)}\n`);
    git(repoRoot, 'config', 'core.hooksPath', `${repoRoot}/${path.replace('<repo>', basename(repoRoot))}`);
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(log, 'utf8').trim()).toBe('merged');
  });

  it('runs the merged hook when the merge retargets a versioned link that a path through an outside link leads to', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'retargeted.log');
    for (const name of ['old', 'new']) {
      mkdirSync(join(repoRoot, name));
      writeFileSync(join(repoRoot, name, 'pre-merge-commit'), `#!/bin/sh\necho ${name} >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
    }
    symlinkSync('old', join(repoRoot, '.husky'));
    git(repoRoot, 'add', '--', 'old', 'new', '.husky');
    git(repoRoot, 'commit', '-m', 'linked hooks folder');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    rmSync(join(worker.worktreePath, '.husky'));
    symlinkSync('new', join(worker.worktreePath, '.husky'));
    git(worker.worktreePath, 'add', '--', '.husky');
    git(worker.worktreePath, 'commit', '-m', 'retarget hooks');
    git(repoRoot, 'config', 'core.hooksPath', hooksPathThroughLink('the hooks folder'));
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(ancestryStatus(git(worker.worktreePath, 'rev-parse', 'HEAD'))).toBe(0);
    expect(readFileSync(log, 'utf8').trim()).toBe('new');
  });

  it('runs the merged hook when the hook is a link and the merge changes the versioned file it leads to', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'linked-hook.log');
    mkdirSync(join(repoRoot, '.husky'), { recursive: true });
    mkdirSync(join(repoRoot, 'scripts'), { recursive: true });
    writeFileSync(join(repoRoot, 'scripts', 'check.sh'), `#!/bin/sh\necho leader >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
    symlinkSync('../scripts/check.sh', join(repoRoot, '.husky', 'pre-merge-commit'));
    git(repoRoot, 'add', '--', '.husky', 'scripts');
    git(repoRoot, 'commit', '-m', 'linked hook');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    const sha = await fixture.commitFile(worker.name, 'scripts/check.sh', `#!/bin/sh\necho merged >> ${JSON.stringify(log)}\n`);
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(log, 'utf8').trim()).toBe('merged');
  });

  it.each([[false, 'leader'], [true, 'merged']])('works with a Git that cannot write a merged tree (worker changes the hook: %s)', async (changes, ran) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'old-git.log');
    const hookPath = '.husky/pre-merge-commit';
    const text = (name: string): string => `#!/bin/sh\necho ${name} >> ${JSON.stringify(log)}\n`;
    mkdirSync(join(repoRoot, '.husky'), { recursive: true });
    writeFileSync(join(repoRoot, hookPath), text('old'), { mode: 0o755 });
    git(repoRoot, 'add', '--', hookPath);
    git(repoRoot, 'commit', '-m', 'old hook');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    if (!changes) {
      // The helper is untracked, so only the leader's checkout has it.
      writeFileSync(join(repoRoot, '.husky', 'helper.sh'), ':\n');
      writeFileSync(join(repoRoot, hookPath), text('leader').replace('\n', '\n. "$(dirname -- "$0")/helper.sh"\n'));
      git(repoRoot, 'commit', '-am', 'leader hook');
    }
    const sha = await fixture.commitFile(worker.name, changes ? hookPath : 'result.txt', changes ? text('merged') : 'worker');
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    const bin = join(repoRoot, '..', 'old-git-bin');
    mkdirSync(bin);
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" merge-tree --write-tree "*) echo 'usage: git merge-tree' >&2; exit 129 ;; esac\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    try {
      const handle = await start();
      await handle.registerWorker(worker.name, base);
      await handle.pollOnce();
      expect(ancestryStatus(sha)).toBe(0);
      expect(readFileSync(log, 'utf8').trim()).toBe(ran);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('runs the merged rejecting hook when Git lacks cat-file -Z and core.hooksPath is relative', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'no-cat-file-z.log');
    const hookPath = '.hooks/pre-merge-commit';
    mkdirSync(join(repoRoot, '.hooks'), { recursive: true });
    writeFileSync(join(repoRoot, hookPath), `#!/bin/sh\necho "leader:$0" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
    git(repoRoot, 'add', '--', hookPath);
    git(repoRoot, 'commit', '-m', 'leader accepting hook');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    await fixture.commitFile(worker.name, hookPath, `#!/bin/sh\necho "rejecting:$0" >> ${JSON.stringify(log)}\nexit 1\n`);
    git(repoRoot, 'config', 'core.hooksPath', '.hooks');
    const base = fixture.getBranchSha(leaderBranch);
    const sha = fixture.getBranchSha(worker.branch);
    const bin = join(repoRoot, '..', 'no-cat-file-z-bin');
    mkdirSync(bin);
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), [
      '#!/bin/sh',
      'case " $* " in',
      '  *" cat-file "*) case " $* " in *" -Z "*) echo "usage: git cat-file" >&2; exit 129 ;; esac ;;',
      'esac',
      `exec ${JSON.stringify(real)} "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    try {
      const handle = await start();
      await handle.registerWorker(worker.name, base);
      await handle.pollOnce();
      expect(ancestryStatus(sha)).toBe(1);
      expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(readFileSync(log, 'utf8')).toContain('rejecting:');
      expect(readFileSync(log, 'utf8')).not.toContain('leader:');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('sees a hook link move to another outside file when Git lacks cat-file -Z', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'outside-link.log');
    // Same length, so only the target itself tells the two links apart.
    const outside = (name: string): string => join(repoRoot, '..', `outside-${name}.sh`);
    for (const [name, status] of [['old', 0], ['new', 1]] as const) {
      writeFileSync(outside(name), `#!/bin/sh\necho ${name} >> ${JSON.stringify(log)}\nexit ${status}\n`, { mode: 0o755 });
    }
    mkdirSync(join(repoRoot, '.husky'), { recursive: true });
    // The hooks folder itself stays the same: its link names a second tracked link, and only that one moves.
    symlinkSync('../hook-link', join(repoRoot, '.husky', 'pre-merge-commit'));
    symlinkSync(outside('old'), join(repoRoot, 'hook-link'));
    git(repoRoot, 'add', '--', '.husky', 'hook-link');
    git(repoRoot, 'commit', '-m', 'old hook link');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    rmSync(join(worker.worktreePath, 'hook-link'));
    symlinkSync(outside('new'), join(worker.worktreePath, 'hook-link'));
    git(worker.worktreePath, 'commit', '-am', 'new hook link');
    const sha = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    const bin = join(repoRoot, '..', 'outside-link-bin');
    mkdirSync(bin);
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" cat-file "*" -Z "*) echo 'usage: git cat-file' >&2; exit 129 ;; esac\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    try {
      const handle = await start();
      await handle.registerWorker(worker.name, base);
      await handle.pollOnce();
      expect(ancestryStatus(sha)).toBe(1);
      expect(readFileSync(log, 'utf8').trim()).toBe('new');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('runs no hook when the merge deletes the tracked hook', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'deleted-hook.log');
    const hookPath = '.husky/pre-merge-commit';
    mkdirSync(join(repoRoot, '.husky'), { recursive: true });
    writeFileSync(join(repoRoot, hookPath), `#!/bin/sh\necho "leader:$0" >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
    git(repoRoot, 'add', '--', hookPath);
    git(repoRoot, 'commit', '-m', 'leader rejecting hook');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    git(worker.worktreePath, 'rm', '-q', '--', hookPath);
    git(worker.worktreePath, 'commit', '-m', 'delete hook');
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(existsSync(log)).toBe(false);
    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs the merged hook when the merge changes only a tracked helper beside the hook', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'changed-helper.log');
    const hookPath = '.husky/pre-merge-commit';
    const helperPath = '.husky/_/helper.sh';
    mkdirSync(join(repoRoot, '.husky', '_'), { recursive: true });
    writeFileSync(join(repoRoot, hookPath), [
      '#!/bin/sh',
      `echo "hook:$0" >> ${JSON.stringify(log)}`,
      '. "$(dirname -- "$0")/_/helper.sh"',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, helperPath), `echo "leader-helper:$0" >> ${JSON.stringify(log)}\n`);
    git(repoRoot, 'add', '--', hookPath, helperPath);
    git(repoRoot, 'commit', '-m', 'leader hook and helper');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    await fixture.commitFile(worker.name, helperPath, `echo "merged-helper:$0" >> ${JSON.stringify(log)}\n`);
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines.some(line => line.startsWith('merged-helper:'))).toBe(true);
    expect(lines.some(line => line.startsWith('leader-helper:'))).toBe(false);
    expect(lines.some(line => line.startsWith('hook:') && !line.includes(`${repoRoot}/.husky`))).toBe(true);
  });

  it('uses the merged result when both sides made the same versioned hooks change', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'both-hooks.log');
    const hookPath = '.husky/pre-merge-commit';
    mkdirSync(join(repoRoot, '.husky'), { recursive: true });
    writeFileSync(join(repoRoot, hookPath), `#!/bin/sh\necho "base:$0" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
    git(repoRoot, 'add', '--', hookPath);
    git(repoRoot, 'commit', '-m', 'base hook');
    const base = fixture.getBranchSha(leaderBranch);
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const sharedContent = `#!/bin/sh\necho "same:$0" >> ${JSON.stringify(log)}\nexit 0\n`;
    writeFileSync(join(repoRoot, hookPath), sharedContent, { mode: 0o755 });
    git(repoRoot, 'add', '--', hookPath);
    git(repoRoot, 'commit', '-m', 'leader hook change');
    await fixture.commitFile(worker.name, hookPath, sharedContent);
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    const line = readFileSync(log, 'utf8').trim();
    expect(line.startsWith('same:')).toBe(true);
    // The merged tree matches the leader commit, so the leader's copy runs.
    expect(line).toContain(`${repoRoot}/.husky`);
  });

  it('fail-closes when a changed hook needs an untracked helper the merge checkout lacks', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'missing-helper.log');
    const hookPath = '.husky/pre-merge-commit';
    mkdirSync(join(repoRoot, '.husky', '_'), { recursive: true });
    writeFileSync(join(repoRoot, hookPath), [
      '#!/bin/sh',
      '. "$(dirname -- "$0")/_/husky.sh"',
      `echo "ran:$0" >> ${JSON.stringify(log)}`,
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.husky', '.gitignore'), '_\n');
    git(repoRoot, 'add', '--', hookPath, '.husky/.gitignore');
    git(repoRoot, 'commit', '-m', 'track hook');
    writeFileSync(join(repoRoot, '.husky', '_', 'husky.sh'), ':\n');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    await fixture.commitFile(worker.name, hookPath, [
      '#!/bin/sh',
      '# changed by worker',
      '. "$(dirname -- "$0")/_/husky.sh"',
      `echo "ran:$0" >> ${JSON.stringify(log)}`,
      'exit 0',
      '',
    ].join('\n'));
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(existsSync(log)).toBe(false);
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.skipIf(process.platform === 'win32').each(['relative', 'absolute'])(
    'ignores a tracked hooks symlink materialized as a file when core.symlinks is false (%s)',
    async (mode) => {
      const { repoRoot, leaderBranch } = config;
      const worker = fixture.workers[0];
      const external = join(repoRoot, '..', 'shared-hooks');
      mkdirSync(external, { recursive: true });
      const log = join(repoRoot, '..', 'symlink-off.log');
      writeFileSync(join(external, 'pre-merge-commit'), `#!/bin/sh\necho ran >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
      symlinkSync('../shared-hooks', join(repoRoot, '.hooks'));
      git(repoRoot, 'add', '--', '.hooks');
      git(repoRoot, 'commit', '-m', 'link hooks');
      git(repoRoot, 'config', 'core.symlinks', 'false');
      rmSync(join(repoRoot, '.hooks'));
      git(repoRoot, 'checkout', '--', '.hooks');
      git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
      const hooksPath = mode === 'relative' ? '.hooks' : join(repoRoot, '.hooks').replace(/\\/g, '/');
      git(repoRoot, 'config', 'core.hooksPath', hooksPath);
      const base = fixture.getBranchSha(leaderBranch);
      const handle = await start();
      await handle.registerWorker(worker.name, base);
      const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

      await handle.pollOnce();

      expect(existsSync(log)).toBe(false);
      expect(ancestryStatus(sha)).toBe(0);
      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    },
  );

  it.each(['driver.sh', '.husky/pre-merge-commit'])('runs a merge driver for %s outside the leader checkout only', async (path) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, '.husky'), { recursive: true });
    writeFileSync(join(repoRoot, '.husky', 'pre-merge-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, 'driver.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), `${path} merge=custom\n`);
    git(repoRoot, 'add', '--', '.husky', 'driver.sh', '.gitattributes');
    git(repoRoot, 'commit', '-m', 'track hook and driver file');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    const sha = await fixture.commitFile(worker.name, path, '#!/bin/sh\n# worker\nexit 0\n');
    writeFileSync(join(repoRoot, path), '#!/bin/sh\n# leader\nexit 0\n');
    git(repoRoot, 'commit', '-am', 'leader edit');
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    git(repoRoot, 'config', 'omc.autoMergeCommandDirectory', 'merge');
    git(repoRoot, 'config', 'merge.custom.driver', 'echo from-driver > local-output; exit 0');
    // Only the leader has this file, and nothing in Git could bring it back.
    writeFileSync(join(repoRoot, '.git', 'info', 'exclude'), 'local-output\n');
    writeFileSync(join(repoRoot, 'local-output'), 'leader data\n');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(readFileSync(join(repoRoot, 'local-output'), 'utf8')).toBe('leader data\n');
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('does not run an inherited merge driver in the trial merge for a changed hooks folder', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const marker = join(repoRoot, '..', 'trial-merge-driver-ran');
    const driver = join(repoRoot, '..', 'trial-merge-driver.sh');
    writeFileSync(driver, [
      '#!/bin/sh',
      'case "$GIT_WORK_TREE" in',
      `  */omc-trial-merge-*) printf 'ran\\n' >> ${JSON.stringify(marker)} ;;`,
      'esac',
      'cat "$3" > "$2"',
      'exit 0',
      '',
    ].join('\n'));
    const hookPath = '.husky/pre-merge-commit';
    mkdirSync(join(repoRoot, '.husky'), { recursive: true });
    writeFileSync(join(repoRoot, hookPath), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    writeFileSync(join(repoRoot, '.git', 'merge-attrs'), 'data.txt merge=marker\n');
    git(repoRoot, 'add', '--', hookPath, 'data.txt');
    git(repoRoot, 'commit', '-m', 'base hook and data');
    const base = fixture.getBranchSha(leaderBranch);
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    writeFileSync(join(worker.worktreePath, hookPath), '#!/bin/sh\n# worker\nexit 0\n');
    writeFileSync(join(worker.worktreePath, 'data.txt'), 'worker\n');
    git(worker.worktreePath, 'add', '--', hookPath, 'data.txt');
    git(worker.worktreePath, 'commit', '-m', 'worker hook and data');
    const sha = fixture.getBranchSha(worker.branch);
    writeFileSync(join(repoRoot, 'data.txt'), 'leader\n');
    git(repoRoot, 'commit', '-am', 'leader data');
    git(repoRoot, 'config', 'core.hooksPath', join(repoRoot, '.husky'));
    git(repoRoot, 'config', 'core.attributesFile', '.git/merge-attrs');
    const previousParameters = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = gitConfigParameterWord(
      `merge.marker.driver=sh ${driver} %O %A %B %L %P`,
    );
    try {
      const handle = await start();
      await handle.registerWorker(worker.name, base);
      await handle.pollOnce();
      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(ancestryStatus(sha)).toBe(0);
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (previousParameters === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previousParameters;
    }
  });
});

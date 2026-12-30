import { execFileSync } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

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
});

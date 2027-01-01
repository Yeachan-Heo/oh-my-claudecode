import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
import { commitTrackedHooks, withFailingWorktreeList, writeUntrackedHook } from './helpers/hooks-path-fixture.js';

describe('auto-merge leader hooksPath', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

    it('blocks publication when an untracked pre-merge-commit rejects in a tracked hooks folder', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = commitTrackedHooks(repoRoot, { '.githooks/README.md': { content: 'hooks\n' } });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const log = join(repoRoot, '..', 'tracked-folder-untracked-pre-merge.log');
    writeUntrackedHook(repoRoot, 'pre-merge-commit', [
      `echo call >> ${JSON.stringify(log)}`,
      'exit 1',
    ]);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.githooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('blocks publication when the worker deletes the tracked hooks folder and an untracked leader hook rejects', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = commitTrackedHooks(repoRoot, { '.githooks/README.md': { content: 'hooks\n' } });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const log = join(repoRoot, '..', 'removed-folder-untracked-pre-merge.log');
    writeUntrackedHook(repoRoot, 'pre-merge-commit', [
      `echo call >> ${JSON.stringify(log)}`,
      'exit 1',
    ]);
    git(worker.worktreePath, 'rm', '-q', '--', '.githooks/README.md');
    git(worker.worktreePath, 'commit', '-m', 'delete tracked hooks folder');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.githooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('does not run a tracked hook the worker deleted with its hooks folder', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'removed-folder-tracked-hook.log');
    const base = commitTrackedHooks(repoRoot, {
      '.githooks/README.md': { content: 'hooks\n' },
      '.githooks/pre-merge-commit': {
        content: ['#!/bin/sh', `echo ran >> ${JSON.stringify(log)}`, 'exit 1', ''].join('\n'),
        mode: 0o755,
      },
    });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    git(worker.worktreePath, 'rm', '-q', '--', '.githooks/README.md', '.githooks/pre-merge-commit');
    git(worker.worktreePath, 'commit', '-m', 'delete tracked hooks folder');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.githooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(existsSync(log)).toBe(false);
    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('blocks publication when checkout discovery fails while locating the hook source', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = commitTrackedHooks(repoRoot, { '.hooks/.gitkeep': { content: '' } });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const log = join(repoRoot, '..', 'source-discovery-pre-merge.log');
    writeFileSync(join(repoRoot, '.hooks', 'pre-merge-commit'), [
      '#!/bin/sh',
      `echo call >> ${JSON.stringify(log)}`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', `${repoRoot.replace(/\\/g, '/')}/.hooks`);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await withFailingWorktreeList(repoRoot, 6, async () => {
      await handle.pollOnce();
    });

    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(log)).toBe(false);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));

    // Discovery is readable again; the untracked validator still rejects the publication.
    await handle.pollOnce();
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs an accepting untracked pre-merge-commit in a tracked hooks folder exactly once', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = commitTrackedHooks(repoRoot, { '.githooks/README.md': { content: 'hooks\n' } });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const log = join(repoRoot, '..', 'tracked-folder-accepting-pre-merge.log');
    writeUntrackedHook(repoRoot, 'pre-merge-commit', [`echo call >> ${JSON.stringify(log)}`]);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.githooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs an ignored untracked hook in a tracked hooks folder', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = commitTrackedHooks(repoRoot, {
      '.githooks/README.md': { content: 'hooks\n' },
      '.gitignore': { content: '.githooks/pre-merge-commit\n' },
    });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const log = join(repoRoot, '..', 'tracked-folder-ignored-pre-merge.log');
    writeUntrackedHook(repoRoot, 'pre-merge-commit', [
      `echo call >> ${JSON.stringify(log)}`,
      'exit 1',
    ]);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.githooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs a tracked hook and an untracked hook in the same folder once each', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'tracked-and-untracked-hooks.log');
    const base = commitTrackedHooks(repoRoot, {
      '.githooks/pre-merge-commit': {
        content: ['#!/bin/sh', `echo tracked >> ${JSON.stringify(log)}`, 'exit 0', ''].join('\n'),
        mode: 0o755,
      },
    });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    writeUntrackedHook(repoRoot, 'commit-msg', [`echo untracked >> ${JSON.stringify(log)}`]);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.githooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(log, 'utf8').trim().split('\n').sort()).toEqual(['tracked', 'untracked']);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs an untracked post-checkout in a tracked hooks folder when creating the merger', async () => {
    const { repoRoot } = config;
    commitTrackedHooks(repoRoot, { '.githooks/README.md': { content: 'hooks\n' } });
    const log = join(repoRoot, '..', 'tracked-folder-post-checkout.log');
    writeUntrackedHook(repoRoot, 'post-checkout', [`echo call >> ${JSON.stringify(log)}`]);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.githooks');

    await start();

    expect(readFileSync(log, 'utf8')).toBe('call\n');
  });

  it('does not run a tracked hook the worker deleted from the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'deleted-tracked-hook.log');
    const base = commitTrackedHooks(repoRoot, {
      '.githooks/README.md': { content: 'hooks\n' },
      '.githooks/pre-merge-commit': {
        content: ['#!/bin/sh', `echo ran >> ${JSON.stringify(log)}`, 'exit 1', ''].join('\n'),
        mode: 0o755,
      },
    });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    git(worker.worktreePath, 'rm', '-q', '--', '.githooks/pre-merge-commit');
    git(worker.worktreePath, 'commit', '-m', 'delete tracked hook');
    const sha = fixture.getBranchSha(worker.branch);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.githooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(existsSync(log)).toBe(false);
    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.skipIf(process.platform === 'win32')('runs the worker hook in a tracked hooks folder whose name has a newline', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const folder = '.my\nhooks';
    const leaderLog = join(repoRoot, '..', 'newline-folder-leader-pre-merge.log');
    const workerLog = join(repoRoot, '..', 'newline-folder-worker-pre-merge.log');
    const base = commitTrackedHooks(repoRoot, {
      [`${folder}/pre-merge-commit`]: {
        content: ['#!/bin/sh', `echo leader >> ${JSON.stringify(leaderLog)}`, 'exit 0', ''].join('\n'),
        mode: 0o755,
      },
    });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    writeFileSync(join(worker.worktreePath, folder, 'pre-merge-commit'), [
      '#!/bin/sh',
      `echo worker >> ${JSON.stringify(workerLog)}`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    git(worker.worktreePath, 'add', '--', `${folder}/pre-merge-commit`);
    git(worker.worktreePath, 'commit', '-m', 'replace the hook');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', folder);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(readFileSync(workerLog, 'utf8')).toBe('worker\n');
    expect(existsSync(leaderLog)).toBe(false);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.skipIf(process.platform === 'win32')('skips a non-executable untracked hook in a tracked hooks folder', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = commitTrackedHooks(repoRoot, { '.githooks/README.md': { content: 'hooks\n' } });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    const log = join(repoRoot, '..', 'tracked-folder-non-executable-pre-merge.log');
    writeUntrackedHook(repoRoot, 'pre-merge-commit', [
      `echo call >> ${JSON.stringify(log)}`,
      'exit 1',
    ], 0o644);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.githooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(existsSync(log)).toBe(false);
    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.skipIf(process.platform === 'win32').each([
    ['runs the leader hook with its untracked helper when a merge driver keeps that hook', 'true', true],
    ['blocks when a merge driver takes a worker hook that needs an untracked helper', 'cp %B %A', false],
  ])('%s', async (_name, driver, merges) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const hook = '.husky/pre-merge-commit';
    const log = join(repoRoot, '..', `driver-hook-${merges}.log`);
    const hookText = (author: string): string => `#!/bin/sh\n. "$(dirname "$0")/_/husky.sh"\necho ${author} >> ${JSON.stringify(log)}\n`;
    const base = commitTrackedHooks(repoRoot, {
      '.gitattributes': { content: `${hook} merge=choose\n` },
      [hook]: { content: hookText('base'), mode: 0o755 },
    });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    writeFileSync(join(worker.worktreePath, hook), hookText('worker'), { mode: 0o755 });
    git(worker.worktreePath, 'commit', '-am', 'worker hook');
    const sha = fixture.getBranchSha(worker.branch);
    commitTrackedHooks(repoRoot, { [hook]: { content: hookText('leader'), mode: 0o755 } });
    mkdirSync(join(repoRoot, '.husky', '_'), { recursive: true });
    writeFileSync(join(repoRoot, '.husky', '_', '.gitignore'), '*\n');
    writeFileSync(join(repoRoot, '.husky', '_', 'husky.sh'), ':\n');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', `${repoRoot.replace(/\\/g, '/')}/.husky`);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'merge.choose.driver', driver);
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(merges ? 0 : 1);
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').toBe(merges ? 'leader\n' : '');
    expect(git(repoRoot, 'show', `${leaderBranch}:${hook}`)).toContain('echo leader');
  });

  it.skipIf(process.platform === 'win32').each([
    ['runs the leader hook with its untracked helper when renormalizing undoes the worker edit of that hook', 'sed s/from-worker/from-base/', true, 'merge.renormalize', 'true'],
    ['does so when only a strategy option turns renormalizing on', 'sed s/from-worker/from-base/', true, 'mergeOptions', '-Xrenormalize'],
    ['blocks when renormalizing keeps a worker hook that needs an untracked helper', 'cat', false, 'merge.renormalize', 'true'],
  ])('%s', async (_name, clean, merges, setting, value) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const hook = '.husky/pre-merge-commit';
    const log = join(repoRoot, '..', `renormalized-hook-${merges}.log`);
    const hookText = (author: string, note = 'first'): string => (
      `#!/bin/sh\n. "$(dirname "$0")/_/husky.sh"\necho ${author} >> ${JSON.stringify(log)}\n:\n:\n:\n:\n# ${note}\n`
    );
    const base = commitTrackedHooks(repoRoot, {
      '.gitattributes': { content: `${hook} filter=spell\n` },
      [hook]: { content: hookText('from-base'), mode: 0o755 },
    });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    writeFileSync(join(worker.worktreePath, hook), hookText('from-worker'), { mode: 0o755 });
    git(worker.worktreePath, 'commit', '-am', 'worker hook');
    const sha = fixture.getBranchSha(worker.branch);
    expect(git(repoRoot, 'show', `${sha}:${hook}`)).toContain('echo from-worker');
    // Git renormalizes only a file that both sides changed.
    writeFileSync(join(repoRoot, hook), hookText('from-base', 'second'), { mode: 0o755 });
    git(repoRoot, 'commit', '-am', 'leader hook');
    mkdirSync(join(repoRoot, '.husky', '_'), { recursive: true });
    writeFileSync(join(repoRoot, '.husky', '_', '.gitignore'), '*\n');
    writeFileSync(join(repoRoot, '.husky', '_', 'husky.sh'), ':\n');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', `${repoRoot.replace(/\\/g, '/')}/.husky`);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'filter.spell.clean', clean);
    git(repoRoot, 'config', '--file', leaderPolicy(), setting === 'mergeOptions' ? `branch.${leaderBranch}.mergeOptions` : setting, value);
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(merges ? 0 : 1);
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').toBe(merges ? 'from-base\n' : '');
    expect(git(repoRoot, 'show', `${leaderBranch}:${hook}`)).toContain('echo from-base');
  });

  it.skipIf(process.platform === 'win32').each([
    ['runs the leader hook with its untracked helper when the merge strategy keeps all leader files', '-s ours', true],
    ['does so when that strategy is the first of several', '-s ours -s ort', true],
    ['does so once when that strategy is the default one', 'pull.twohead', true],
    ['does so when an earlier strategy in its list is ours', '-s ours -s ort', true],
    ['blocks when the default strategy takes a worker hook that needs an untracked helper', '-s ort', false],
    ['blocks when the default strategy does so before another one is tried', '-s ort -s ours', false],
  ])('%s', async (_name, options, merges) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const hook = '.husky/pre-merge-commit';
    const log = join(repoRoot, '..', 'strategy-hook.log');
    const hookText = (author: string): string => `#!/bin/sh\n. "$(dirname "$0")/_/husky.sh"\necho ${author} >> ${JSON.stringify(log)}\n`;
    const base = commitTrackedHooks(repoRoot, { [hook]: { content: hookText('leader'), mode: 0o755 } });
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    writeFileSync(join(worker.worktreePath, hook), hookText('worker'), { mode: 0o755 });
    git(worker.worktreePath, 'commit', '-am', 'worker hook');
    const sha = fixture.getBranchSha(worker.branch);
    mkdirSync(join(repoRoot, '.husky', '_'), { recursive: true });
    writeFileSync(join(repoRoot, '.husky', '_', '.gitignore'), '*\n');
    writeFileSync(join(repoRoot, '.husky', '_', 'husky.sh'), ':\n');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', `${repoRoot.replace(/\\/g, '/')}/.husky`);
    const [key, value] = options === 'pull.twohead' ? [options, 'ours'] : [`branch.${leaderBranch}.mergeOptions`, options];
    git(repoRoot, 'config', '--file', leaderPolicy(), key!, value!);
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(merges ? 0 : 1);
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').toBe(merges ? 'leader\n' : '');
    expect(git(repoRoot, 'show', `${leaderBranch}:${hook}`)).toContain('echo leader');
  });
});

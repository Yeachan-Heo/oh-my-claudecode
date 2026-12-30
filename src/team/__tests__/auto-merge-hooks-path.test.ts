import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function writeHook(repoRoot: string, name: string, lines: string[]): string {
  const hooksDir = join(repoRoot, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const path = join(hooksDir, name);
  writeFileSync(path, ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
  return path;
}

/** Fails only the nth `git worktree list --porcelain` call during action. */
async function withFailingWorktreeList(repoRoot: string, occurrence: number, action: () => Promise<void>): Promise<void> {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
  const shimDir = join(repoRoot, '..', 'failing-worktree-list');
  const countFile = join(shimDir, 'count');
  const failed = join(shimDir, 'failed');
  mkdirSync(shimDir);
  writeFileSync(join(shimDir, 'git'), [
    '#!/bin/sh',
    `case "$*" in worktree\\ list\\ --porcelain*)`,
    `  n=$(cat '${countFile}' 2>/dev/null || echo 0)`,
    '  n=$((n + 1))',
    `  printf '%s\\n' "$n" > '${countFile}'`,
    `  if [ "$n" = '${occurrence}' ]; then : > '${failed}'; echo 'simulated read failure' >&2; exit 128; fi`,
    '  ;;',
    'esac',
    `exec '${realGit}' "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  const originalPath = process.env.PATH ?? '';
  vi.stubEnv('PATH', `${shimDir}:${originalPath}`);
  try {
    await action();
  } finally {
    vi.stubEnv('PATH', originalPath);
  }
  expect(existsSync(failed)).toBe(true);
}

describe('auto-merge leader hooksPath', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it('blocks publication when a shared pre-merge-commit rejects through a branch-conditioned relative hooksPath', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.git/hooks');
    const log = join(repoRoot, '..', 'pre-merge.log');
    writeHook(repoRoot, 'pre-merge-commit', [
      `echo call >> ${JSON.stringify(log)}`,
      'echo "shared pre-merge validator refused" >&2',
      'exit 1',
    ]);
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs a shared post-merge hook exactly once through a branch-conditioned relative hooksPath', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.git/hooks');
    const log = join(repoRoot, '..', 'post-merge.log');
    writeHook(repoRoot, 'post-merge', [`echo call >> ${JSON.stringify(log)}`]);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs a shared post-merge hook once for ref-only publication with a relative hooksPath', async () => {
    const { repoRoot } = config;
    git(repoRoot, 'config', 'core.hooksPath', '.git/hooks');
    const log = join(repoRoot, '..', 'ref-only-post-merge.log');
    writeHook(repoRoot, 'post-merge', [`echo call >> ${JSON.stringify(log)}`]);
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('resolves a relative hooksPath outside the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const hooksDir = join(repoRoot, '..', 'shared-hooks');
    mkdirSync(hooksDir, { recursive: true });
    const log = join(repoRoot, '..', 'outside-pre-merge.log');
    writeFileSync(join(hooksDir, 'pre-merge-commit'), [
      '#!/bin/sh',
      `echo call >> ${JSON.stringify(log)}`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '../shared-hooks');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.each([
    ['local-hooks', false],
    // As a Git pattern this name matches the tracked file checks1.
    ['checks[1]', false],
    ['checks[1]', true],
  ])('resolves hooksPath %s to an untracked directory in the leader (absolute: %s)', async (name, absolute) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, 'checks1'), 'tracked\n');
    git(repoRoot, 'add', '--', 'checks1');
    git(repoRoot, 'commit', '-m', 'add checks1');
    const hooksDir = join(repoRoot, name);
    mkdirSync(hooksDir, { recursive: true });
    const log = join(repoRoot, '..', 'untracked-pre-merge.log');
    writeFileSync(join(hooksDir, 'pre-merge-commit'), [
      '#!/bin/sh',
      `echo call >> ${JSON.stringify(log)}`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', absolute ? hooksDir.replace(/\\/g, '/') : name);
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(readFileSync(log, 'utf8')).toBe('call\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.each([
    ['untracked, with no worktree on the leader', true, false, true],
    ['untracked, with a relative path and no worktree on the leader', true, false, false],
    ['staged but not committed', false, true, true],
    ['staged but not committed, with no worktree on the leader', true, true, true],
  ])('runs pre-merge-commit from the source checkout: %s', async (_name, detached, staged, absolute) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'source-hook.log');
    mkdirSync(join(repoRoot, '.hooks'));
    writeFileSync(join(repoRoot, '.hooks', '.gitkeep'), '');
    git(repoRoot, 'add', '--', '.hooks/.gitkeep');
    git(repoRoot, 'commit', '-m', 'add hooks directory');
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    writeFileSync(join(repoRoot, '.hooks', 'pre-merge-commit'),
      `#!/bin/sh\necho call >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
    if (staged) git(repoRoot, 'add', '--', '.hooks/pre-merge-commit');
    git(repoRoot, 'config', 'core.hooksPath', absolute ? `${repoRoot.replace(/\\/g, '/')}/.hooks` : '.hooks');
    if (detached) git(repoRoot, 'checkout', '--detach');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(worker.worktreePath, 'result.txt'), 'worker\n');
    git(worker.worktreePath, 'add', '--', 'result.txt');
    git(worker.worktreePath, '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'worker result');

    await handle.pollOnce();

    expect(existsSync(log) && readFileSync(log, 'utf8')).toBe('call\n');
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs an uncommitted post-merge hook from the source checkout when no worktree holds the leader', async () => {
    const { repoRoot } = config;
    const log = join(repoRoot, '..', 'source-post-merge.log');
    mkdirSync(join(repoRoot, '.hooks'));
    writeFileSync(join(repoRoot, '.hooks', '.gitkeep'), '');
    git(repoRoot, 'add', '--', '.hooks/.gitkeep');
    git(repoRoot, 'commit', '-m', 'add hooks directory');
    writeFileSync(join(repoRoot, '.hooks', 'post-merge'), `#!/bin/sh\necho call >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
    git(repoRoot, 'config', 'core.hooksPath', `${repoRoot.replace(/\\/g, '/')}/.hooks`);
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(existsSync(log) && readFileSync(log, 'utf8')).toBe('call\n');
  });

  it.skipIf(process.platform === 'win32')('follows a tracked hooks symlink whose target ends in a space', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'space-hook.log');
    const directory = join(repoRoot, '..', 'space hooks ');
    mkdirSync(directory);
    writeFileSync(join(directory, 'pre-merge-commit'), `#!/bin/sh\necho call >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
    symlinkSync(directory, join(repoRoot, '.hooks'));
    git(repoRoot, 'add', '--', '.hooks');
    git(repoRoot, 'commit', '-m', 'add hooks symlink');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.hooks');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(existsSync(log) && readFileSync(log, 'utf8')).toBe('call\n');
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
  });

  it('runs a tracked pre-merge-commit hook added by the worker under an untracked leader hooksPath directory', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, '.hooks'), { recursive: true });
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.hooks');
    const marker = join(repoRoot, '..', 'incoming-hook.log');
    const handle = await start();
    await handle.registerWorker(worker.name);
    mkdirSync(join(worker.worktreePath, '.hooks'), { recursive: true });
    writeFileSync(join(worker.worktreePath, '.hooks', 'pre-merge-commit'), [
      '#!/bin/sh',
      `echo ran >> ${JSON.stringify(marker)}`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    git(worker.worktreePath, 'add', '--', '.hooks/pre-merge-commit');
    git(worker.worktreePath, 'commit', '-m', 'add pre-merge-commit hook');
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(readFileSync(marker, 'utf8')).toBe('ran\n');
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(sha);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('keeps native no-hook behaviour when the leader checkout is a linked worktree', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.git/hooks');
    const log = join(repoRoot, '..', 'linked-post-merge.log');
    writeHook(repoRoot, 'post-merge', [`echo call >> ${JSON.stringify(log)}`]);
    git(repoRoot, 'checkout', '--detach');
    const leaderWt = join(repoRoot, '..', 'linked-leader');
    git(repoRoot, 'worktree', 'add', leaderWt, leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(existsSync(log)).toBe(false);
  });

  async function refusesWorkerHookAt(hooksPath: string): Promise<void> {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, 'tools'), { recursive: true });
    writeFileSync(join(repoRoot, 'tools', 'keep.txt'), 'keep\n');
    git(repoRoot, 'add', '--', 'tools/keep.txt');
    git(repoRoot, 'commit', '-m', 'add tools');
    mkdirSync(join(repoRoot, '.hooks'), { recursive: true });
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', hooksPath);
    const marker = join(repoRoot, '..', 'normalized-hook.log');
    const handle = await start();
    await handle.registerWorker(worker.name);
    mkdirSync(join(worker.worktreePath, '.hooks'), { recursive: true });
    writeFileSync(join(worker.worktreePath, '.hooks', 'pre-merge-commit'), [
      '#!/bin/sh',
      `echo ran >> ${JSON.stringify(marker)}`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    git(worker.worktreePath, 'add', '--', '.hooks/pre-merge-commit');
    git(worker.worktreePath, 'commit', '-m', 'add pre-merge-commit hook');
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(readFileSync(marker, 'utf8')).toBe('ran\n');
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(sha);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  }

  it.each([
    ['parent segments', () => 'tools/../.hooks'],
    ['leading dot', () => './tools/../.hooks'],
    ['repeated slashes', () => './/tools//..//.hooks'],
    ['trailing slash', () => 'tools/../.hooks/'],
    ['absolute path into the checkout', () => `${config.repoRoot.replace(/\\/g, '/')}/tools/../.hooks`],
  ])('normalizes %s before probing the incoming tree', async (_label, hooksPath) => {
    await refusesWorkerHookAt(hooksPath());
  });

  it.skipIf(process.platform === 'win32').each([
    ['link/../.hooks', 'deep/.hooks'],
    ['link/.hooks', 'deep/sub/.hooks'],
  ])(
    'finds the incoming hook of %s through the symlink, in %s',
    async (hooksPath, hooksDir) => {
      const { repoRoot, leaderBranch } = config;
      const worker = fixture.workers[0];
      mkdirSync(join(repoRoot, 'tools'), { recursive: true });
      writeFileSync(join(repoRoot, 'tools', 'keep.txt'), 'keep\n');
      mkdirSync(join(repoRoot, 'deep', 'sub'), { recursive: true });
      writeFileSync(join(repoRoot, 'deep', 'sub', 'keep.txt'), 'keep\n');
      symlinkSync('deep/sub', join(repoRoot, 'link'));
      git(repoRoot, 'add', '--', 'tools/keep.txt', 'deep/sub/keep.txt', 'link');
      git(repoRoot, 'commit', '-m', 'add symlinked directory');
      mkdirSync(join(repoRoot, hooksDir), { recursive: true });
      git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', hooksPath);
      const marker = join(repoRoot, '..', 'symlink-hook.log');
      const handle = await start();
      await handle.registerWorker(worker.name);
      mkdirSync(join(worker.worktreePath, hooksDir), { recursive: true });
      writeFileSync(join(worker.worktreePath, hooksDir, 'pre-merge-commit'), [
        '#!/bin/sh',
        `echo ran >> ${JSON.stringify(marker)}`,
        'exit 1',
        '',
      ].join('\n'), { mode: 0o755 });
      git(worker.worktreePath, 'add', '--', `${hooksDir}/pre-merge-commit`);
      git(worker.worktreePath, 'commit', '-m', 'add hook behind symlink');
      const sha = fixture.getBranchSha(worker.branch);

      await handle.pollOnce();

      expect(readFileSync(marker, 'utf8')).toBe('ran\n');
      expect(ancestryStatus(sha)).toBe(1);
      expect(fixture.getBranchSha(leaderBranch)).not.toBe(sha);
      expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['as written', () => 'link/../.hooks'],
    ['with a leading dot', () => './link/../.hooks'],
    ['as an absolute path', () => `${config.repoRoot}/link/../.hooks`],
  ])('runs the hook behind a symlink that the worker retargets, configured %s', async (_label, hooksPath) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    for (const [root, exitCode] of [[repoRoot, 0], [worker.worktreePath, 1]] as const) {
      const side = exitCode ? 'new' : 'old';
      mkdirSync(join(root, side, 'sub'), { recursive: true });
      mkdirSync(join(root, side, '.hooks'), { recursive: true });
      writeFileSync(join(root, side, 'sub', 'keep.txt'), 'keep\n');
      writeFileSync(join(root, side, '.hooks', 'pre-merge-commit'), [
        '#!/bin/sh',
        `echo ${side} >> ${JSON.stringify(join(repoRoot, '..', 'retargeted-hook.log'))}`,
        `exit ${exitCode}`,
        '',
      ].join('\n'), { mode: 0o755 });
      if (exitCode) {
        git(root, 'merge', '--ff-only', leaderBranch);
        rmSync(join(root, 'link'));
      }
      symlinkSync(`${side}/sub`, join(root, 'link'));
      git(root, 'add', '--', side, 'link');
      git(root, 'commit', '-m', `${side} hooks`);
    }
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', hooksPath());
    const sha = fixture.getBranchSha(worker.branch);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(readFileSync(join(repoRoot, '..', 'retargeted-hook.log'), 'utf8')).toBe('new\n');
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.skipIf(process.platform === 'win32')('finds the worker hooks path through an untracked symlink before a parent segment in its target', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'symlink-parent-hook.log');
    const external = join(repoRoot, '..', 'linked-hooks-parent');
    mkdirSync(join(external, 'child'), { recursive: true });
    mkdirSync(join(external, 'hooks'), { recursive: true });
    writeFileSync(join(external, 'hooks', 'pre-merge-commit'),
      `#!/bin/sh\necho ran >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
    mkdirSync(join(repoRoot, 'old-hooks'), { recursive: true });
    writeFileSync(join(repoRoot, 'old-hooks', 'keep.txt'), 'keep\n');
    symlinkSync('old-hooks', join(repoRoot, '.hooks'));
    git(repoRoot, 'add', '--', 'old-hooks', '.hooks');
    git(repoRoot, 'commit', '-m', 'add hooks symlink');
    // Only the leader checkout has this untracked symlink, and the worker's target crosses it before `..`.
    symlinkSync(join(external, 'child'), join(repoRoot, 'link'));
    git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
    rmSync(join(worker.worktreePath, '.hooks'));
    symlinkSync(`${repoRoot}/link/../hooks`, join(worker.worktreePath, '.hooks'));
    git(worker.worktreePath, 'commit', '-am', 'retarget hooks symlink');
    const sha = fixture.getBranchSha(worker.branch);
    const base = fixture.getBranchSha(leaderBranch);
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.hooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(existsSync(log) && readFileSync(log, 'utf8')).toBe('ran\n');
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  describe.skipIf(process.platform === 'win32')('when the worker retargets a tracked symlink', () => {
    const places: Record<string, () => string> = {
      'the Git directory': () => '.git/hooks',
      'an external directory': () => join(config.repoRoot, '..', 'outside-hooks'),
      'an external directory by a relative path': () => '../outside-hooks',
      'an untracked directory': () => 'local-hooks',
      'an untracked directory by an absolute path': () => join(config.repoRoot, 'local-hooks'),
      'a versioned directory by an absolute path': () => join(config.repoRoot, 'versioned-hooks'),
    };
    const external = 'an external directory';
    const others = Object.keys(places).filter(place => place !== external);

    it.each([
      ...others.map(place => ['the Git directory', place]).filter(([from, to]) => from !== to),
      ['the Git directory', external],
      ...others.map(place => [external, place]).filter(([, to]) => !to!.startsWith(external)),
    ].flatMap(row => [[...row, false], [...row, true]]) as Array<[string, string, boolean]>)(
      'from %s to %s, runs the hook it then names (absolute: %s)',
      async (from, to, absolute) => {
        const { repoRoot, leaderBranch } = config;
        const worker = fixture.workers[0];
        const log = join(repoRoot, '..', 'retargeted-hook.log');
        for (const place of [from, to]) {
          const directory = resolve(repoRoot, places[place]!());
          mkdirSync(directory, { recursive: true });
          writeFileSync(join(directory, 'pre-merge-commit'),
            `#!/bin/sh\necho '${place}' >> ${JSON.stringify(log)}\nexit ${place === to ? 1 : 0}\n`, { mode: 0o755 });
        }
        symlinkSync(places[from]!(), join(repoRoot, '.hooks'));
        git(repoRoot, 'add', '--', '.hooks');
        if (existsSync(join(repoRoot, 'versioned-hooks'))) git(repoRoot, 'add', '--', 'versioned-hooks');
        git(repoRoot, 'commit', '-m', 'add hooks symlink');
        git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
        rmSync(join(worker.worktreePath, '.hooks'));
        symlinkSync(places[to]!(), join(worker.worktreePath, '.hooks'));
        git(worker.worktreePath, 'commit', '-am', 'retarget hooks symlink');
        const sha = fixture.getBranchSha(worker.branch);
        const base = fixture.getBranchSha(leaderBranch);
        git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', absolute ? `${repoRoot}/.hooks` : '.hooks');
        const handle = await start();
        await handle.registerWorker(worker.name, base);

        await handle.pollOnce();

        expect(existsSync(log) && readFileSync(log, 'utf8')).toBe(`${to}\n`);
        expect(ancestryStatus(sha)).toBe(1);
        expect(fixture.getBranchSha(leaderBranch)).toBe(base);
        expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      },
    );
  });

  it.skipIf(process.platform === 'win32')('runs the hook of a directory that only the leader has when the worker links to it', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(leaderBranch);
    const log = join(repoRoot, '..', 'leader-directory-hook.log');
    mkdirSync(join(repoRoot, 'versioned-hooks'));
    writeFileSync(join(repoRoot, 'versioned-hooks', 'pre-merge-commit'),
      `#!/bin/sh\necho versioned >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
    git(repoRoot, 'add', '--', 'versioned-hooks');
    git(repoRoot, 'commit', '-m', 'add versioned hooks');
    symlinkSync('versioned-hooks', join(worker.worktreePath, '.hooks'));
    git(worker.worktreePath, 'add', '--', '.hooks');
    git(worker.worktreePath, 'commit', '-m', 'link to the hooks');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', '.hooks');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(existsSync(log) && readFileSync(log, 'utf8')).toBe('versioned\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.skipIf(process.platform === 'win32').each((['worker', 'leader'] as const).flatMap(side =>
    ['.git/hooks', '../shared-hooks'].flatMap(target => [false, true].map(absolute => [side, target, absolute] as const))))(
    'runs no hook when the %s deletes the tracked symlink to %s (absolute: %s)',
    async (side, target, absolute) => {
      const { repoRoot, leaderBranch } = config;
      const worker = fixture.workers[0];
      const log = join(repoRoot, '..', 'deleted-link-hook.log');
      mkdirSync(join(repoRoot, target), { recursive: true });
      writeFileSync(join(repoRoot, target, 'pre-merge-commit'),
        `#!/bin/sh\necho ran >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
      symlinkSync(target, join(repoRoot, '.hooks'));
      git(repoRoot, 'add', '--', '.hooks');
      git(repoRoot, 'commit', '-m', 'link to the hooks');
      const base = fixture.getBranchSha(leaderBranch);
      git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
      const root = side === 'worker' ? worker.worktreePath : repoRoot;
      git(root, 'rm', '-q', '--', '.hooks');
      git(root, 'commit', '-m', 'drop the hooks link');
      git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', absolute ? `${repoRoot}/.hooks` : '.hooks');
      const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
      const handle = await start();
      await handle.registerWorker(worker.name, base);

      await handle.pollOnce();

      expect(existsSync(log)).toBe(false);
      expect(ancestryStatus(sha)).toBe(0);
      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    },
  );

  describe.skipIf(process.platform === 'win32')('with a tracked symlink into the Git directory', () => {
    type Side = 'link' | 'directory';
    const setSide = (root: string, side: Side, log: string, exitCode: number): void => {
      rmSync(join(root, '.hooks'), { recursive: true, force: true });
      if (side === 'link') {
        symlinkSync('.git/hooks', join(root, '.hooks'));
      } else {
        mkdirSync(join(root, '.hooks'));
        writeFileSync(join(root, '.hooks', 'pre-merge-commit'),
          `#!/bin/sh\necho versioned >> ${JSON.stringify(log)}\nexit ${exitCode}\n`, { mode: 0o755 });
      }
      git(root, 'add', '-A', '--', '.hooks');
      git(root, 'commit', '-m', `hooks ${side}`);
    };

    it.each([
      ['the worker replaces the symlink with a directory', 'link', undefined, 'directory', 'versioned'],
      ['the worker replaces the directory with a symlink', 'directory', undefined, 'link', 'shared'],
      ['the leader replaced the directory with a symlink', 'directory', 'link', undefined, 'shared'],
      ['the leader replaced the symlink with a directory', 'link', 'directory', undefined, 'versioned'],
      ['nobody changes the symlink', 'link', undefined, undefined, 'shared'],
    ].flatMap(row => [[...row, false], [...row, true]]) as Array<[string, Side, Side | undefined, Side | undefined, string, boolean]>)(
      'runs the hook of the merged checkout when %s (%s, %s, %s: %s, absolute: %s)',
      async (_label, before, leader, incoming, expected, absolute) => {
        const { repoRoot, leaderBranch } = config;
        const worker = fixture.workers[0];
        const log = join(repoRoot, '..', 'merged-hook.log');
        writeHook(repoRoot, 'pre-merge-commit', [
          `echo shared >> ${JSON.stringify(log)}`,
          `exit ${expected === 'shared' ? 1 : 0}`,
        ]);
        const versionedExit = expected === 'versioned' ? 1 : 0;
        setSide(repoRoot, before, log, versionedExit);
        git(worker.worktreePath, 'merge', '--ff-only', leaderBranch);
        if (leader) setSide(repoRoot, leader, log, versionedExit);
        if (incoming) setSide(worker.worktreePath, incoming, log, versionedExit);
        git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', absolute ? `${repoRoot}/.hooks` : '.hooks');
        const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
        const base = fixture.getBranchSha(leaderBranch);
        const handle = await start();
        await handle.registerWorker(worker.name, git(repoRoot, 'merge-base', leaderBranch, sha));

        await handle.pollOnce();

        expect(existsSync(log) && readFileSync(log, 'utf8')).toBe(`${expected}\n`);
        expect(ancestryStatus(sha)).toBe(1);
        expect(fixture.getBranchSha(leaderBranch)).toBe(base);
        expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      },
    );
  });

  it.each([
    ['a dot', () => '.'],
    ['a dot and a slash', () => './'],
    ['a parent segment', () => 'tools/..'],
    ['an absolute path', () => config.repoRoot.replace(/\\/g, '/')],
  ])('runs an incoming hook in the checkout root, configured as %s', async (_label, hooksPath) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, 'tools'));
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', hooksPath());
    const marker = join(repoRoot, '..', 'root-hook.log');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    writeFileSync(join(worker.worktreePath, 'pre-merge-commit'), [
      '#!/bin/sh',
      `echo ran >> ${JSON.stringify(marker)}`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    git(worker.worktreePath, 'add', '--', 'pre-merge-commit');
    git(worker.worktreePath, 'commit', '-m', 'add root hook');
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(existsSync(marker) && readFileSync(marker, 'utf8')).toBe('ran\n');
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  function commitTrackedHooks(
    repoRoot: string,
    files: Record<string, { content: string; mode?: number }>,
  ): string {
    for (const [name, { content, mode }] of Object.entries(files)) {
      const path = join(repoRoot, name);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, content, mode === undefined ? undefined : { mode });
    }
    git(repoRoot, 'add', '--', ...Object.keys(files));
    git(repoRoot, 'commit', '-m', 'track hooks folder');
    return git(repoRoot, 'rev-parse', 'HEAD');
  }

  function writeUntrackedHook(repoRoot: string, name: string, lines: string[], mode = 0o755): void {
    mkdirSync(join(repoRoot, '.githooks'), { recursive: true });
    writeFileSync(join(repoRoot, '.githooks', name), ['#!/bin/sh', ...lines, ''].join('\n'), { mode });
  }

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
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture, hasExited } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { createDrainGit, DrainTimeout, recoverDrainReservation } from '../drain-git.js';
import { addSubtreeCandidates } from '../drain-subtree.js';
import { installDrainHooks } from '../drain-hook-proxy.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { releaseNestedIndex } from '../drain-nested-index.js';

describe('Team drain Git POSIX crash recovery', () => {
  const { setup, cleanup, start, drain, ancestryStatus, git, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  it.skipIf(process.platform === 'win32')('recovers directory-renamed checkout paths without a merge-tree preview and permits retry', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, 'old'));
    git(repoRoot, 'mv', 'README.md', 'old/README.md');
    git(repoRoot, 'commit', '-qm', 'Create shared directory');
    git(worker.worktreePath, 'reset', '--hard', leaderBranch);
    git(repoRoot, 'mv', 'old', 'new');
    git(repoRoot, 'commit', '-qm', 'Rename directory on leader');
    git(repoRoot, 'config', 'merge.directoryRenames', 'true');
    await fixture.commitFile(worker.name, 'old/a-first.txt', 'first\n');
    const sha = await fixture.commitFile(worker.name, 'old/z-last.bin', 'last\n');
    const merger = join(repoRoot, '..', 'directory-rename-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const base = git(merger, 'rev-parse', 'HEAD');
    writeFileSync(join(merger, '.gitattributes'), 'z-last.bin filter=slow\n');
    writeFileSync(join(merger, 'new/unrelated.txt'), 'keep before\n');
    git(merger, 'config', 'filter.slow.smudge',
      'cat; cp new/a-first.txt observed && echo keep-during > unrelated-during.txt && sleep 5');
    const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      // Git before 2.38 cannot supply a merge-tree --write-tree preview.
      await runner.prepareCheckout(base, undefined, sha);
      await expect(runner.git(merger, 'merge', '--no-ff', '--no-edit', sha)).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(readFileSync(join(merger, 'observed'), 'utf8')).toBe('first\n');
    expect(existsSync(join(merger, 'new/a-first.txt'))).toBe(false);
    expect(existsSync(join(merger, 'new/z-last.bin'))).toBe(false);
    expect(readFileSync(join(merger, 'new/unrelated.txt'), 'utf8')).toBe('keep before\n');
    expect(readFileSync(join(merger, 'unrelated-during.txt'), 'utf8')).toBe('keep-during\n');
    expect(git(merger, 'rev-parse', 'HEAD')).toBe(base);

    git(merger, 'config', 'filter.slow.smudge', 'cat');
    const retry = createDrainGit(Date.now() + 5000, merger, `refs/heads/${leaderBranch}`);
    try {
      await retry.git(merger, 'read-tree', 'HEAD');
      await retry.prepareCheckout(base, undefined, sha);
      await retry.git(merger, 'merge', '--no-ff', '--no-edit', sha);
    } finally {
      await retry.dispose();
    }
    expect(readFileSync(join(merger, 'new/a-first.txt'), 'utf8')).toBe('first\n');
    expect(readFileSync(join(merger, 'new/z-last.bin'), 'utf8')).toBe('last\n');
    expect(ancestryStatus(sha)).toBe(0);
  }, 15000);

  it.skipIf(process.platform === 'win32').each([
    '-Xsubtree=subdir',
    '-X subtree=subdir',
    '--strategy-option=subtree=subdir',
    '--strategy-option subtree=subdir',
    '-Xsubtree',
    '--strategy-option=subtree',
  ])('recovers shifted checkout paths for %s and permits retry', async option => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, 'subdir'));
    git(repoRoot, 'mv', 'README.md', 'subdir/README.md');
    git(repoRoot, 'commit', '-qm', 'Move tree under subdir');
    git(repoRoot, 'config', 'merge.directoryRenames', 'false');
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, option);
    await fixture.commitFile(worker.name, 'a-first.txt', 'first\n');
    const sha = await fixture.commitFile(worker.name, 'z-last.bin', 'last\n');
    const merger = join(repoRoot, '..', 'subtree-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const base = git(merger, 'rev-parse', 'HEAD');
    writeFileSync(join(merger, '.gitattributes'), 'z-last.bin filter=slow\n');
    writeFileSync(join(merger, 'subdir/unrelated.txt'), 'keep before\n');
    git(merger, 'config', 'filter.slow.smudge',
      'cat; cp subdir/a-first.txt observed && echo keep-during > unrelated-during.txt && sleep 5');
    const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      // Directory renames are disabled, so the preview retains incoming names.
      await runner.prepareCheckout(base, sha, sha);
      await expect(runner.git(merger, 'merge', '--no-ff', '--no-edit', sha)).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(readFileSync(join(merger, 'observed'), 'utf8')).toBe('first\n');
    expect(existsSync(join(merger, 'subdir/a-first.txt'))).toBe(false);
    expect(readFileSync(join(merger, 'subdir/unrelated.txt'), 'utf8')).toBe('keep before\n');
    expect(readFileSync(join(merger, 'unrelated-during.txt'), 'utf8')).toBe('keep-during\n');
    expect(git(merger, 'rev-parse', 'HEAD')).toBe(base);

    git(merger, 'config', 'filter.slow.smudge', 'cat');
    const retry = createDrainGit(Date.now() + 5000, merger, `refs/heads/${leaderBranch}`);
    try {
      await retry.git(merger, 'read-tree', 'HEAD');
      await retry.prepareCheckout(base, sha, sha);
      await retry.git(merger, 'merge', '--no-ff', '--no-edit', sha);
    } finally {
      await retry.dispose();
    }
    expect(readFileSync(join(merger, 'subdir/a-first.txt'), 'utf8')).toBe('first\n');
    expect(readFileSync(join(merger, 'subdir/z-last.bin'), 'utf8')).toBe('last\n');
    expect(ancestryStatus(sha)).toBe(0);
  }, 15000);

  it.skipIf(process.platform === 'win32').each(['single', 'multi-value'])('recovers shifted checkout paths for pull.twohead %s and permits retry', async mode => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, 'subdir'));
    git(repoRoot, 'mv', 'README.md', 'subdir/README.md');
    git(repoRoot, 'commit', '-qm', 'Move tree under subdir');
    git(repoRoot, 'config', 'merge.directoryRenames', 'false');
    if (mode === 'multi-value') {
      git(repoRoot, 'config', '--add', 'pull.twohead', 'recursive');
      git(repoRoot, 'config', '--add', 'pull.twohead', 'subtree');
    } else {
      git(repoRoot, 'config', 'pull.twohead', 'subtree');
    }
    await fixture.commitFile(worker.name, 'a-first.txt', 'first\n');
    const sha = await fixture.commitFile(worker.name, 'z-last.bin', 'last\n');
    const merger = join(repoRoot, '..', 'twohead-subtree-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const base = git(merger, 'rev-parse', 'HEAD');
    writeFileSync(join(merger, '.gitattributes'), 'z-last.bin filter=slow\n');
    writeFileSync(join(merger, 'subdir/unrelated.txt'), 'keep before\n');
    git(merger, 'config', 'filter.slow.smudge',
      'cat; cp subdir/a-first.txt observed && echo keep-during > unrelated-during.txt && sleep 5');
    const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      await runner.prepareCheckout(base, sha, sha);
      await expect(runner.git(merger, 'merge', '--no-ff', '--no-edit', sha)).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(readFileSync(join(merger, 'observed'), 'utf8')).toBe('first\n');
    expect(existsSync(join(merger, 'subdir/a-first.txt'))).toBe(false);
    expect(readFileSync(join(merger, 'subdir/unrelated.txt'), 'utf8')).toBe('keep before\n');
    expect(readFileSync(join(merger, 'unrelated-during.txt'), 'utf8')).toBe('keep-during\n');
    expect(git(merger, 'rev-parse', 'HEAD')).toBe(base);

    git(merger, 'config', 'filter.slow.smudge', 'cat');
    const retry = createDrainGit(Date.now() + 5000, merger, `refs/heads/${leaderBranch}`);
    try {
      await retry.git(merger, 'read-tree', 'HEAD');
      await retry.prepareCheckout(base, sha, sha);
      await retry.git(merger, 'merge', '--no-ff', '--no-edit', sha);
    } finally {
      await retry.dispose();
    }
    expect(readFileSync(join(merger, 'subdir/a-first.txt'), 'utf8')).toBe('first\n');
    expect(readFileSync(join(merger, 'subdir/z-last.bin'), 'utf8')).toBe('last\n');
    expect(ancestryStatus(sha)).toBe(0);
  }, 15000);

  it.skipIf(process.platform === 'win32')('resolves pull.twohead and mergeOptions precedence like Git merge', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, 'subdir'));
    git(repoRoot, 'mv', 'README.md', 'subdir/README.md');
    git(repoRoot, 'commit', '-qm', 'Move tree under subdir');
    git(repoRoot, 'config', 'merge.directoryRenames', 'false');
    const leaderSha = git(repoRoot, 'rev-parse', 'HEAD');
    const workerSha = await fixture.commitFile(worker.name, 'a-first.txt', 'first\n');
    const leaderRef = `refs/heads/${leaderBranch}`;
    const run = async (cwd: string, args: string[]) => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.stderr || `git ${args[0]} exited ${result.status}`);
      return result.stdout;
    };
    const candidatesFor = async () => {
      const candidates = new Set(['a-first.txt']);
      await addSubtreeCandidates(run, repoRoot, leaderRef, leaderSha, workerSha, candidates, Date.now() + 5000);
      return candidates;
    };
    const resetConfig = () => {
      for (const key of [`branch.${leaderBranch}.mergeOptions`, 'pull.twohead']) {
        try { git(repoRoot, 'config', '--unset-all', key); } catch { /* Absent configuration. */ }
      }
    };

    resetConfig();
    git(repoRoot, 'config', 'pull.twohead', 'subtree');
    expect((await candidatesFor()).has('subdir/a-first.txt')).toBe(true);

    resetConfig();
    git(repoRoot, 'config', '--add', 'pull.twohead', 'recursive');
    git(repoRoot, 'config', '--add', 'pull.twohead', 'subtree');
    expect(git(repoRoot, 'config', '--get', 'pull.twohead')).toBe('subtree');
    expect((await candidatesFor()).has('subdir/a-first.txt')).toBe(true);

    resetConfig();
    git(repoRoot, 'config', '--add', 'pull.twohead', 'subtree');
    git(repoRoot, 'config', '--add', 'pull.twohead', 'recursive');
    expect(git(repoRoot, 'config', '--get', 'pull.twohead')).toBe('recursive');
    expect((await candidatesFor()).has('subdir/a-first.txt')).toBe(false);

    resetConfig();
    git(repoRoot, 'config', 'pull.twohead', 'subtree ort');
    expect((await candidatesFor()).has('subdir/a-first.txt')).toBe(true);

    resetConfig();
    git(repoRoot, 'config', 'pull.twohead', 'ort subtree');
    expect((await candidatesFor()).has('subdir/a-first.txt')).toBe(true);

    resetConfig();
    git(repoRoot, 'config', 'pull.twohead', 'subtree');
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '-s recursive');
    expect((await candidatesFor()).has('subdir/a-first.txt')).toBe(false);

    resetConfig();
    git(repoRoot, 'config', 'pull.twohead', 'recursive');
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '-s subtree');
    expect((await candidatesFor()).has('subdir/a-first.txt')).toBe(true);
  });

  it.runIf(process.platform === 'linux').each(['--only', '--all', '--all -s', '--all --amend', '-a', '--include', '-i', '-aqm', '-qim', '-oqm', '-qm', 'pre-commit', 'post-index-change'])('recovers main checkout commit %s indexes after nested cancellation', async (scenario) => {
    const early = scenario === 'pre-commit' || scenario === 'post-index-change';
    const mode = early ? '--all' : scenario;
    config.drainTimeoutMs = 2000;
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'incoming.txt', 'incoming\n');
    const selected = 'selected.txt';
    writeFileSync(join(config.repoRoot, selected), 'before\n');
    git(config.repoRoot, 'add', '--', selected);
    git(config.repoRoot, 'commit', '-qm', 'Selected path baseline');
    writeFileSync(join(config.repoRoot, selected), 'after\n');
    vi.stubEnv('NESTED_MAIN', config.repoRoot);
    installGitHook('pre-merge-commit', [
      'unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE',
      `NESTED_COMMIT=1 git -C "$NESTED_MAIN" commit ${mode.endsWith('m') ? mode : mode + ' -qm'} nested${mode.startsWith('--all') || mode.startsWith('-a') ? '' : ' -- selected.txt'} || exit 1`,
    ].join('\n'));
    const hook = installGitHook(early ? scenario : 'reference-transaction', [
      '[ "$NESTED_COMMIT" = 1 ] || exit 0',
      early ? ':' : '[ "$1" = prepared ] || exit 0; cat >/dev/null',
      'git rev-parse --path-format=absolute --git-path index > "$0.index"',
      'test -f "$(git rev-parse --absolute-git-dir)/index.lock" && echo index > "$0.locks"',
      'test ! -f "$(git rev-parse --absolute-git-dir)/next-index-$PPID.lock" || echo next >> "$0.locks"',
      'echo "$PPID" > "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 6',
    ].join('\n'));

    expect((await drain(handle)).unmerged).toContainEqual({ workerName: 'worker-1', reason: 'drain-timeout' });
    expect(existsSync(hook + '.ready')).toBe(true);
    const pid = readFileSync(hook + '.ready', 'utf8').trim();
    const common = git(config.repoRoot, 'rev-parse', '--absolute-git-dir');
    expect(readFileSync(hook + '.index', 'utf8').trim()).toBe(join(common, scenario === 'pre-commit' ? 'index.lock' : 'index'));
    expect(readFileSync(hook + '.locks', 'utf8')).toBe(['--only', '-oqm', '-qm'].includes(mode) ? 'index\nnext\n' : 'index\n');
    expect(existsSync(join(common, 'index.lock'))).toBe(false);
    expect(existsSync(join(common, `next-index-${pid}.lock`))).toBe(false);
    git(config.repoRoot, 'add', '--', selected);
    expect(git(config.repoRoot, 'diff', '--cached', '--name-only')).toContain(selected);
  }, 10000);

  it('releases only matching nested index pins and preserves replaced or unrelated locks', () => {
    const common = git(config.repoRoot, 'rev-parse', '--absolute-git-dir');
    const scratch = join(common, 'nested-index-test');
    mkdirSync(scratch);
    const main = join(common, 'index.lock');
    const next = join(common, 'next-index-123.lock');
    const foreign = join(common, 'next-index-456.lock');
    writeFileSync(main, 'owned');
    writeFileSync(next, 'owned');
    writeFileSync(foreign, 'foreign');
    linkSync(main, join(scratch, 'nested-index.lock'));
    linkSync(next, join(scratch, 'nested-next-index-123.lock'));
    unlinkSync(main);
    writeFileSync(main, 'replacement');

    releaseNestedIndex(scratch, common);

    expect(readFileSync(main, 'utf8')).toBe('replacement');
    expect(readFileSync(foreign, 'utf8')).toBe('foreign');
    expect(existsSync(next)).toBe(false);
  });

  it.runIf(process.platform === 'linux').each(['update-ref', '--all', '-a'])('does not capture unrelated main index locks during nested %s writes', async (mode) => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    // The merger reset must not move the nested commit's branch back.
    if (mode !== 'update-ref') git(config.repoRoot, 'checkout', '--detach');
    const common = git(config.repoRoot, 'rev-parse', '--absolute-git-dir');
    const main = join(common, 'index.lock');
    const next = join(common, 'next-index-123.lock');
    writeFileSync(main, 'foreign main index lock');
    writeFileSync(next, 'foreign temporary index lock');
    vi.stubEnv('NESTED_MAIN', config.repoRoot);
    installGitHook('post-index-change', [
      '[ "$NESTED_INDEX_WRITE" != 1 ] || exit 0',
      'export NESTED_INDEX_WRITE=1',
      'unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE',
      ...(mode === 'update-ref' ? [
        'git -C "$NESTED_MAIN" update-ref refs/heads/bookkeeping HEAD || exit 1',
      ] : [
        'export GIT_INDEX_FILE="$NESTED_MAIN/alternate-index"',
        'git -C "$NESTED_MAIN" read-tree HEAD || exit 1',
        `git -C "$NESTED_MAIN" commit ${mode} --allow-empty -qm bookkeeping || exit 1`,
      ]),
    ].join('\n'));
    const session = createDrainGit(Date.now() + 5000, merger, 'refs/heads/' + config.leaderBranch);
    try {
      await session.git(merger, 'reset', '--hard', 'HEAD');
      if (mode === 'update-ref') {
        expect(git(config.repoRoot, 'rev-parse', 'refs/heads/bookkeeping')).toBe(git(config.repoRoot, 'rev-parse', 'HEAD'));
      } else {
        expect(git(config.repoRoot, 'log', '-1', '--format=%s')).toBe('bookkeeping');
      }
    } finally {
      await session.dispose();
    }
    expect(readFileSync(main, 'utf8')).toBe('foreign main index lock');
    expect(readFileSync(next, 'utf8')).toBe('foreign temporary index lock');
  });

  it.skipIf(process.platform === 'win32')('pins nested writes without a user reference hook', async () => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    installGitHook('post-index-change', 'git update-ref refs/heads/bookkeeping HEAD');
    const session = createDrainGit(Date.now() + 5000, merger, 'refs/heads/' + config.leaderBranch);
    try {
      await session.git(merger, 'reset', '--hard', 'HEAD');
      const scratch = readdirSync(dir).find(name => name.startsWith('omc-drain-'))!;
      expect(git(merger, 'rev-parse', 'refs/heads/bookkeeping')).toBe(git(merger, 'rev-parse', 'HEAD'));
      expect(existsSync(join(dir, scratch, 'refs/heads/bookkeeping.lock'))).toBe(true);
    } finally {
      await session.dispose();
    }
  });

  it.runIf(process.platform === 'linux').each([false, true])('recovers a batch killed before acknowledgement without removing a replacement lock (packed deletion: %s)', async packed => {
    const { repoRoot, leaderBranch } = config;
    const ref = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'batch-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    if (packed) {
      git(repoRoot, 'branch', 'first');
      git(repoRoot, 'branch', 'second');
      git(repoRoot, 'pack-refs', '--all');
    }
    const name = 'omc-drain-ABC123';
    const scratch = join(dir, name);
    mkdirSync(scratch);
    const proxy = installDrainHooks(common, join(common, 'hooks'), scratch, ref, join(common, ref + '.lock'));
    const writer = spawn('git', ['-c', `include.path=${proxy.scope}`, 'update-ref', '--stdin'], {
      cwd: merger, detached: true, env: { ...process.env, GIT_TRACE2: '/dev/null', OMC_DRAIN_WRITER: 'update-ref' },
    });
    const closed = once(writer, 'close');
    try {
      writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: writer.pid, name }));
      linkSync(join(scratch, 'owner'), join(dir, 'index.lock'));
      writeFileSync(join(scratch, 'git-pid'), String(writer.pid));
      writer.stdin.end(packed ? 'delete refs/heads/first\ndelete refs/heads/second\n'
        : 'create refs/heads/first HEAD\ncreate refs/heads/second HEAD\n');
      await vi.waitFor(() => expect(readdirSync(scratch).some(file => file.endsWith('.pending'))).toBe(true), { timeout: 5000 });
    } finally {
      if (writer.exitCode === null) process.kill(-writer.pid!, 'SIGKILL');
      await closed;
    }
    const replacement = join(common, 'refs/heads/second.lock');
    unlinkSync(replacement);
    writeFileSync(replacement, 'foreign');
    recoverDrainReservation(dir, ref);
    expect(existsSync(scratch)).toBe(false);
    expect(readFileSync(replacement, 'utf8')).toBe('foreign');
    if (packed) git(repoRoot, 'branch', '-D', 'first');
    else git(repoRoot, 'update-ref', 'refs/heads/first', 'HEAD');
  });

  it('defers a failed reservation release without discarding the shutdown report', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'rejected.txt', 'pending\n');
    installGitHook('pre-merge-commit', 'exit 1');
    const dir = git(handle.getState().mergerWorktreePath, 'rev-parse', '--absolute-git-dir');
    const lock = join(dir, 'index.lock');
    const original = fs.unlinkSync;
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(path => {
      if (path === lock) throw new Error('index.lock busy');
      original(path);
    });
    syncBuiltinESMExports();
    try {
      expect((await drain(handle)).unmerged).toContainEqual({ workerName: 'worker-1', reason: 'git-error' });
    } finally {
      unlink.mockRestore();
      syncBuiltinESMExports();
    }
    expect(existsSync(lock)).toBe(true);
    recoverDrainReservation(dir, 'refs/heads/' + config.leaderBranch);
    expect(existsSync(lock)).toBe(false);
  });

  it.each(['corrupt index', 'cleanup timeout'])('recovers a deferred checkout journal in the same process after %s', async reason => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/' + config.leaderBranch;
    const base = git(merger, 'rev-parse', 'HEAD');
    const lock = join(dir, 'index.lock');
    const candidate = join(merger, 'new.txt');
    const contents = 'interrupted checkout with concurrent edits\n';
    const session = createDrainGit(Date.now() + 5000, merger, ref);
    let scratch!: string;
    let index!: Buffer;
    try {
      await session.git(merger, 'read-tree', 'HEAD');
      scratch = join(dir, readdirSync(dir).find(name => name.startsWith('omc-drain-'))!);
      index = readFileSync(join(scratch, 'index'));
      writeFileSync(join(scratch, 'checkout.json'), JSON.stringify({ base, candidates: ['new.txt'] }));
      writeFileSync(candidate, contents);
      if (reason === 'corrupt index') writeFileSync(join(scratch, 'index'), 'corrupt index');
    } finally {
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now');
      if (reason === 'cleanup timeout') clock.mockImplementation(() => now += 1000);
      try { await session.dispose(); } finally { clock.mockRestore(); }
    }

    try {
      expect(existsSync(lock)).toBe(true);
      expect(JSON.parse(readFileSync(join(scratch, 'checkout.json'), 'utf8'))).toEqual({
        base, candidates: ['new.txt'],
      });
      expect(readFileSync(candidate, 'utf8')).toBe(contents);
    } finally {
      if (reason === 'corrupt index') writeFileSync(join(scratch, 'index'), index);
      else expect(readFileSync(join(scratch, 'index'))).toEqual(index);
    }

    recoverDrainReservation(dir, ref);

    expect(existsSync(lock)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(candidate)).toBe(false);
    const saved = readdirSync(dirname(merger)).filter(entry => entry.startsWith('merger-interrupted-'));
    expect(saved).toHaveLength(1);
    const recovered = join(dirname(merger), saved[0]);
    expect(readdirSync(recovered)).toEqual(['new.txt']);
    expect(readFileSync(join(recovered, 'new.txt'), 'utf8')).toBe(contents);
  });

  it.skipIf(process.platform === 'win32')('resumes a partially preserved checkout journal after dispose cleanup times out', async () => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/' + config.leaderBranch;
    const base = git(merger, 'rev-parse', 'HEAD');
    const lock = join(dir, 'index.lock');
    const names = Array.from({ length: 250 }, (_, index) => `preserved-${String(index).padStart(3, '0')}.txt`);
    const session = createDrainGit(Date.now() + 5000, merger, ref);
    let scratch!: string;
    const clock = vi.spyOn(Date, 'now');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = Date.now();
    try {
      await session.git(merger, 'read-tree', 'HEAD');
      scratch = join(dir, readdirSync(dir).find(name => name.startsWith('omc-drain-'))!);
      writeFileSync(join(scratch, 'checkout.json'), JSON.stringify({ base, candidates: names }));
      for (const name of names) writeFileSync(join(merger, name), `preserve ${name}\n`);
      clock.mockImplementation(() => now += 1);
      await session.dispose();
    } finally {
      clock.mockRestore();
      warn.mockRestore();
    }

    // Disposal moved some candidates before its deadline expired and left the
    // reservation for restart recovery to finish the remaining walk.
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(scratch)).toBe(true);
    expect(names.some(name => !existsSync(join(merger, name)))).toBe(true);
    expect(names.some(name => existsSync(join(merger, name)))).toBe(true);

    recoverDrainReservation(dir, ref);

    expect(existsSync(lock)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    for (const name of names) expect(existsSync(join(merger, name))).toBe(false);
    const saved = readdirSync(dirname(merger)).filter(entry => entry.startsWith('merger-interrupted-'));
    const preserved = new Map<string, string>();
    for (const directory of saved) {
      for (const name of readdirSync(join(dirname(merger), directory))) {
        preserved.set(name, readFileSync(join(dirname(merger), directory, name), 'utf8'));
      }
    }
    expect(preserved).toEqual(new Map(names.map(name => [name, `preserve ${name}\n`])));
  });

  it.runIf(process.platform === 'linux').each([true, false])('checks recovery claimant creation identity (matching: %s)', async matching => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const name = 'omc-drain-ABC123';
    const scratch = join(dir, name);
    const lock = join(dir, 'index.lock');
    const owner = spawnSync('git', ['--version']).pid;
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: owner, name }));
    linkSync(join(scratch, 'owner'), lock);
    const identity = currentStrictProcessStartIdentity()!;
    const token = matching ? identity : identity.replace(/^linux:/, 'linux:other-');
    const claim = `recovering-${process.pid}.${Buffer.from(token).toString('base64url')}`;
    writeFileSync(join(scratch, claim), String(owner));
    recoverDrainReservation(dir, 'refs/heads/' + config.leaderBranch);
    expect(existsSync(lock)).toBe(matching);
    expect(existsSync(scratch)).toBe(matching);
  });

  it('resumes interrupted pin cleanup without stealing a live recovery claim', async () => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/' + config.leaderBranch;
    const owner = spawnSync('git', ['--version']).pid;
    for (const claimant of [owner, process.pid]) {
      const name = 'omc-drain-ABC123';
      const scratch = join(dir, name);
      const lock = join(dir, 'index.lock');
      const pin = join(dir, 'HEAD.lock');
      mkdirSync(scratch);
      writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: owner, name }));
      linkSync(join(scratch, 'owner'), lock);
      writeFileSync(join(scratch, `recovering-${claimant}`), String(owner));
      writeFileSync(pin, '');
      linkSync(pin, join(scratch, 'HEAD-pin'));
      const operation = join(fixture.repoRoot, '.git', 'CHERRY_PICK_HEAD.lock');
      writeFileSync(operation, '');
      linkSync(operation, join(scratch, 'common-CHERRY_PICK_HEAD-pin'));
      recoverDrainReservation(dir, ref);
      expect(existsSync(operation)).toBe(claimant === process.pid);
      expect(existsSync(lock)).toBe(claimant === process.pid);
      expect(existsSync(pin)).toBe(claimant === process.pid);
    }
  });

  it.runIf(process.platform === 'linux').each([
    { ownerMatches: false, groupIdentity: 'matching', retainsLock: true },
    { ownerMatches: false, groupIdentity: 'stale-boot', retainsLock: false },
    { ownerMatches: false, groupIdentity: 'legacy', retainsLock: true },
    { ownerMatches: true, groupIdentity: 'stale-boot', retainsLock: true },
  ] as const)('checks runtime and detached Git identities: $ownerMatches / $groupIdentity', async ({ ownerMatches, groupIdentity, retainsLock }) => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/' + config.leaderBranch;
    const name = 'omc-drain-ABC123';
    const scratch = join(dir, name);
    const lock = join(dir, 'index.lock');
    const runtimeIdentity = currentStrictProcessStartIdentity();
    expect(runtimeIdentity).toMatch(/^linux:[^:]+:[1-9]\d*$/);
    // Preserve the live PID and start ticks, changing only the boot identity.
    const staleRuntimeIdentity = runtimeIdentity!.replace(/^linux:[^:]+:/, 'linux:stale-boot:');
    expect(staleRuntimeIdentity).not.toBe(runtimeIdentity);
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({
      host: hostname(), pid: process.pid, name,
      process_started_at: ownerMatches ? runtimeIdentity : staleRuntimeIdentity,
    }));
    linkSync(join(scratch, 'owner'), lock);

    const child = spawn('git', ['hash-object', '--stdin'], { cwd: merger, detached: true });
    const exited = once(child, 'exit');
    try {
      const pid = child.pid!;
      const gitIdentity = currentStrictProcessStartIdentity(pid);
      expect(gitIdentity).toMatch(/^linux:[^:]+:[1-9]\d*$/);
      const staleGitIdentity = gitIdentity!.replace(/^linux:[^:]+:/, 'linux:stale-boot:');
      expect(staleGitIdentity).not.toBe(gitIdentity);
      writeFileSync(join(scratch, 'git-pid'), groupIdentity === 'legacy' ? String(pid) : JSON.stringify({
        pid,
        process_started_at: groupIdentity === 'matching' ? gitIdentity : staleGitIdentity,
      }));
      expect(() => process.kill(-pid, 0)).not.toThrow();
      expect(hasExited(pid)).toBe(false);

      recoverDrainReservation(dir, ref);

      expect(existsSync(lock)).toBe(retainsLock);
      expect(existsSync(scratch)).toBe(retainsLock);
      // Reclaiming a stale incarnation must not kill the unrelated live group.
      expect(() => process.kill(-pid, 0)).not.toThrow();
      expect(hasExited(pid)).toBe(false);
    } finally {
      if (!child.killed) child.kill('SIGKILL');
      await exited;
    }
  });

  it.runIf(process.platform === 'linux')('reclaims a zombie-only Git group but preserves a live one', async () => {
    const handle = await start();
    const merger = handle.getState().mergerWorktreePath;
    await drain(handle);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/' + config.leaderBranch;
    const name = 'omc-drain-ABC123';
    const scratch = join(dir, name);
    const lock = join(dir, 'index.lock');
    const owner = spawnSync('git', ['--version']).pid;
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: owner, name }));
    linkSync(join(scratch, 'owner'), lock);

    const child = spawn('git', ['hash-object', '--stdin'], { cwd: merger, detached: true });
    const exited = once(child, 'exit');
    try {
      const pid = child.pid!;
      writeFileSync(join(scratch, 'git-pid'), String(pid));
      recoverDrainReservation(dir, ref);
      expect(existsSync(lock)).toBe(true);

      // Keep the event loop synchronous until recovery so Node cannot reap Git yet.
      child.kill('SIGKILL');
      const deadline = Date.now() + 2000;
      while (!hasExited(pid) && Date.now() < deadline) spawnSync('sleep', ['0.01']);
      expect(hasExited(pid)).toBe(true);
      expect(() => process.kill(-pid, 0)).not.toThrow();
      recoverDrainReservation(dir, ref);
      expect(existsSync(lock)).toBe(false);
    } finally {
      if (!child.killed) child.kill('SIGKILL');
      await exited;
    }
  });

  it.skipIf(process.platform === 'win32')('retries a crashed drain only after its vetoed merge has exited', async () => {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const initial = await start();
    const merger = initial.getState().mergerWorktreePath;
    await drain(initial);
    const sha = await fixture.commitFile(worker.name, 'pending.txt', 'pending work\n');
    const hook = installGitHook('pre-merge-commit', [
      'echo "$PPID" > "$0.pid"',
      'i=0; while [ ! -f "$0.release" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
      'exit 1',
    ].join('\n'));
    const program = `
      import { startMergeOrchestrator } from ${JSON.stringify(new URL('../merge-orchestrator.ts', import.meta.url).href)};
      const handle = await startMergeOrchestrator(${JSON.stringify(config)});
      await handle.registerWorker(${JSON.stringify(worker.name)}, ${JSON.stringify(base)});
      await handle.drainAndStop();
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    try {
      await vi.waitFor(() => expect(existsSync(hook + '.pid')).toBe(true), { timeout: 8000 });
      const pid = Number(readFileSync(hook + '.pid', 'utf8'));
      expect(readFileSync(join(merger, 'pending.txt'), 'utf8').trim()).toBe('pending work');
      child.kill('SIGKILL');
      await exited;
      git(config.repoRoot, 'config', '--unset-all', 'core.hooksPath');
      const busy = await start();
      await busy.registerWorker(worker.name, base);
      expect(await drain(busy)).toEqual({ unmerged: [{ workerName: worker.name, reason: 'git-error' }] });
      expect(ancestryStatus(sha)).toBe(1);

      writeFileSync(hook + '.release', '');
      await vi.waitFor(() => expect(hasExited(pid)).toBe(true), { timeout: 3000 });
      expect(ancestryStatus(sha)).toBe(1);
      const retry = await start();
      expect(git(merger, 'ls-files', '--', 'pending.txt')).toBe('pending.txt');
      await retry.registerWorker(worker.name, base);
      expect(existsSync(join(git(merger, 'rev-parse', '--absolute-git-dir'), 'index.lock'))).toBe(false);
      expect(await drain(retry)).toEqual({ unmerged: [] });
      expect(ancestryStatus(sha)).toBe(0);
      expect(git(merger, 'diff', '--cached', '--name-only', 'HEAD')).toBe('');
    } finally {
      writeFileSync(hook + '.release', '');
      if (!child.killed) child.kill('SIGKILL');
      await exited;
    }
  });
});

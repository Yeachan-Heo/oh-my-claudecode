import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

describe('auto-merge post-merge hooks', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, events, commit, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it('runs post-merge once after ref-only publication of an unchecked-out leader', async () => {
    const { repoRoot } = config;
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const hook = installGitHook('post-merge', 'pwd >> "$0.calls"');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(hook + '.calls', 'utf8')).toBe(handle.getState().mergerWorktreePath + '\n');
  });

  it('runs ref-only post-merge hooks against the merged tree', async () => {
    const { repoRoot } = config;
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'README.md', 'new worker\n');
    const hook = installGitHook('post-merge', 'pwd > "$0.cwd"; cat README.md > "$0.seen"');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(hook + '.seen', 'utf8')).toBe('new worker\n');
    expect(readFileSync(hook + '.cwd', 'utf8').trim()).toBe(handle.getState().mergerWorktreePath);
  });

  it('suppresses a post-merge hook added by the candidate under a versioned hooksPath', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    commit(repoRoot, 'counter.txt', '0\n');
    git(repoRoot, 'config', 'core.hooksPath', '.githooks');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    mkdirSync(join(worker.worktreePath, '.githooks'), { recursive: true });
    writeFileSync(join(worker.worktreePath, '.githooks', 'post-merge'), [
      '#!/bin/sh',
      'n=$(cat counter.txt)',
      'echo $((n + 1)) > counter.txt',
      'git add counter.txt',
      'git commit -m "post-merge bump"',
      '',
    ].join('\n'), { mode: 0o755 });
    git(worker.worktreePath, 'add', '.githooks/post-merge');
    git(worker.worktreePath, 'commit', '-m', 'add versioned post-merge hook');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await handle.pollOnce();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:counter.txt`)).toBe('1');
  });

  it('runs a pre-merge validator added by the versioned candidate tree', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const hooksDir = join(repoRoot, '.githooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'post-merge'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    git(repoRoot, 'config', 'core.hooksPath', '.githooks');
    git(repoRoot, 'add', '.githooks/post-merge');
    git(repoRoot, 'commit', '-m', 'add versioned post-merge hook');

    const handle = await start();
    await handle.registerWorker(worker.name);
    mkdirSync(join(worker.worktreePath, '.githooks'), { recursive: true });
    writeFileSync(join(worker.worktreePath, '.githooks/pre-merge-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    git(worker.worktreePath, 'add', '.githooks/pre-merge-commit');
    git(worker.worktreePath, 'commit', '-m', 'add rejecting validator');
    const sha = git(worker.worktreePath, 'rev-parse', 'HEAD');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('drops a missing pre-merge validator removed by the versioned candidate tree', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const hooksDir = join(repoRoot, '.githooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'post-merge'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(hooksDir, 'pre-merge-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    git(repoRoot, 'config', 'core.hooksPath', '.githooks');
    git(repoRoot, 'add', '.githooks/post-merge', '.githooks/pre-merge-commit');
    git(repoRoot, 'commit', '-m', 'add versioned hooks');
    const hooksBase = git(repoRoot, 'rev-parse', 'HEAD');

    git(worker.worktreePath, 'reset', '--hard', hooksBase);
    git(worker.worktreePath, 'rm', '.githooks/pre-merge-commit');
    git(worker.worktreePath, 'commit', '-m', 'remove validator');
    const sha = git(worker.worktreePath, 'rev-parse', 'HEAD');

    const handle = await start();
    await handle.registerWorker(worker.name, hooksBase);
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(existsSync(join(repoRoot, '.githooks/pre-merge-commit'))).toBe(false);
  });

  it('refuses the merge when the candidate hook path lookup fails', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    installGitHook('post-merge', 'exit 0');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(repoRoot, '..', 'shim-bin');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      `real_git=${JSON.stringify(realGit)}`,
      'if [ "$1" = "rev-parse" ]; then',
      '  for arg in "$@"; do',
      '    if [ "$arg" = "hooks/pre-merge-commit" ]; then',
      '      echo "simulated git rev-parse failure" >&2',
      '      exit 1',
      '    fi',
      '  done',
      'fi',
      'exec "$real_git" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('PATH', `${shimDir}:${process.env.PATH ?? ''}`);
    vi.stubEnv('GIT_EXEC_PATH', shimDir);

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('publishes a ref-only post-merge hook commit to the leader branch', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, 'counter.txt', '0\n');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    installGitHook('post-merge', [
      'echo 1 > counter.txt',
      'git add counter.txt',
      'git commit -m "hook counter"',
    ].join('\n'));

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:counter.txt`)).toBe('1');
    expect(git(repoRoot, 'log', '-1', '--format=%s', `refs/heads/${leaderBranch}`)).toBe('hook counter');
  });

  it('revalidates a ref-only post-merge hook amend before publishing it', async () => {
    const { repoRoot, leaderBranch } = config;
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    installGitHook('post-merge', 'git commit --amend -m "amended follow-up"');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'log', '-1', '--format=%s', `refs/heads/${leaderBranch}`)).toBe('amended follow-up');
  });

  it('rejects a ref-only post-merge reset that drops leader history', async () => {
    const { repoRoot, leaderBranch } = config;
    const base = commit(repoRoot, 'leader.txt', 'leader');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    installGitHook('post-merge', `git reset --hard ${sha}`);

    await handle.pollOnce();
    expect(spawnSync('git', ['merge-base', '--is-ancestor', base, `refs/heads/${leaderBranch}`], { cwd: repoRoot }).status).toBe(0);
    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(events()).toContainEqual(expect.objectContaining({ type: 'hook_commit_rejected' }));
  });

  it.skipIf(process.platform === 'win32').each(['--is-ancestor', 'HEAD^{commit}'])(
    'keeps a ref-only post-merge hook commit when git fails once to read %s',
    async (failing) => {
      const { repoRoot, leaderBranch } = config;
      git(repoRoot, 'checkout', '--detach');
      const handle = await start();
      await handle.registerWorker('worker-1');
      await fixture.commitFile('worker-1', 'result.txt', 'worker');
      const bin = join(repoRoot, '..', 'failing-git');
      const fault = join(bin, 'fault');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      mkdirSync(bin);
      writeFileSync(join(bin, 'git'), [
        '#!/bin/sh',
        `case "$*" in *'${failing}'*) if [ -f '${fault}' ]; then rm '${fault}'; echo 'fatal: read error' >&2; exit 128; fi;; esac`,
        `exec '${realGit}' "$@"`,
        '',
      ].join('\n'), { mode: 0o755 });
      installGitHook('post-merge', [
        'echo 1 > generated.txt',
        'git add generated.txt',
        'git commit -m "hook commit"',
        `[ -f "$0.failed" ] || { touch "$0.failed"; : > '${fault}'; }`,
      ].join('\n'));
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);

      for (let poll = 0; poll < 3; poll += 1) await handle.pollOnce();
      expect(existsSync(fault)).toBe(false);
      expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:generated.txt`)).toBe('1');
      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(events()).not.toContainEqual(expect.objectContaining({ type: 'hook_commit_rejected' }));
    },
  );

  it('retries a ref-only post-merge hook commit after a ref lock clears', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, 'counter.txt', '0\n');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    const hook = installGitHook('post-merge', [
      'echo call >> "$0.calls"',
      'echo 1 > counter.txt',
      'git add counter.txt',
      'git commit -m "hook counter"',
      'if [ ! -f "$0.locked" ]; then',
      '  touch "$0.locked"',
      `  : > "${lock}"`,
      'fi',
    ].join('\n'));

    await handle.pollOnce();
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:counter.txt`)).toBe('0');
    expect(readFileSync(hook + '.calls', 'utf8')).toBe('call\n');
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    rmSync(lock);
    await handle.pollOnce();
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:counter.txt`)).toBe('1');
    expect(readFileSync(hook + '.calls', 'utf8')).toBe('call\ncall\n');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('does not overwrite a leader that moves while a hook commit is being prepared', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, 'counter.txt', '0\n');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'result.txt', 'worker');
    installGitHook('post-merge', [
      'echo 1 > counter.txt',
      'git add counter.txt',
      'git commit -m "hook counter"',
      `base=$(git rev-parse refs/heads/${leaderBranch})`,
      'moved=$(git commit-tree "$base^{tree}" -p "$base" -m "leader moved on")',
      `git update-ref refs/heads/${leaderBranch} "$moved" "$base"`,
    ].join('\n'));

    await handle.pollOnce();
    expect(git(repoRoot, 'log', '-1', '--format=%s', `refs/heads/${leaderBranch}`)).toBe('leader moved on');
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'publication_blocked',
      reason: expect.stringContaining('Leader'),
    }));
  });

  it('reports a locked leader ref on ref-only publication without claiming the leader moved', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, 'counter.txt', '0\n');
    git(repoRoot, 'checkout', '--detach');
    const base = git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    writeFileSync(lock, '');

    await handle.pollOnce();
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'leader_blocked' }));
    rmSync(lock);
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('ignores operation markers in an unrelated checkout when the leader is in another worktree', async () => {
    const { repoRoot, leaderBranch } = config;
    git(repoRoot, 'checkout', '-qb', 'unrelated');
    const leaderWt = join(repoRoot, '..', 'leader-wt');
    git(repoRoot, 'worktree', 'add', '-q', '--force', leaderWt, leaderBranch);
    const gitDir = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    writeFileSync(join(gitDir, 'CHERRY_PICK_HEAD'), `${fixture.getBranchSha(leaderBranch)}\n`);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');

    await handle.pollOnce();
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'publication_blocked' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(leaderWt, 'result.txt'), 'utf8')).toBe('worker');
  });

  it('resumes fan-out after a post-merge hook starts a paused leader rebase', async () => {
    const { repoRoot, leaderBranch } = config;
    const [worker, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(worker.name);
    await handle.registerWorker(receiver.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    installGitHook('post-merge', [
      'base=$(git rev-parse HEAD)',
      'git checkout -q -b upstream "$base"',
      'echo upstream > conflict.txt',
      'git add conflict.txt',
      'git commit -q -m upstream',
      `git checkout -q ${leaderBranch}`,
      'echo leader > conflict.txt',
      'git add conflict.txt',
      'git commit -q -m leader',
      'git rebase upstream',
    ].join('\n'));

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'status', '--porcelain')).toMatch(/^(?:AA|UU) conflict\.txt$/m);
    writeFileSync(join(repoRoot, 'conflict.txt'), 'resolved\n');
    git(repoRoot, 'add', 'conflict.txt');
    execFileSync('git', ['rebase', '--continue'], {
      cwd: repoRoot, env: { ...process.env, GIT_EDITOR: 'true' }, stdio: 'pipe',
    });

    await handle.pollOnce();
    expect(ancestryStatus(sha, receiver.branch)).toBe(0);
  });

  it('fast-forwards a checked-out leader after a locked hook publication is retried', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, 'counter.txt', '0\n');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    installGitHook('post-merge', [
      'echo 1 > counter.txt',
      'git add counter.txt',
      'git commit -m "hook counter"',
      `: > "${lock}"`,
    ].join('\n'));

    await handle.pollOnce();
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:counter.txt`)).toBe('0');
    git(repoRoot, 'checkout', leaderBranch);
    expect(readFileSync(join(repoRoot, 'counter.txt'), 'utf8')).toBe('0\n');
    rmSync(lock);

    await handle.pollOnce();
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:counter.txt`)).toBe('1');
    expect(readFileSync(join(repoRoot, 'counter.txt'), 'utf8')).toBe('1\n');
    expect(git(repoRoot, 'status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('does not re-run a hook that fails on an unavailable git subcommand', async () => {
    const { repoRoot } = config;
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const hook = installGitHook('post-merge', [
      'echo call >> "$0.calls"',
      'git not-a-real-git-subcommand',
      'exit 1',
    ].join('\n'));

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(hook + '.calls', 'utf8').trim().split('\n')).toHaveLength(1);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs the resolved hook once when Git lacks the hook command', async () => {
    const { repoRoot } = config;
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const hook = installGitHook('post-merge', 'echo call >> "$0.calls"');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(repoRoot, '..', 'old-git-shim');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      `real_git=${JSON.stringify(realGit)}`,
      'for arg in "$@"; do',
      '  if [ "$arg" = "hook" ]; then',
      '    echo "git: \'hook\' is not a git command. See \'git --help\'." >&2',
      '    exit 1',
      '  fi',
      'done',
      'exec "$real_git" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('PATH', `${shimDir}:${process.env.PATH ?? ''}`);

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(hook + '.calls', 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('gives the legacy post-merge fallback the linked worktree hook environment', async () => {
    const { repoRoot } = config;
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const hook = installGitHook('post-merge', [
      '[ -n "$GIT_DIR" ] || exit 1',
      'printf "%s" "$GIT_DIR" > "$0.git_dir"',
      'git rev-parse --show-toplevel > "$0.toplevel"',
      'git rev-parse --absolute-git-dir > "$0.child_git_dir"',
    ].join('\n'));
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(repoRoot, '..', 'old-git-env-shim');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      `real_git=${JSON.stringify(realGit)}`,
      'for arg in "$@"; do',
      '  if [ "$arg" = "hook" ]; then',
      '    echo "git: \'hook\' is not a git command. See \'git --help\'." >&2',
      '    exit 1',
      '  fi',
      'done',
      'exec "$real_git" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('PATH', `${shimDir}:${process.env.PATH ?? ''}`);

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    const mergerPath = handle.getState().mergerWorktreePath;
    const worktreeGitDir = git(mergerPath, 'rev-parse', '--absolute-git-dir');
    expect(readFileSync(hook + '.git_dir', 'utf8')).toBe(worktreeGitDir);
    expect(readFileSync(hook + '.child_git_dir', 'utf8').trim()).toBe(worktreeGitDir);
    expect(readFileSync(hook + '.toplevel', 'utf8').trim()).toBe(mergerPath);
  });

  it.each([
    ['a non-shell shebang', '#!/usr/bin/env node\nrequire("node:fs").appendFileSync(process.argv[1] + ".calls", "call\\n");\n'],
    ['no shebang', 'echo call >> "$0.calls"\n'],
  ])('runs the Windows legacy post-merge fallback for a hook with %s in a path with a space', async (_label, content) => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      const { repoRoot } = config;
      git(repoRoot, 'checkout', '--detach');
      const hooks = join(repoRoot, '..', 'hook dir with space');
      mkdirSync(hooks);
      const hook = join(hooks, 'post-merge');
      writeFileSync(hook, content, { mode: 0o755 });
      git(repoRoot, 'config', 'core.hooksPath', hooks);
      const handle = await start();
      await handle.registerWorker('worker-1');
      const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
      const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
      const shimDir = join(repoRoot, '..', 'old-git-win-shim');
      mkdirSync(shimDir);
      writeFileSync(join(shimDir, 'git'), [
        '#!/bin/sh',
        `real_git=${JSON.stringify(realGit)}`,
        'for arg in "$@"; do',
        '  if [ "$arg" = "hook" ]; then',
        '    echo "git: \'hook\' is not a git command. See \'git --help\'." >&2',
        '    exit 1',
        '  fi',
        'done',
        'exec "$real_git" "$@"',
        '',
      ].join('\n'), { mode: 0o755 });
      vi.stubEnv('PATH', `${shimDir}:${process.env.PATH ?? ''}`);
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

      await handle.pollOnce();
      expect(ancestryStatus(sha)).toBe(0);
      expect(readFileSync(hook + '.calls', 'utf8')).toBe('call\n');
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    }
  });

  it('updates a leader checkout created by the ref-only post-merge hook', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, 'counter.txt', '0\n');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const leaderWt = join(repoRoot, '..', 'hook-created-leader');
    const hook = installGitHook('post-merge', [
      'echo call >> "$0.calls"',
      'echo 1 > counter.txt',
      'git add counter.txt',
      'git commit -m "hook counter"',
      `git worktree add -q "${leaderWt}" ${leaderBranch}`,
    ].join('\n'));

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(leaderWt, 'show', 'HEAD:counter.txt')).toBe('1');
    expect(git(leaderWt, 'show', ':counter.txt')).toBe('1');
    expect(readFileSync(join(leaderWt, 'counter.txt'), 'utf8')).toBe('1\n');
    expect(git(leaderWt, 'status', '--porcelain')).toBe('');
    expect(readFileSync(hook + '.calls', 'utf8')).toBe('call\n');
  });

  it.each([false, true])('resumes ref-only pending fan-out after a failed leader checkout lookup (restart: %s)', async restart => {
    const { repoRoot, leaderBranch } = config;
    const [worker, receiver] = fixture.workers;
    git(repoRoot, 'checkout', '--detach');
    config.instanceId = 'same-team';
    config.serviceGeneration = 1;
    config.serviceAttemptId = 'launch';
    let handle = await start();
    await handle.registerWorker(worker.name);
    await handle.registerWorker(receiver.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    const leaderWt1 = join(repoRoot, '..', 'pending-wt1');
    const leaderWt2 = join(repoRoot, '..', 'pending-wt2');
    const once = join(repoRoot, 'fixture-hooks', 'pending-once');
    const hook = installGitHook('reference-transaction', [
      '[ "$1" = committed ] || exit 0',
      'while read old new ref; do',
      `  [ "$ref" = "refs/heads/${leaderBranch}" ] || continue`,
      `  [ -f "${once}" ] && exit 0`,
      `  touch "${once}"`,
      `  git worktree add -q --force "${leaderWt1}" "${leaderBranch}" || exit 0`,
      `  git worktree add -q --force "${leaderWt2}" "${leaderBranch}" || exit 0`,
      'done',
    ].join('\n'));

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(existsSync(leaderWt1)).toBe(true);
    expect(existsSync(leaderWt2)).toBe(true);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'publication_blocked', worker: worker.name }));
    const saved = JSON.parse(readFileSync(join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'auto-merge-state.json'), 'utf8'));
    expect(saved.pendingFanOut.workers[worker.name].checkoutRequired).toBe(false);
    rmSync(hook);
    git(repoRoot, 'worktree', 'remove', '--force', leaderWt1);
    git(repoRoot, 'worktree', 'remove', '--force', leaderWt2);
    expect(git(repoRoot, 'branch', '--show-current')).toBe('');

    if (restart) {
      await drain(handle);
      config.serviceGeneration = 2;
      config.serviceAttemptId = 'recovery';
      handle = await start();
      await handle.registerWorker(receiver.name);
      await handle.registerWorker(worker.name);
    }
    const next = await fixture.commitFile(worker.name, 'next.txt', 'next');
    await handle.pollOnce();
    expect(ancestryStatus(sha, receiver.branch)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'rebase_succeeded', worker: receiver.name }));
    expect(ancestryStatus(next)).toBe(0);
  });

  it('resumes ref-only pending fan-out after a publication completion failure across restart', async () => {
    const { repoRoot, leaderBranch } = config;
    const [worker, receiver] = fixture.workers;
    git(repoRoot, 'checkout', '--detach');
    config.instanceId = 'same-team';
    config.serviceGeneration = 1;
    config.serviceAttemptId = 'launch';
    let handle = await start();
    await handle.registerWorker(worker.name);
    await handle.registerWorker(receiver.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    const marker = join(repoRoot, '.git', 'published-once');
    installGitHook('reference-transaction', [
      '[ "$1" = committed ] || exit 0',
      'while read old new ref; do',
      `  [ "$ref" = "refs/heads/${leaderBranch}" ] && touch "${marker}"`,
      'done',
    ].join('\n'));
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(repoRoot, '..', 'rev-parse-shim');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      `real_git=${JSON.stringify(realGit)}`,
      `if [ -f "${marker}" ] && [ "$1" = rev-parse ] && [ "$2" = "refs/heads/${leaderBranch}" ]; then`,
      `  rm -f "${marker}"`,
      '  echo "simulated publication read failure" >&2',
      '  exit 1',
      'fi',
      'exec "$real_git" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    const originalPath = process.env.PATH;
    vi.stubEnv('PATH', `${shimDir}:${originalPath ?? ''}`);

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict', reason: expect.stringContaining('git_check_failed') }));
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha, receiver.branch)).toBe(1);
    vi.stubEnv('PATH', originalPath ?? '');

    await drain(handle);
    config.serviceGeneration = 2;
    config.serviceAttemptId = 'recovery';
    handle = await start();
    await handle.registerWorker(receiver.name);
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    expect(ancestryStatus(sha, receiver.branch)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'rebase_succeeded', worker: receiver.name }));
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded', worker: worker.name }));
  });

  it('blocks publication when a reference-transaction hook refuses the post-merge-created leader fast-forward', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const hooksDir = join(repoRoot, '.githooks');
    const leaderWt = join(repoRoot, '..', 'leader-refused');
    const refLog = join(repoRoot, '..', 'ref-transaction.log');
    const postLog = join(repoRoot, '..', 'post-merge.log');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'post-merge'), [
      '#!/bin/sh',
      `echo call >> "${postLog}"`,
      `git worktree add -q "${leaderWt}" ${leaderBranch}`,
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'add', '.githooks');
    const base = commit(repoRoot, 'leader.txt', 'leader\n');
    git(repoRoot, 'config', 'core.hooksPath', '.githooks');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.githooks', 'reference-transaction'), [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'while read old new ref; do',
      `  if [ "$ref" = "refs/heads/${leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      `    echo "refused $ref" >> "${refLog}"`,
      '    echo "leader ref validation refused the update" >&2',
      '    exit 1',
      '  fi',
      'done',
      '',
    ].join('\n'), { mode: 0o755 });
    git(worker.worktreePath, 'add', '.githooks/reference-transaction');
    git(worker.worktreePath, 'commit', '-m', 'add rejecting reference hook');
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(1);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`)).toBe(base);
    expect(git(leaderWt, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(leaderWt, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${sha}^{tree}`));
    expect(readFileSync(join(leaderWt, 'result.txt'), 'utf8')).toBe('worker');
    expect(existsSync(join(leaderWt, '.githooks', 'reference-transaction'))).toBe(true);
    expect(readFileSync(join(leaderWt, 'leader.txt'), 'utf8')).toBe('leader\n');
    expect(readFileSync(postLog, 'utf8')).toBe('call\n');
    expect(readFileSync(refLog, 'utf8')).toBe(`refused refs/heads/${leaderBranch}\n`);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'leader_blocked' }));
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('runs reference validation and still runs post-merge once on the post-merge-created leader fast-forward', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const hooksDir = join(repoRoot, '.githooks');
    const leaderWt = join(repoRoot, '..', 'leader-accepted');
    const refLog = join(repoRoot, '..', 'ref-transaction-accepted.log');
    const postLog = join(repoRoot, '..', 'post-merge-accepted.log');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'reference-transaction'), [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'while read old new ref; do',
      `  if [ "$ref" = "refs/heads/${leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      `    echo "$old $new $ref" >> "${refLog}"`,
      '  fi',
      'done',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(hooksDir, 'post-merge'), [
      '#!/bin/sh',
      `echo call >> "${postLog}"`,
      `git worktree add -q "${leaderWt}" ${leaderBranch}`,
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'add', '.githooks');
    const base = commit(repoRoot, 'leader.txt', 'leader\n');
    git(repoRoot, 'config', 'core.hooksPath', '.githooks');
    git(worker.worktreePath, 'reset', '--hard', base);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();
    const newTip = git(repoRoot, 'rev-parse', `refs/heads/${leaderBranch}`);
    expect(ancestryStatus(sha)).toBe(0);
    expect(newTip).not.toBe(base);
    expect(git(leaderWt, 'rev-parse', 'HEAD')).toBe(newTip);
    expect(readFileSync(join(leaderWt, 'result.txt'), 'utf8')).toBe('worker');
    expect(git(leaderWt, 'status', '--porcelain')).toBe('');
    expect(readFileSync(postLog, 'utf8')).toBe('call\n');
    expect(readFileSync(refLog, 'utf8')).toBe(`${base} ${newTip} refs/heads/${leaderBranch}\n`);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('publishes an amended hook merge after a lock clears and the leader gains a checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    commit(repoRoot, 'counter.txt', '0\n');
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const lock = join(repoRoot, '.git', 'refs', 'heads', `${leaderBranch}.lock`);
    installGitHook('post-merge', [
      'echo 1 > counter.txt',
      'git add counter.txt',
      'git commit --amend --no-edit',
      'if [ ! -f "$0.locked" ]; then',
      '  touch "$0.locked"',
      `  : > "${lock}"`,
      'fi',
    ].join('\n'));

    await handle.pollOnce();
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:counter.txt`)).toBe('0');
    rmSync(lock);
    git(repoRoot, 'checkout', leaderBranch);

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:counter.txt`)).toBe('1');
    expect(git(repoRoot, 'show', ':counter.txt')).toBe('1');
    expect(readFileSync(join(repoRoot, 'counter.txt'), 'utf8')).toBe('1\n');
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });
});

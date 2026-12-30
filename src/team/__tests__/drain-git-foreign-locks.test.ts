import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { createDrainGit, DrainTimeout } from '../drain-git.js';
import { gitLocksLooseRefFirst, installDrainHooks } from '../drain-hook-proxy.js';

const gitVersion = spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout;

describe('Team drain foreign loose ref locks', () => {
  const { setup, cleanup, git, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  it.skipIf(process.platform !== 'linux')('keeps a foreign loose tag lock when a drain times out deleting the tag', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'foreign-tag-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    git(repoRoot, 'tag', 'packed-tag', 'HEAD');
    git(repoRoot, 'pack-refs', '--all');
    git(repoRoot, 'tag', 'loose-tag', 'HEAD');
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const sha = await fixture.commitFile('worker-1', 'foreign.txt', 'foreign\n');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const foreignHooks = join(repoRoot, 'foreign-hooks');
    const ready = join(repoRoot, 'foreign.ready');
    const lock = join(common, 'refs/tags/loose-tag.lock');
    mkdirSync(foreignHooks, { recursive: true });
    writeFileSync(join(foreignHooks, 'reference-transaction'), [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'cat >/dev/null',
      'touch "$FOREIGN_READY"',
      'sleep 60',
    ].join('\n') + '\n', { mode: 0o755 });
    const foreign = spawn(realGit, ['update-ref', 'refs/tags/loose-tag', sha], {
      cwd: repoRoot,
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        FOREIGN_READY: ready,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: foreignHooks,
      },
    });
    const closed = new Promise<void>(resolve => foreign.once('close', () => resolve()));
    const killForeign = () => {
      if (!foreign.pid) return;
      try { process.kill(-foreign.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    try {
      await vi.waitFor(() => {
        expect(existsSync(ready)).toBe(true);
        expect(existsSync(lock)).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const inode = statSync(lock, { bigint: true }).ino;
      installGitHook('post-index-change', [
        'git tag -d loose-tag || :',
        // Git >= 2.44 fails before prepared when the foreign lock exists.
        'sleep 60',
      ].join('\n'));
      installGitHook('reference-transaction', [
        '[ "$1" = prepared ] && grep -q " refs/tags/loose-tag$" || exit 0',
        'touch "$0.ready"',
        'kill -STOP "$PPID"',
        'sleep 60',
      ].join('\n'));
      const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
      try {
        await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      } finally {
        await runner.dispose();
      }
      expect(existsSync(lock)).toBe(true);
      expect(statSync(lock, { bigint: true }).ino).toBe(inode);
      expect(foreign.exitCode).toBeNull();
    } finally {
      killForeign();
      await closed;
    }
  }, 20000);

  it.skipIf(process.platform !== 'linux' || !gitLocksLooseRefFirst(gitVersion))('removes its own loose tag lock when a drain times out deleting a packed tag', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'packed-tag-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    git(repoRoot, 'tag', 'packed-tag', 'HEAD');
    git(repoRoot, 'pack-refs', '--all');
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const lock = join(common, 'refs/tags/packed-tag.lock');
    const packedLock = join(common, 'packed-refs.lock');
    const ready = join(repoRoot, 'packed-tag.ready');
    // The deletion runs nested in a drain-owned index update, as in the test above.
    installGitHook('post-index-change', ['git tag -d packed-tag || :', 'sleep 60'].join('\n'));
    // Hang only the first deletion: the later force update must not block here.
    installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'grep -q " refs/tags/packed-tag$" || exit 0',
      `[ -e '${ready}' ] && exit 0`,
      `touch '${ready}'`,
      'kill -STOP "$PPID"',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, `refs/heads/${leaderBranch}`);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(ready)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(packedLock)).toBe(false);
    git(repoRoot, 'tag', '-f', 'packed-tag', 'HEAD');
  }, 20000);

  it.skipIf(process.platform === 'win32').each([
    { writer: 'tag', ref: 'refs/tags/loose-tag' },
    { writer: 'branch', ref: 'refs/heads/loose-branch' },
    { writer: 'branch', ref: 'leader' },
    // Git 2.43 fetch --prune and remote prune prepare packed refs before loose locks.
    { writer: 'fetch', ref: 'refs/remotes/origin/loose-branch' },
    { writer: 'remote', ref: 'refs/remotes/origin/loose-branch' },
  ])('does not pin an existing loose or pseudo lock from a packed-only deletion callback ($writer $ref)', ({ writer, ref: scenario }) => {
    const { repoRoot, leaderBranch } = config;
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const scratch = join(common, 'scratch');
    mkdirSync(scratch);
    const leader = `refs/heads/${leaderBranch}`;
    const ref = scenario === 'leader' ? leader : scenario;
    git(repoRoot, 'pack-refs', '--all');
    if (ref.startsWith('refs/tags/')) git(repoRoot, 'tag', ref.slice('refs/tags/'.length));
    else if (ref.startsWith('refs/remotes/')) git(repoRoot, 'update-ref', ref, 'HEAD');
    else if (ref !== leader) git(repoRoot, 'branch', ref.slice('refs/heads/'.length));
    const packed = join(common, 'packed-refs');
    const foreign = join(common, ref + '.lock');
    writeFileSync(foreign, 'foreign\n', { flag: 'wx' });
    const headLock = join(common, 'HEAD.lock');
    if (ref === leader) writeFileSync(headLock, 'foreign\n', { flag: 'wx' });
    writeFileSync(packed + '.lock', '');
    writeFileSync(packed + '.new', readFileSync(packed));
    // Replay Git 2.43's packed-only prepared callback before loose locks exist.
    installDrainHooks(common, join(common, 'hooks'), scratch, leader, join(common, leader + '.lock'), undefined, 'git version 2.43.0');
    const proxy = readdirSync(scratch).find(name => name.startsWith('hooks-'))!;
    const zero = '0'.repeat(40);
    execFileSync(join(scratch, proxy, 'reference-transaction'), ['prepared'], {
      cwd: repoRoot,
      input: `${zero} ${zero} ${ref}\n`,
      env: { ...process.env, GIT_DIR: common, GIT_TRACE2_PARENT_NAME: writer, OMC_DRAIN_WRITER: writer },
    });
    expect(existsSync(join(scratch, ref + '.lock'))).toBe(false);
    expect(existsSync(join(scratch, 'leader-pin'))).toBe(false);
    expect(existsSync(join(scratch, 'common-HEAD-pin'))).toBe(false);
    expect(statSync(join(scratch, 'packed-refs.lock')).ino).toBe(statSync(packed + '.lock').ino);
    expect(statSync(join(scratch, 'packed-refs.new')).ino).toBe(statSync(packed + '.new').ino);
    expect(readFileSync(foreign, 'utf8')).toBe('foreign\n');
  });
});

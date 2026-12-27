import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';

describe('Team drain Git outcomes', () => {
  const { setup, cleanup, start, drain, ancestryStatus, events, git, commit, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
    if (process.platform === 'win32') config.drainTimeoutMs = 30_000;
  });
  afterEach(cleanup);

  it.each(['unpublished', 'offline'])('merges local work when the leader is %s on origin', async (state) => {
    const origin = join(config.repoRoot, '..', 'origin');
    if (state === 'unpublished') git(config.repoRoot, 'init', '--bare', origin);
    git(config.repoRoot, 'remote', 'add', 'origin', origin);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'pending.txt', 'pending work\n');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('reports a rejected merge separately from conflicts and timeouts', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'pending.txt', 'pending work\n');
    const merger = handle.getState().mergerWorktreePath;
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    git(merger, 'config', 'extensions.worktreeConfig', 'true');
    git(merger, 'config', '--worktree', 'include.path', 'policy.conf');
    git(merger, 'config', '--file', join(dir, 'policy.conf'), 'team.mergePolicy', 'veto');
    git(merger, 'config', '--worktree', `includeIf.gitdir:${dir}.path`, 'hooks.conf');
    installGitHook('pre-merge-commit', 'git config team.mergePolicy > merge-policy; exit 2', join(dir, 'hooks.conf'));
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'git-error' }],
    });
    expect(readFileSync(join(merger, 'merge-policy'), 'utf8').trim()).toBe('veto');
    expect(ancestryStatus(sha)).toBe(1);
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'git_error', reason: expect.stringContaining('git merge exited'),
    }));
    expect(events().some(event => event.type === 'merge_conflict')).toBe(false);
  });

  it('aborts a real index conflict introduced after a clean preview', async () => {
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'AGENTS.md', 'worker version\n');
    commit(config.repoRoot, 'AGENTS.md', 'leader version\n');
    // The preview uses the harness merge driver. Make it fail only at the actual merge.
    installGitHook('post-checkout', 'git config merge.ours.driver false');
    expect(await drain(handle)).toEqual({
      unmerged: [{ workerName: 'worker-1', reason: 'merge-conflict' }],
    });
    const merger = handle.getState().mergerWorktreePath;
    expect(git(merger, 'config', 'merge.ours.driver')).toBe('false');
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'merge_conflict', data: expect.objectContaining({ conflictingFiles: ['AGENTS.md'] }),
    }));
    expect(git(merger, 'ls-files', '--unmerged')).toBe('');
    expect(existsSync(join(git(merger, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'))).toBe(false);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it('preserves a user-provided GIT_TRACE2 target', async () => {
    const traceTarget = join(config.repoRoot, 'user-trace2.log');
    vi.stubEnv('GIT_TRACE2', traceTarget);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    const hook = installGitHook('post-merge', 'printf "%s" "${GIT_TRACE2:-}" > "$0.trace"');
    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(readFileSync(hook + '.trace', 'utf8')).toBe(traceTarget);
    expect(existsSync(traceTarget)).toBe(true);
    expect(ancestryStatus(sha)).toBe(0);
  });

  it.each([false, true])('drains a new commit on a registered worker without waiting for a poll (nested pin prefix: %s)', async (pinPrefix) => {
    if (process.platform !== 'win32') git(config.repoRoot, 'config', 'core.preferSymlinkRefs', 'true');
    const handle = await start();
    if (process.platform !== 'win32') {
      const dir = git(handle.getState().mergerWorktreePath, 'rev-parse', '--absolute-git-dir');
      // The merger is detached: symlink refs must never attach it to the leader branch.
      expect(readFileSync(join(dir, 'HEAD'), 'utf8').trim()).toBe(fixture.getBranchSha(config.leaderBranch));
    }
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    if (pinPrefix) {
      installGitHook('reference-transaction', 'cat >/dev/null');
      installGitHook('pre-merge-commit', [
        `git update-ref refs/heads/x ${sha} || exit 1`,
        `git update-ref refs/heads/x-pin/y ${sha}`,
      ].join('\n'));
    }
    const hook = installGitHook('post-merge', [
      'git rev-parse HEAD > "$0.output" 2>&1',
      'printf "%s\\n%s\\n" "${GIT_TRACE2:-}" "${GIT_TRACE2_PARENT_NAME:-}" > "$0.trace"',
    ].join('\n'));

    expect(await drain(handle)).toEqual({ unmerged: [] });
    expect(readFileSync(hook + '.output', 'utf8').trim()).toBe(fixture.getBranchSha(config.leaderBranch));
    const [traceTarget, parentName] = readFileSync(hook + '.trace', 'utf8').trimEnd().split(/\r?\n/);
    expect(traceTarget).not.toBe('');
    expect(traceTarget.toLowerCase()).not.toBe('nul');
    expect(parentName).toContain('merge');
    expect(existsSync(traceTarget)).toBe(false);
    expect(ancestryStatus(sha)).toBe(0);
    if (pinPrefix) {
      expect(fixture.getBranchSha('x')).toBe(sha);
      expect(fixture.getBranchSha('x-pin/y')).toBe(sha);
      for (const ref of ['refs/heads/x', 'refs/heads/x-pin/y']) {
        expect(existsSync(git(config.repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', ref + '.lock'))).toBe(false);
      }
    }
  });
});

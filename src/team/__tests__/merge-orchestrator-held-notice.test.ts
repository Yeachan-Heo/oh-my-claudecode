// The leader is told once about a worker that is held because no reflog shows what it took.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { leaderInboxPath } from '../leader-inbox.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('notice about a held worker without reflogs', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture?.cleanup();
    }
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function leaderSha(repoRoot: string, branch: string): string {
    return git(repoRoot, 'rev-parse', `refs/heads/${branch}`);
  }

  function isAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
        cwd: repoRoot, stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }

  function disableHeadReflogs(repoRoot: string): void {
    git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    git(repoRoot, 'reflog', 'expire', '--expire=now', '--all');
    for (const cwd of [repoRoot, ...fixture.workers.map((worker) => worker.worktreePath)]) {
      const reported = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
      rmSync(isAbsolute(reported) ? reported : join(cwd, reported), { force: true });
    }
  }

  function leaderInbox(repoRoot: string, teamName: string): string {
    const path = leaderInboxPath(teamName, repoRoot);
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path, 'utf-8') : '';
  }

  function heldNoticeCount(inbox: string): number {
    return inbox.split('## Auto-merge held:').length - 1;
  }

  function commitWithFile(
    repoRoot: string,
    treeOf: string,
    parents: string[],
    file: { path: string; content: string },
    message: string,
  ): string {
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: repoRoot, encoding: 'utf-8', input: file.content,
    }).trim();
    const tree = execFileSync('git', ['mktree'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      input: `${git(repoRoot, 'ls-tree', treeOf)}\n100644 blob ${blob}\t${file.path}\n`,
    }).trim();
    return git(repoRoot, 'commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', message);
  }

  it('retries the held notice after a failed inbox write and sends it only once', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-notice-retry-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const leaderLog = git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`);
    rmSync(isAbsolute(leaderLog) ? leaderLog : join(repoRoot, leaderLog), { force: true });
    const leaderRef = `refs/heads/${fixture.leaderBranch}`;
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const first = await startMergeOrchestrator(config);
    active = first;
    await first.registerWorker('worker-1', base);
    await fixture.commitFile('worker-1', 'integrated.txt', 'integrated\n');
    await first.pollOnce();
    await first.drainAndStop();
    active = undefined;
    const saved = leaderSha(repoRoot, fixture.leaderBranch);
    const parents = git(repoRoot, 'rev-list', '--parents', '-n', '1', saved).split(' ').slice(1);
    const dropped = commitWithFile(repoRoot, saved, parents, { path: 'removed.txt', content: 'removed\n' }, 'amended leader merge');
    git(repoRoot, 'update-ref', leaderRef, dropped);
    git(worker.worktreePath, 'rebase', '-q', dropped);
    git(repoRoot, 'update-ref', leaderRef, saved);
    await fixture.commitFile('worker-1', 'later.txt', 'later\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1', base);
    const inboxPath = leaderInboxPath(teamName, repoRoot);
    rmSync(inboxPath, { force: true });
    mkdirSync(inboxPath, { recursive: true });
    await successor.pollOnce();
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(0);

    rmSync(inboxPath, { recursive: true, force: true });
    await successor.pollOnce();
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);
    await successor.pollOnce();
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);
    const drained = await successor.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: 'worker-1', reason: 'worker-base-unknown' }]);
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);
  }, 30_000);

  it('does not repeat the held notice after a restart', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-notice-restart-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const leaderLog = git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`);
    rmSync(isAbsolute(leaderLog) ? leaderLog : join(repoRoot, leaderLog), { force: true });
    const leaderRef = `refs/heads/${fixture.leaderBranch}`;
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const first = await startMergeOrchestrator(config);
    active = first;
    await first.registerWorker('worker-1', base);
    await fixture.commitFile('worker-1', 'integrated.txt', 'integrated\n');
    await first.pollOnce();
    await first.drainAndStop();
    active = undefined;
    const saved = leaderSha(repoRoot, fixture.leaderBranch);
    const parents = git(repoRoot, 'rev-list', '--parents', '-n', '1', saved).split(' ').slice(1);
    const dropped = commitWithFile(repoRoot, saved, parents, { path: 'removed.txt', content: 'removed\n' }, 'amended leader merge');
    git(repoRoot, 'update-ref', leaderRef, dropped);
    git(worker.worktreePath, 'rebase', '-q', dropped);
    git(repoRoot, 'update-ref', leaderRef, saved);
    await fixture.commitFile('worker-1', 'later.txt', 'later\n');

    const owner = await startMergeOrchestrator(config);
    active = owner;
    await owner.registerWorker('worker-1', base);
    await owner.pollOnce();
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);
    await owner.drainAndStop();
    active = undefined;

    const restarted = await startMergeOrchestrator(config);
    active = restarted;
    await restarted.registerWorker('worker-1', base);
    await restarted.pollOnce();
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);
    const drained = await restarted.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: 'worker-1', reason: 'worker-base-unknown' }]);
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);
  }, 30_000);

  it('merges a worker that took nothing without a held notice', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-no-notice-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const leaderLog = git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`);
    rmSync(isAbsolute(leaderLog) ? leaderLog : join(repoRoot, leaderLog), { force: true });
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const first = await startMergeOrchestrator(config);
    active = first;
    await first.registerWorker('worker-1', base);
    await fixture.commitFile('worker-1', 'integrated.txt', 'integrated\n');
    await first.pollOnce();
    await first.drainAndStop();
    active = undefined;
    const later = await fixture.commitFile('worker-1', 'later.txt', 'later\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1', base);
    await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(drained.unmerged).toEqual([]);
    expect(isAncestor(repoRoot, later, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(0);
  }, 30_000);
});

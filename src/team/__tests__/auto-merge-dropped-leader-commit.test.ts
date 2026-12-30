// A worker that still contains a commit the leader dropped: its new work merges only if that brings nothing back.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('auto-merge of a worker that contains a dropped leader commit', () => {
  let fixture: GitFixture;
  let handle: OrchestratorHandle | undefined;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function commit(repoRoot: string, file: string, subject: string): void {
    writeFileSync(join(repoRoot, file), `${file}\n`);
    git(repoRoot, 'add', file);
    git(repoRoot, 'commit', '-qm', subject);
  }

  afterEach(async () => {
    await handle?.drainAndStop().catch(() => undefined);
    handle = undefined;
    vi.unstubAllEnvs();
    await fixture?.cleanup();
  });

  it.each([
    ['holds it when the leader reverted its copy of the commit', 'reverted', false],
    ['holds it when the dropped merge had a change of its own', 'merge', false],
    ['merges it when the leader has a copy of the commit', 'copied', true],
  ] as const)('%s', async (_name, kind, merges) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `dropped-${kind}-${randomUUID().slice(0, 8)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const start = fixture.getBranchSha(leaderBranch);
    if (kind === 'merge') {
      git(repoRoot, 'branch', 'side');
      commit(repoRoot, 'one.txt', 'leader side');
      git(repoRoot, 'checkout', '-q', 'side');
      commit(repoRoot, 'two.txt', 'other side');
      git(repoRoot, 'checkout', '-q', leaderBranch);
    }
    handle = await startMergeOrchestrator({
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    });
    await handle.registerWorker(worker.name, start);

    const kept = fixture.getBranchSha(leaderBranch);
    if (kind === 'merge') {
      git(repoRoot, 'merge', '-q', '--no-ff', '--no-commit', 'side');
      commit(repoRoot, 'dropped.txt', 'merge with a change of its own');
    } else {
      commit(repoRoot, 'dropped.txt', 'dropped');
    }
    const dropped = fixture.getBranchSha(leaderBranch);
    git(worker.worktreePath, 'reset', '-q', '--hard', dropped);
    git(repoRoot, 'reset', '-q', '--hard', kept);
    if (kind === 'merge') {
      git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'merge without it', 'side');
    } else {
      commit(repoRoot, 'other.txt', 'other');
      git(repoRoot, 'cherry-pick', dropped);
      if (kind === 'reverted') git(repoRoot, 'revert', '--no-edit', 'HEAD');
    }
    const work = await fixture.commitFile(worker.name, 'work.txt', 'work\n');
    await handle.pollOnce();
    await handle.pollOnce();

    const contained = git(repoRoot, 'branch', '--contains', work, '--format=%(refname:short)').split('\n').includes(leaderBranch);
    expect(contained).toBe(merges);
    expect(existsSync(join(repoRoot, 'dropped.txt'))).toBe(kind === 'copied');
  }, 30_000);
});

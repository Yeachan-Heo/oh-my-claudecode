// Regression: while no owner ran, a worker's saved work was merged into the leader and removed again, and the worker finished a
// rebase. The next owner took the rebase target as the base and published the removed work again.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';

type Rebase = 'onto the old base' | 'onto the leader' | 'onto a newer leader' | 'onto the leader with an edit' | 'onto the leader without the old work';
type Leader = 'removed the work, reflog expired' | 'removed the work' | 'never had the work';

describe('a rebase that a worker finished before the next owner registers it', () => {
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

  const git = (cwd: string, ...args: string[]): string => (
    execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' } }).trim()
  );

  async function handOver(rebase: Rebase, leaderDid: Leader) {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `finished-rebase-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const cwd = worker.worktreePath;
    const saved = await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    const leaderCommit = (file: string): void => {
      writeFileSync(join(repoRoot, file), `${file}\n`);
      git(repoRoot, 'add', file);
      git(repoRoot, 'commit', '-qm', file);
    };
    leaderCommit('leader.txt');
    const leader = fixture.getBranchSha(fixture.leaderBranch);
    const config: OrchestratorConfig = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const first = active = await startMergeOrchestrator({ ...config, drainTimeoutMs: 0 });
    await first.registerWorker(worker.name, base);
    await first.drainAndStop();
    active = undefined;

    if (leaderDid !== 'never had the work') {
      git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'publish worker', worker.branch);
      git(repoRoot, 'reset', '-q', '--hard', leader);
    }
    if (leaderDid === 'removed the work, reflog expired') {
      git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${fixture.leaderBranch}`);
    }
    if (rebase === 'onto a newer leader') leaderCommit('newer.txt');
    const options = {
      'onto the old base': ['--force-rebase', base],
      'onto the leader': [fixture.leaderBranch],
      'onto a newer leader': [fixture.leaderBranch],
      'onto the leader with an edit': ['--exec', 'echo edited >> worker.txt && git commit -qa --amend -m edited', fixture.leaderBranch],
      'onto the leader without the old work': ['--onto', fixture.leaderBranch, saved],
    }[rebase];
    // Another committer date, so the copy is another commit also within the same second.
    vi.stubEnv('GIT_COMMITTER_DATE', '2020-01-01T00:00:00Z');
    git(cwd, 'rebase', '-q', ...options);
    vi.stubEnv('GIT_COMMITTER_DATE', undefined);
    expect(fixture.getBranchSha(worker.branch)).not.toBe(saved);
    await fixture.commitFile(worker.name, 'later.txt', 'later\n');

    const next = active = await startMergeOrchestrator(config);
    await next.registerWorker(worker.name, base);
    for (let poll = 0; poll < 5; poll += 1) await next.pollOnce();
    const { unmerged } = await next.drainAndStop();
    active = undefined;
    return { held: unmerged.length, work: existsSync(join(repoRoot, 'worker.txt')), later: existsSync(join(repoRoot, 'later.txt')) };
  }

  it.each([
    ['onto the old base', 'removed the work, reflog expired'],
    ['onto the leader', 'removed the work, reflog expired'],
    ['onto a newer leader', 'removed the work, reflog expired'],
    ['onto the leader with an edit', 'removed the work, reflog expired'],
    ['onto the leader', 'removed the work'],
    ['onto the leader with an edit', 'removed the work'],
  ] as Array<[Rebase, Leader]>)('holds a worker rebased %s when the leader %s', async (rebase, leaderDid) => {
    expect(await handOver(rebase, leaderDid)).toEqual({ held: 1, work: false, later: false });
  }, 30_000);

  it.each([
    ['onto the old base', 'never had the work', true],
    ['onto the leader', 'never had the work', true],
    ['onto a newer leader', 'never had the work', true],
    ['onto the leader with an edit', 'never had the work', true],
    ['onto the leader without the old work', 'removed the work, reflog expired', false],
    ['onto the leader without the old work', 'removed the work', false],
  ] as Array<[Rebase, Leader, boolean]>)('merges a worker rebased %s when the leader %s', async (rebase, leaderDid, work) => {
    expect(await handOver(rebase, leaderDid)).toEqual({ held: 0, work, later: true });
  }, 30_000);
});

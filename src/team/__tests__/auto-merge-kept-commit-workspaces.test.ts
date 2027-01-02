import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cleanupTeamWorktrees } from '../git-worktree.js';
import { startMergeOrchestrator } from '../merge-orchestrator.js';
import { git, keptCommitRefsIn, useMergeFixture } from './helpers/merge-fixture.js';

describe('auto-merge kept-commit refs in linked worktrees', () => {
  const context = useMergeFixture();
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  async function prepareWorkspace(name: string) {
    const { repoRoot, teamName } = config;
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const root = join(repoRoot, '..', `ws-${name}`);
    const leaderBranch = `lead-${name}`;
    git(repoRoot, 'branch', leaderBranch, base);
    git(repoRoot, 'worktree', 'add', '-q', root, leaderBranch);
    const workerName = `worker-${name}`;
    const workerBranch = `omc-team/${teamName}/${workerName}`;
    const workerPath = join(root, '.omc', 'team', teamName, 'worktrees', workerName);
    mkdirSync(dirname(workerPath), { recursive: true });
    git(repoRoot, 'worktree', 'add', '-q', '-b', workerBranch, workerPath, leaderBranch);
    const sideSha = execFileSync('git', ['commit-tree', `${base}^{tree}`, '-p', base, '-m', `${name} side work`], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
    }).trim();
    const stateDir = join(root, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [workerName]: base },
      pendingFanOut: {
        instanceId: 'ws-test',
        leaderBranch,
        workers: {
          [`sender-${name}`]: {
            workerSha: sideSha,
            leaderSha: base,
            candidate: sideSha,
            checkoutRequired: false,
            receiverBases: { [workerName]: base },
          },
        },
      },
    }));
    return { root, leaderBranch, workerName, sideSha };
  }

  function startWorkspace(workspace: Awaited<ReturnType<typeof prepareWorkspace>>) {
    return startMergeOrchestrator({
      teamName: config.teamName,
      instanceId: 'ws-test',
      repoRoot: workspace.root,
      leaderBranch: workspace.leaderBranch,
      cwd: workspace.root,
      pollIntervalMs: 60_000,
    });
  }

  it('saving one workspace state keeps the other workspace retention ref', async () => {
    const { repoRoot } = config;
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const first = await prepareWorkspace('a');
    const second = await prepareWorkspace('b');
    const firstHandle = await startWorkspace(first);
    const secondHandle = await startWorkspace(second);
    try {
      await firstHandle.registerWorker(first.workerName, base);
      expect(keptCommitRefsIn(repoRoot).some((ref) => ref.endsWith(`/${first.sideSha}`))).toBe(true);

      await secondHandle.registerWorker(second.workerName, base);

      const refs = keptCommitRefsIn(repoRoot);
      expect(refs.some((ref) => ref.endsWith(`/${first.sideSha}`))).toBe(true);
      expect(refs.some((ref) => ref.endsWith(`/${second.sideSha}`))).toBe(true);
    } finally {
      await firstHandle.drainAndStop();
      await secondHandle.drainAndStop();
    }
  });

  it('cleaning one workspace keeps the other workspace retention refs', async () => {
    const { repoRoot } = config;
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const first = await prepareWorkspace('a');
    const second = await prepareWorkspace('b');
    const firstHandle = await startWorkspace(first);
    const secondHandle = await startWorkspace(second);
    try {
      await firstHandle.registerWorker(first.workerName, base);
      await secondHandle.registerWorker(second.workerName, base);
      expect(keptCommitRefsIn(repoRoot).some((ref) => ref.endsWith(`/${first.sideSha}`))).toBe(true);
      expect(keptCommitRefsIn(repoRoot).some((ref) => ref.endsWith(`/${second.sideSha}`))).toBe(true);

      cleanupTeamWorktrees(config.teamName, first.root);

      const refs = keptCommitRefsIn(repoRoot);
      expect(refs.some((ref) => ref.endsWith(`/${first.sideSha}`))).toBe(false);
      expect(refs.some((ref) => ref.endsWith(`/${second.sideSha}`))).toBe(true);
    } finally {
      await firstHandle.drainAndStop();
      await secondHandle.drainAndStop();
    }
  });
});

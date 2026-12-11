// src/team/__tests__/auto-merge-restart.test.ts
//
// Integration tests for M6: restart recovery.
// Uses real git via git-fixture helper.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createGitFixture,
  orchestratorEventLogPath,
  readEventLog,
  type GitFixture,
} from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  recoverFromRestart,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';
import { atomicWriteJson } from '../fs-utils.js';
import { createWorkerWorktree, ensureWorkerWorktree, type WorktreeInfo } from '../git-worktree.js';
import { pauseHookViaSentinel } from '../worker-commit-cadence.js';

describe('M6: restart recovery', () => {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let persistedPath: string;
  let active: OrchestratorHandle | undefined;

  async function start(): Promise<OrchestratorHandle> {
    active = await startMergeOrchestrator(config);
    return active;
  }

  async function drain(handle: OrchestratorHandle) {
    const result = await handle.drainAndStop();
    active = undefined;
    return result;
  }

  function ancestryStatus(sha: string): number | null {
    return spawnSync('git', [
      'merge-base', '--is-ancestor', sha, `refs/heads/${fixture.leaderBranch}`,
    ], { cwd: fixture.repoRoot }).status;
  }

  function events() {
    return readEventLog(orchestratorEventLogPath(fixture.repoRoot, fixture.teamName));
  }

  async function createWorkerBeforeLeaderReset() {
    const { repoRoot, leaderBranch, teamName } = config;
    const resetSha = fixture.getBranchSha(leaderBranch);
    writeFileSync(join(repoRoot, 'leader-only.txt'), 'discarded leader change\n');
    execFileSync('git', ['add', '--', 'leader-only.txt'], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Discarded leader change'], {
      cwd: repoRoot, stdio: 'pipe',
    });
    const discardedSha = fixture.getBranchSha(leaderBranch);
    const worker = createWorkerWorktree(teamName, 'worker-reset', repoRoot, leaderBranch);
    expect(worker.baseCommit).toBe(discardedSha);

    const initial = await start();
    await initial.registerWorker('worker-1');
    await initial.registerWorker(worker.workerName);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    execFileSync('git', ['reset', '--hard', resetSha], { cwd: repoRoot, stdio: 'pipe' });
    expect(ancestryStatus(discardedSha)).toBe(1);
    return { worker, resetSha, discardedSha };
  }

  function reuseLegacyWorker(worker: WorktreeInfo) {
    const { repoRoot, leaderBranch, teamName } = config;
    const statePath = join(repoRoot, '.omc', 'state');
    const nativePath = join(statePath, 'team', teamName, 'worktrees.json');
    const entries = JSON.parse(readFileSync(nativePath, 'utf-8')) as WorktreeInfo[];
    atomicWriteJson(nativePath, entries.filter((entry) => entry.workerName !== worker.workerName));
    atomicWriteJson(join(statePath, 'team-bridge', teamName, 'worktrees.json'), [{ ...worker, baseCommit: undefined }]);

    const reused = ensureWorkerWorktree(teamName, worker.workerName, repoRoot, { mode: 'named', baseRef: leaderBranch });
    expect(reused).toMatchObject({ reused: true, path: worker.path });
    expect(reused?.baseCommit).toBeUndefined();
  }

  async function createLegacyWorkWithoutBaseline() {
    const { worker, discardedSha } = await createWorkerBeforeLeaderReset();
    reuseLegacyWorker(worker);
    writeFileSync(join(worker.path, 'legacy-work.txt'), 'legacy worker result\n');
    execFileSync('git', ['add', '--', 'legacy-work.txt'], { cwd: worker.path, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Legacy worker result'], { cwd: worker.path, stdio: 'pipe' });
    const workerSha = fixture.getBranchSha(worker.branch);
    const workerRef = `refs/heads/${worker.branch}`;
    execFileSync('git', ['reflog', 'delete', `${workerRef}@{1}`], { cwd: config.repoRoot, stdio: 'pipe' });
    expect(execFileSync('git', ['reflog', 'show', '--format=%H', workerRef], {
      cwd: config.repoRoot, encoding: 'utf-8',
    }).trim()).toBe(workerSha);
    return { worker, workerSha, discardedSha };
  }

  async function prepareInheritedWorker() {
    const { repoRoot, leaderBranch, teamName } = config;
    const worker = createWorkerWorktree(teamName, 'worker-inherited', repoRoot, leaderBranch);
    const initial = await start();
    await initial.registerWorker('worker-1');
    await initial.registerWorker(worker.workerName);

    writeFileSync(join(repoRoot, 'discarded.txt'), 'later discarded by the leader\n');
    execFileSync('git', ['add', '--', 'discarded.txt'], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Leader-only change'], { cwd: repoRoot, stdio: 'pipe' });
    const discardedSha = fixture.getBranchSha(leaderBranch);
    const resetSha = await fixture.commitFile('worker-1', 'worker.txt', 'first worker result\n');
    await initial.pollOnce();
    const inheritedSha = fixture.getBranchSha(leaderBranch);
    expect(inheritedSha).not.toBe(worker.baseCommit);
    expect(fixture.getBranchSha(worker.branch)).toBe(inheritedSha);
    expect(ancestryStatus(resetSha)).toBe(0);
    expect(ancestryStatus(discardedSha)).toBe(0);
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8'))).toMatchObject({
      inheritedShas: { [worker.workerName]: inheritedSha },
    });
    return { initial, worker, resetSha, inheritedSha, discardedSha };
  }

  async function prepareInheritedWorkerAfterLeaderReset() {
    const { initial, worker, resetSha, inheritedSha, discardedSha } = await prepareInheritedWorker();
    await initial.unregisterWorker('worker-1');
    expect(await drain(initial)).toEqual({ unmerged: [] });
    execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
    expect(ancestryStatus(discardedSha)).toBe(1);
    return { worker, resetSha, inheritedSha, discardedSha };
  }

  beforeEach(async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({
      workerCount: 2,
      teamName: `restart-${randomUUID()}`,
      keepLeaderBranchCheckedOut: true,
    });
    const { teamName, leaderBranch } = fixture;
    const repoRoot = realpathSync(fixture.repoRoot);
    config = { teamName, repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000 };
    persistedPath = join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json');
  });

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture.cleanup();
    }
  });

  it('recoverFromRestart delivers orphan-rebase mailbox to affected worker', async () => {
    // Simulate an orphaned rebase state for worker-1 using the real gitdir
    // path. In a real git worktree `.git` remains a file.
    const rebaseDir = fixture.createRebaseState('worker-1');
    expect(readFileSync(join(fixture.workers[0].worktreePath, '.git'), 'utf-8')).toMatch(/^gitdir:/);
    expect(existsSync(join(fixture.workers[0].worktreePath, '.git', 'rebase-merge'))).toBe(false);
    expect(existsSync(rebaseDir)).toBe(true);

    const result = await recoverFromRestart(config);

    // Should detect the orphaned rebase
    expect(result.orphanedRebases).toContain('worker-1');

    // Worker-1 should have received a recovery message
    const workerInboxPath = join(
      fixture.repoRoot,
      '.omc', 'state', 'team', fixture.teamName,
      'workers', 'worker-1', 'inbox.md',
    );
    expect(existsSync(workerInboxPath)).toBe(true);
    const inboxContent = readFileSync(workerInboxPath, 'utf-8');
    expect(inboxContent).toContain('Runtime restart recovery');
    expect(inboxContent).toContain('mid-rebase');
  });

  it('leaves a standalone git am conflict out of rebase recovery', async () => {
    const incoming = await fixture.commitFile('worker-1', 'README.md', '# incoming patch\n');
    const worker = fixture.workers[1];
    await fixture.commitFile(worker.name, 'README.md', '# competing worker edit\n');
    const patch = execFileSync('git', ['format-patch', '-1', '--stdout', incoming], {
      cwd: config.repoRoot,
    });
    const apply = spawnSync('git', ['am', '-3'], { cwd: worker.worktreePath, input: patch, stdio: 'pipe' });
    expect(apply.status).toBeGreaterThan(0);
    const applyingPath = execFileSync('git', ['rev-parse', '--git-path', 'rebase-apply/applying'], {
      cwd: worker.worktreePath, encoding: 'utf-8',
    }).trim();
    expect(existsSync(applyingPath)).toBe(true);
    expect(execFileSync('git', ['status', '--porcelain'], {
      cwd: worker.worktreePath, encoding: 'utf-8',
    })).toMatch(/^UU README\.md$/m);
    expect((await recoverFromRestart(config)).orphanedRebases).toEqual([]);
  });

  it('recoverFromRestart loads persisted SHA state and records recovery', async () => {
    const worker1Sha = fixture.getBranchSha(fixture.workers[0].branch);
    const worker2Sha = fixture.getBranchSha(fixture.workers[1].branch);

    atomicWriteJson(persistedPath, {
      lastShas: {
        'worker-1': worker1Sha,
        'worker-2': worker2Sha,
      },
    });

    const result = await recoverFromRestart(config);

    expect(result.persistedShasLoaded).toBe(2);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'restart_recovery' }));
  });

  it('falls back gracefully when persisted state file is absent', async () => {
    // No auto-merge-state.json exists — should not throw
    const result = await recoverFromRestart(config);
    expect(result.persistedShasLoaded).toBe(0);
    expect(result.orphanedRebases).toEqual([]);
  });

  it('reports the same conflicted worker commit before and after restarting', async () => {
    const initial = await start();
    await initial.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'README.md', '# worker edit\n');
    writeFileSync(join(fixture.repoRoot, 'README.md'), '# leader edit\n');
    execFileSync('git', ['commit', '-m', 'Leader edit', '--', 'README.md'], {
      cwd: fixture.repoRoot, stdio: 'pipe',
    });

    const unmerged = [{ workerName: 'worker-1', reason: 'merge-conflict' }];
    expect(await drain(initial)).toEqual({ unmerged });
    expect(ancestryStatus(sha)).toBe(1);
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8'))).toMatchObject({
      lastShas: { 'worker-1': sha },
    });

    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await restarted.pollOnce();
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
    const restartedDrain = await drain(restarted);
    expect(fixture.getBranchSha(fixture.workers[0].branch)).toBe(sha);
    expect(ancestryStatus(sha)).toBe(1);
    expect(restartedDrain).toEqual({ unmerged });
  });

  it.each(['current', 'stale'])('skips a repeated merge with a %s observation on disk', async (state) => {
    const initial = await start();
    await initial.registerWorker('worker-1');
    await initial.pollOnce();
    expect(events()).toEqual([]);
    const baseSha = fixture.getBranchSha(fixture.leaderBranch);

    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    await initial.registerWorker('worker-1');
    await initial.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    const mergedHead = fixture.getBranchSha(fixture.leaderBranch);
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);

    if (state === 'stale') {
      // Recreate the older disk view of a worker whose Git merge survived.
      atomicWriteJson(persistedPath, { lastShas: { 'worker-1': baseSha } });
    }
    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(mergedHead);
    expect(ancestryStatus(sha)).toBe(0);
    expect(events().filter((event) => event.type === 'merge_attempted')).toHaveLength(1);
  });

  it('drains unintegrated work already on a newly registered branch', async () => {
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    expect(ancestryStatus(sha)).toBe(1);

    const initial = await start();
    await initial.registerWorker('worker-1');
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(ancestryStatus(sha)).toBe(0);
  });

  it('picks up a worker commit made while stopped on the first poll after restart', async () => {
    const initial = await start();
    await initial.registerWorker('worker-1');
    await drain(initial);
    const sha = await fixture.commitFile('worker-1', 'worker.txt', 'worker result\n');
    expect(ancestryStatus(sha)).toBe(1);

    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await restarted.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
  });

  it.each(['current observation', 'stale observation', 'legacy metadata'])(
    'keeps the leader reset with a worker at its base and %s',
    async (state) => {
      const { worker, resetSha, discardedSha } = await createWorkerBeforeLeaderReset();
      if (state === 'stale observation') {
        atomicWriteJson(persistedPath, { lastShas: { [worker.workerName]: resetSha } });
      }
      if (state === 'legacy metadata') {
        const legacyPath = join(config.repoRoot, '.omc', 'state', 'team-bridge', config.teamName, 'worktrees.json');
        atomicWriteJson(legacyPath, [{ ...worker, baseCommit: undefined }]);
      }

      const restarted = await start();
      await restarted.registerWorker(worker.workerName);
      await restarted.pollOnce();
      const leaderAfterPoll = fixture.getBranchSha(fixture.leaderBranch);
      const result = await drain(restarted);

      expect(leaderAfterPoll).toBe(resetSha);
      expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(resetSha);
      expect(ancestryStatus(discardedSha)).toBe(1);
      expect(fixture.getBranchSha(worker.branch)).toBe(discardedSha);
      expect(result).toEqual({ unmerged: [] });
    },
  );

  it('keeps the leader reset for a reused legacy worktree with a creation reflog', async () => {
    const { worker, resetSha, discardedSha } = await createWorkerBeforeLeaderReset();
    reuseLegacyWorker(worker);
    execFileSync('git', ['config', 'grep.patternType', 'fixed'], { cwd: config.repoRoot, stdio: 'pipe' });

    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(resetSha);
    expect(fixture.getBranchSha(worker.branch)).toBe(discardedSha);
    expect(ancestryStatus(discardedSha)).toBe(1);
  });

  it('leaves legacy work without a creation baseline for manual integration', async () => {
    const { worker, workerSha, discardedSha } = await createLegacyWorkWithoutBaseline();

    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    await restarted.registerWorker('worker-1');
    const otherSha = await fixture.commitFile('worker-1', 'other-work.txt', 'worker result with known history\n');
    await restarted.pollOnce();

    expect(ancestryStatus(discardedSha)).toBe(1);
    expect(ancestryStatus(otherSha)).toBe(0);
    expect(await drain(restarted)).toEqual({ unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }] });
    expect(ancestryStatus(discardedSha)).toBe(1);
    expect(ancestryStatus(workerSha)).toBe(1);
    expect(fixture.getBranchSha(worker.branch)).toBe(workerSha);
    expect(existsSync(join(worker.path, 'legacy-work.txt'))).toBe(true);
  });

  it('holds legacy work after aborting a recovered rebase with no known baseline', async () => {
    const { worker, workerSha, discardedSha } = await createLegacyWorkWithoutBaseline();
    const { repoRoot, leaderBranch } = config;
    const resetSha = fixture.getBranchSha(leaderBranch);
    writeFileSync(join(repoRoot, 'legacy-work.txt'), 'competing leader change\n');
    execFileSync('git', ['add', '--', 'legacy-work.txt'], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Competing leader change'], { cwd: repoRoot, stdio: 'pipe' });
    await pauseHookViaSentinel(worker.path);
    expect(spawnSync('git', ['rebase', leaderBranch], { cwd: worker.path }).status).toBe(1);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: worker.path, encoding: 'utf-8' }))
      .toMatch(/^AA legacy-work\.txt$/m);
    atomicWriteJson(persistedPath, { lastShas: { [worker.workerName]: workerSha } });

    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    execFileSync('git', ['reset', '--hard', resetSha], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('git', ['rebase', '--abort'], { cwd: worker.path, stdio: 'pipe' });

    expect(await drain(restarted)).toEqual({ unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }] });
    expect(fixture.getBranchSha(leaderBranch)).toBe(resetSha);
    expect(fixture.getBranchSha(worker.branch)).toBe(workerSha);
    expect(ancestryStatus(workerSha)).toBe(1);
    expect(ancestryStatus(discardedSha)).toBe(1);
  });

  it.each(['poll', 'drain', 'registration'])('resumes legacy auto-merge after %s observes a manual merge', async (operation) => {
    const { worker, workerSha } = await createLegacyWorkWithoutBaseline();
    const initial = await start();
    if (operation !== 'registration') await initial.registerWorker(worker.workerName);
    execFileSync('git', ['merge', '--ff-only', worker.branch], { cwd: config.repoRoot, stdio: 'pipe' });
    expect(ancestryStatus(workerSha)).toBe(0);

    if (operation === 'poll') await initial.pollOnce();
    if (operation === 'drain') expect(await drain(initial)).toEqual({ unmerged: [] });
    if (operation === 'registration') await initial.registerWorker(worker.workerName);
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8')).inheritedShas?.[worker.workerName]).toBe(workerSha);
    if (operation !== 'drain') expect(await drain(initial)).toEqual({ unmerged: [] });

    writeFileSync(join(worker.path, 'legacy-work.txt'), 'next legacy worker result\n');
    execFileSync('git', ['commit', '-m', 'Next legacy work', '--', 'legacy-work.txt'], { cwd: worker.path, stdio: 'pipe' });
    const nextSha = fixture.getBranchSha(worker.branch);
    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    await restarted.pollOnce();
    expect(ancestryStatus(nextSha)).toBe(0);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
  });

  it.each(['poll', 'drain', 'registration'])('keeps a leader reset after %s observes a worker fast-forward', async (operation) => {
    const { repoRoot, leaderBranch, teamName } = config;
    const resetSha = fixture.getBranchSha(leaderBranch);
    const worker = createWorkerWorktree(teamName, 'worker-fast-forward', repoRoot, leaderBranch);
    expect(worker.baseCommit).toBe(resetSha);

    const initial = await start();
    if (operation !== 'registration') await initial.registerWorker(worker.workerName);
    writeFileSync(join(repoRoot, 'discarded.txt'), 'leader-only work\n');
    execFileSync('git', ['add', '--', 'discarded.txt'], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Leader-only change'], { cwd: repoRoot, stdio: 'pipe' });
    const inheritedSha = fixture.getBranchSha(leaderBranch);
    execFileSync('git', ['merge', '--ff-only', leaderBranch], { cwd: worker.path, stdio: 'pipe' });
    expect(fixture.getBranchSha(worker.branch)).toBe(inheritedSha);
    execFileSync('git', ['commit', '--allow-empty', '-m', 'Advance leader again'], { cwd: repoRoot, stdio: 'pipe' });
    const advancedLeader = fixture.getBranchSha(leaderBranch);
    expect(advancedLeader).not.toBe(inheritedSha);
    expect(ancestryStatus(inheritedSha)).toBe(0);

    if (operation === 'poll') await initial.pollOnce();
    if (operation === 'registration') await initial.registerWorker(worker.workerName);
    if (operation === 'drain') expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8')).inheritedShas?.[worker.workerName]).toBe(inheritedSha);
    if (operation !== 'drain') expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(fixture.getBranchSha(leaderBranch)).toBe(advancedLeader);

    execFileSync('git', ['reset', '--hard', resetSha], { cwd: repoRoot, stdio: 'pipe' });
    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    await restarted.pollOnce();
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(fixture.getBranchSha(leaderBranch)).toBe(resetSha);
    expect(fixture.getBranchSha(worker.branch)).toBe(inheritedSha);
    expect(ancestryStatus(inheritedSha)).toBe(1);
  });

  it('drains worker work beyond its recorded base after a leader reset', async () => {
    const { worker } = await createWorkerBeforeLeaderReset();
    writeFileSync(join(worker.path, 'worker.txt'), 'worker result\n');
    execFileSync('git', ['add', '--', 'worker.txt'], { cwd: worker.path, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Worker result'], { cwd: worker.path, stdio: 'pipe' });
    const workerSha = fixture.getBranchSha(worker.branch);
    expect(ancestryStatus(workerSha)).toBe(1);

    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(workerSha)).toBe(0);
  });

  function pruneUnreferencedBase(sha: string) {
    const options = { cwd: config.repoRoot, stdio: 'pipe' as const };
    execFileSync('git', ['reflog', 'expire', '--expire=all', '--all'], options);
    execFileSync('git', ['gc', '--prune=now'], options);
    expect(spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], options).status).toBeGreaterThan(0);
  }

  it.each(['available', 'pruned'])('keeps the leader reset after a worker rewind when the creation base is %s', async (state) => {
    const { repoRoot, leaderBranch, teamName } = config;
    const resetSha = fixture.getBranchSha(leaderBranch);
    writeFileSync(join(repoRoot, 'discarded.txt'), 'later discarded by the leader\n');
    execFileSync('git', ['add', '--', 'discarded.txt'], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Leader-only change'], { cwd: repoRoot, stdio: 'pipe' });
    const discardedSha = fixture.getBranchSha(leaderBranch);
    execFileSync('git', ['commit', '--allow-empty', '-m', 'Advance the creation base'], {
      cwd: repoRoot, stdio: 'pipe',
    });
    const worker = createWorkerWorktree(teamName, 'worker-rewound', repoRoot, leaderBranch);
    expect(worker.baseCommit).not.toBe(discardedSha);
    const creationSha = fixture.getBranchSha(worker.branch);
    expect(worker.baseCommit).toBe(creationSha);
    const initial = await start();
    await initial.registerWorker(worker.workerName);
    execFileSync('git', ['reset', '--hard', discardedSha], { cwd: worker.path, stdio: 'pipe' });
    await initial.pollOnce();
    expect(await drain(initial)).toEqual({ unmerged: [] });

    execFileSync('git', ['reset', '--hard', resetSha], { cwd: repoRoot, stdio: 'pipe' });
    if (state === 'pruned') pruneUnreferencedBase(creationSha);
    expect(ancestryStatus(discardedSha)).toBe(1);
    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    const unmerged = state === 'pruned' ? [{ workerName: worker.workerName, reason: 'worker-base-unknown' }] : [];
    expect(await drain(restarted)).toEqual({ unmerged });
    expect(ancestryStatus(discardedSha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(resetSha);
    expect(fixture.getBranchSha(worker.branch)).toBe(discardedSha);
  });

  it.each(['manual merge', 'registration', 'poll', 'manual merge after active GC'])('re-establishes proof after inherited-base GC through %s', async (recovery) => {
    const creationSha = fixture.getBranchSha(config.leaderBranch);
    const { initial, worker, resetSha, inheritedSha, discardedSha } = await prepareInheritedWorker();
    expect(worker.baseCommit).toBe(creationSha);
    await initial.unregisterWorker('worker-1');
    execFileSync('git', ['reset', '--hard', discardedSha], { cwd: worker.path, stdio: 'pipe' });
    await initial.pollOnce();
    expect(await drain(initial)).toEqual({ unmerged: [] });
    execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
    const activeGc = recovery === 'manual merge after active GC';
    const running = activeGc ? await start() : undefined;
    if (running) {
      expect(ancestryStatus(inheritedSha)).toBe(1);
      await running.registerWorker(worker.workerName);
    }
    pruneUnreferencedBase(inheritedSha);
    expect(ancestryStatus(creationSha)).toBe(0);

    if (!running) {
      const restarted = await start();
      await restarted.registerWorker(worker.workerName);
      expect(await drain(restarted)).toEqual({
        unmerged: [{ workerName: worker.workerName, reason: 'worker-base-unknown' }],
      });
    }
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(resetSha);
    expect(fixture.getBranchSha(worker.branch)).toBe(discardedSha);

    const manualMerge = recovery === 'manual merge' || activeGc;
    if (!manualMerge) {
      execFileSync('git', ['reset', '--hard', creationSha], { cwd: config.repoRoot, stdio: 'pipe' });
    }
    const recovered = running ?? await start();
    const resetWorker = () => execFileSync('git', ['reset', '--hard', creationSha], { cwd: worker.path, stdio: 'pipe' });
    if (recovery === 'registration') resetWorker();
    if (!running) await recovered.registerWorker(worker.workerName);
    if (recovery === 'poll') resetWorker();
    if (manualMerge) {
      execFileSync('git', ['merge', '--no-edit', worker.branch], { cwd: config.repoRoot, stdio: 'pipe' });
    }
    if (recovery !== 'registration') await recovered.pollOnce();
    writeFileSync(join(worker.path, 'after-recovery.txt'), 'new worker work\n');
    execFileSync('git', ['add', '--', 'after-recovery.txt'], { cwd: worker.path, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'New worker work'], { cwd: worker.path, stdio: 'pipe' });
    const workerSha = fixture.getBranchSha(worker.branch);
    expect(await drain(recovered)).toEqual({ unmerged: [] });
    expect(ancestryStatus(workerSha)).toBe(0);
    const recoveredBase = manualMerge ? discardedSha : creationSha;
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8')).inheritedShas?.[worker.workerName]).toContain(recoveredBase);
  });

  it('reports work paused in a rebase before the first poll observes it', async () => {
    const { worker, discardedSha } = await createWorkerBeforeLeaderReset();
    const firstWorkerSha = await fixture.commitFile('worker-1', 'README.md', '# first worker edit\n');
    writeFileSync(join(worker.path, 'README.md'), '# paused worker edit\n');
    execFileSync('git', ['commit', '-m', 'Paused worker edit', '--', 'README.md'], {
      cwd: worker.path, stdio: 'pipe',
    });
    const pausedWorkerSha = fixture.getBranchSha(worker.branch);

    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await restarted.registerWorker(worker.workerName);
    await restarted.pollOnce();
    expect(ancestryStatus(firstWorkerSha)).toBe(0);
    expect(execFileSync('git', ['status', '--porcelain'], {
      cwd: worker.path, encoding: 'utf-8',
    })).toMatch(/^UU README\.md$/m);
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8')).lastShas[worker.workerName]).toBe(discardedSha);

    const result = await drain(restarted);
    expect(fixture.getBranchSha(worker.branch)).toBe(pausedWorkerSha);
    expect(ancestryStatus(pausedWorkerSha)).toBe(1);
    expect(result.unmerged).toEqual([{ workerName: worker.workerName, reason: 'merge-conflict' }]);
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8')).lastShas[worker.workerName]).toBe(discardedSha);
  });

  it('skips a paused worker whose named branch still points at its recorded base', async () => {
    const { worker, discardedSha } = await createWorkerBeforeLeaderReset();
    const firstWorkerSha = await fixture.commitFile('worker-1', 'leader-only.txt', 'worker addition\n');

    const restarted = await start();
    await restarted.registerWorker('worker-1');
    await restarted.registerWorker(worker.workerName);
    await restarted.pollOnce();
    expect(ancestryStatus(firstWorkerSha)).toBe(0);
    expect(execFileSync('git', ['status', '--porcelain'], {
      cwd: worker.path, encoding: 'utf-8',
    })).toMatch(/^AA leader-only\.txt$/m);

    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(fixture.getBranchSha(worker.branch)).toBe(discardedSha);
    expect(ancestryStatus(discardedSha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({
      type: 'merge_attempted', worker: worker.workerName,
    }));
  });

  async function rebaseWorkerWithLocalCommit() {
    const worker = fixture.workers[1];
    const pendingSha = await fixture.commitFile(worker.name, 'pending.txt', 'pending worker result\n');
    const initial = await start();
    // The receiving worker is observed before worker-1 triggers the fan-out.
    await initial.registerWorker(worker.name);
    await initial.registerWorker('worker-1');

    writeFileSync(join(config.repoRoot, 'discarded.txt'), 'later discarded by the leader\n');
    execFileSync('git', ['add', '--', 'discarded.txt'], { cwd: config.repoRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Leader-only change'], { cwd: config.repoRoot, stdio: 'pipe' });
    const discardedSha = fixture.getBranchSha(config.leaderBranch);
    const resetSha = await fixture.commitFile('worker-1', 'trigger.txt', 'first worker result\n');
    await initial.pollOnce();

    const rebasedSha = fixture.getBranchSha(worker.branch);
    expect(rebasedSha).not.toBe(pendingSha);
    const rebasedParent = execFileSync('git', ['rev-parse', `${rebasedSha}^`], {
      cwd: config.repoRoot, encoding: 'utf-8',
    }).trim();
    expect(rebasedParent).toBe(fixture.getBranchSha(config.leaderBranch));
    expect(ancestryStatus(rebasedSha)).toBe(1);
    return { initial, worker, rebasedSha, rebasedParent, resetSha, discardedSha };
  }

  it('drains a local worker commit replayed by a fan-out rebase', async () => {
    const { initial, rebasedSha } = await rebaseWorkerWithLocalCommit();

    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(ancestryStatus(rebasedSha)).toBe(0);
  });

  it('keeps the leader reset after a worker drops its replayed local commit', async () => {
    const { initial, worker, rebasedParent, resetSha, discardedSha } = await rebaseWorkerWithLocalCommit();
    execFileSync('git', ['reset', '--hard', rebasedParent], { cwd: worker.worktreePath, stdio: 'pipe' });
    await initial.pollOnce();
    await initial.unregisterWorker('worker-1');
    expect(await drain(initial)).toEqual({ unmerged: [] });

    execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
    expect(ancestryStatus(discardedSha)).toBe(1);
    const restarted = await start();
    await restarted.registerWorker(worker.name);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(discardedSha)).toBe(1);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(resetSha);
  });

  it('keeps a known inherited tip when a later rebase is aborted', async () => {
    const { initial, worker, inheritedSha, resetSha, discardedSha } = await prepareInheritedWorker();
    execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
    const triggerSha = await fixture.commitFile('worker-1', 'discarded.txt', 'replacement leader change\n');
    await initial.pollOnce();
    expect(ancestryStatus(triggerSha)).toBe(0);
    expect(execFileSync('git', ['status', '--porcelain'], {
      cwd: worker.path, encoding: 'utf-8',
    })).toMatch(/^AA discarded\.txt$/m);
    execFileSync('git', ['rebase', '--abort'], { cwd: worker.path, stdio: 'pipe' });
    expect(fixture.getBranchSha(worker.branch)).toBe(inheritedSha);
    await initial.pollOnce();
    await initial.unregisterWorker('worker-1');
    expect(await drain(initial)).toEqual({ unmerged: [] });

    execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(discardedSha)).toBe(1);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(resetSha);
  });

  it('keeps both inherited histories after a rebase onto a rewritten leader', async () => {
    const { initial, worker, inheritedSha, resetSha } = await prepareInheritedWorker();
    writeFileSync(join(worker.path, 'pending.txt'), 'worker result kept by rebase\n');
    execFileSync('git', ['add', '--', 'pending.txt'], { cwd: worker.path, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Pending worker result'], { cwd: worker.path, stdio: 'pipe' });
    const pendingSha = fixture.getBranchSha(worker.branch);

    execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
    const nextSha = await fixture.commitFile('worker-1', 'next.txt', 'worker result on rewritten leader\n');
    await initial.pollOnce();
    expect(fixture.getBranchSha(worker.branch)).not.toBe(pendingSha);
    expect(execFileSync('git', ['merge-base', nextSha, worker.branch], {
      cwd: config.repoRoot, encoding: 'utf-8',
    }).trim()).toBe(nextSha);
    expect(execFileSync('git', ['merge-base', inheritedSha, nextSha], {
      cwd: config.repoRoot, encoding: 'utf-8',
    }).trim()).toBe(resetSha);

    await initial.unregisterWorker('worker-1');
    execFileSync('git', ['reset', '--hard', nextSha], { cwd: worker.path, stdio: 'pipe' });
    expect(await drain(initial)).toEqual({ unmerged: [] });
    execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });

    for (const sharedSha of [inheritedSha, nextSha]) {
      expect(ancestryStatus(sharedSha)).toBe(1);
      execFileSync('git', ['reset', '--hard', sharedSha], { cwd: worker.path, stdio: 'pipe' });
      const restarted = await start();
      await restarted.registerWorker(worker.workerName);
      expect(await drain(restarted)).toEqual({ unmerged: [] });
      expect(ancestryStatus(sharedSha)).toBe(1);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(resetSha);
    }
  });

  it('keeps the leader reset after an inherited rebase and partial worker registration', async () => {
    const { worker, resetSha, inheritedSha, discardedSha } = await prepareInheritedWorkerAfterLeaderReset();

    const partial = await start();
    await partial.registerWorker('worker-2');
    expect(await drain(partial)).toEqual({ unmerged: [] });

    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    await restarted.pollOnce();
    const leaderAfterPoll = fixture.getBranchSha(fixture.leaderBranch);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(leaderAfterPoll).toBe(resetSha);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(resetSha);
    expect(fixture.getBranchSha(worker.branch)).toBe(inheritedSha);
    expect(ancestryStatus(discardedSha)).toBe(1);
    expect(events()).not.toContainEqual(expect.objectContaining({
      type: 'merge_attempted', worker: worker.workerName,
    }));
  });

  it('keeps the leader reset after unregistering and reusing an inherited worker', async () => {
    const { repoRoot, leaderBranch, teamName } = config;
    config = { ...config, serviceGeneration: 1, serviceAttemptId: 'reuse-inherited-worker' };
    const { initial, worker, resetSha, inheritedSha, discardedSha } = await prepareInheritedWorker();
    await initial.unregisterWorker(worker.workerName);
    execFileSync('git', ['reset', '--hard', resetSha], { cwd: repoRoot, stdio: 'pipe' });
    const reused = ensureWorkerWorktree(teamName, worker.workerName, repoRoot, { mode: 'named', baseRef: leaderBranch });
    expect(reused).toMatchObject({ reused: true, path: worker.path });

    await initial.registerWorker(worker.workerName);
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(fixture.getBranchSha(leaderBranch)).toBe(resetSha);
    expect(fixture.getBranchSha(worker.branch)).toBe(inheritedSha);
    expect(ancestryStatus(discardedSha)).toBe(1);
  });

  async function preparePausedRebase(receiverHasWorkAtRegistration = false) {
    const worker = fixture.workers[1];
    const initial = await start();
    const commitCompetingWork = () => fixture.commitFile(worker.name, 'README.md', '# competing worker result\n');
    if (receiverHasWorkAtRegistration) await commitCompetingWork();
    const order = receiverHasWorkAtRegistration ? [worker.name, 'worker-1'] : ['worker-1', worker.name];
    for (const name of order) await initial.registerWorker(name);

    writeFileSync(join(config.repoRoot, 'discarded.txt'), 'later discarded by the leader\n');
    execFileSync('git', ['add', '--', 'discarded.txt'], { cwd: config.repoRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Leader-only change'], { cwd: config.repoRoot, stdio: 'pipe' });
    const discardedSha = fixture.getBranchSha(config.leaderBranch);
    const resetSha = await fixture.commitFile('worker-1', 'README.md', '# retained worker result\n');
    if (!receiverHasWorkAtRegistration) await commitCompetingWork();
    await initial.pollOnce();

    const inheritedSha = fixture.getBranchSha(config.leaderBranch);
    expect(ancestryStatus(resetSha)).toBe(0);
    expect(execFileSync('git', ['status', '--porcelain'], {
      cwd: worker.worktreePath, encoding: 'utf-8',
    })).toMatch(/^UU README\.md$/m);
    return { initial, worker, inheritedSha, resetSha, discardedSha };
  }

  it.each(['drains immediately', 'polls while paused'])(
    'keeps the leader reset after an apply-backend rebase when the service %s',
    async (scenario) => {
      const { repoRoot, leaderBranch } = config;
      execFileSync('git', ['config', 'rebase.backend', 'apply'], { cwd: repoRoot, stdio: 'pipe' });
      const { initial, worker, inheritedSha, resetSha, discardedSha } = await preparePausedRebase(true);
      const ontoPath = execFileSync('git', ['rev-parse', '--git-path', 'rebase-apply/onto'], {
        cwd: worker.worktreePath, encoding: 'utf-8',
      }).trim();
      expect(readFileSync(ontoPath, 'utf-8').trim()).toBe(inheritedSha);

      if (scenario === 'polls while paused') {
        await initial.pollOnce();
        expect(existsSync(join(worker.worktreePath, '.hook-paused'))).toBe(true);
        expect((await recoverFromRestart(config)).orphanedRebases).toContain(worker.name);
      }

      execFileSync('git', ['reset', '--hard', resetSha], { cwd: repoRoot, stdio: 'pipe' });
      execFileSync('git', ['rebase', '--skip'], { cwd: worker.worktreePath, stdio: 'pipe' });
      expect(fixture.getBranchSha(worker.branch)).toBe(inheritedSha);
      expect(await drain(initial)).toEqual({ unmerged: [] });
      expect(fixture.getBranchSha(leaderBranch)).toBe(resetSha);
      expect(ancestryStatus(discardedSha)).toBe(1);
    },
  );

  it.each([
    { scenario: 'the rebase target stays at the leader tip' },
    { scenario: 'the leader advances during the pause', advance: true },
    { scenario: 'the service restarts during the pause', restart: true },
    { scenario: 'drain follows a recovered rebase before polling', restart: true, drainBeforePoll: true },
  ])('keeps the leader reset after a paused rebase when $scenario', async ({ advance, restart, drainBeforePoll }) => {
    const { initial, worker, inheritedSha, resetSha, discardedSha } = await preparePausedRebase();
    let service = initial;

    if (advance) {
      writeFileSync(join(config.repoRoot, 'advance.txt'), 'leader progress during the pause\n');
      execFileSync('git', ['add', '--', 'advance.txt'], { cwd: config.repoRoot, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Advance the leader', '--', 'advance.txt'], {
        cwd: config.repoRoot, stdio: 'pipe',
      });
      expect(fixture.getBranchSha(config.leaderBranch)).not.toBe(inheritedSha);
      expect(ancestryStatus(inheritedSha)).toBe(0);
    }
    if (restart) {
      expect(await drain(service)).toEqual({ unmerged: [] });
      expect((await recoverFromRestart(config)).orphanedRebases).toContain(worker.name);
      service = await start();
      await service.registerWorker('worker-1');
      await service.registerWorker(worker.name);
    }

    execFileSync('git', ['rebase', '--skip'], { cwd: worker.worktreePath, stdio: 'pipe' });
    expect(fixture.getBranchSha(worker.branch)).toBe(inheritedSha);
    if (!drainBeforePoll) await service.pollOnce();

    await service.unregisterWorker('worker-1');
    expect(await drain(service)).toEqual({ unmerged: [] });
    execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
    expect(ancestryStatus(discardedSha)).toBe(1);

    const restarted = await start();
    await restarted.registerWorker(worker.name);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(discardedSha)).toBe(1);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(resetSha);
  });

  it.each(['in the same service', 'after a service restart'])(
    'drains a rebase resolved after the leader reset %s',
    async (scenario) => {
      config = { ...config, serviceGeneration: 1, serviceAttemptId: 'before-reset' };
      const { initial, worker, inheritedSha, resetSha, discardedSha } = await preparePausedRebase();
      let service = initial;
      execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
      expect(ancestryStatus(discardedSha)).toBe(1);

      if (scenario === 'after a service restart') {
        expect(await drain(service)).toEqual({ unmerged: [] });
        config = { ...config, serviceGeneration: 2, serviceAttemptId: 'after-reset' };
        service = await start();
        await service.registerWorker('worker-1');
        await service.registerWorker(worker.name);
      }

      execFileSync('git', ['rebase', '--skip'], { cwd: worker.worktreePath, stdio: 'pipe' });
      expect(fixture.getBranchSha(worker.branch)).toBe(inheritedSha);
      expect(await drain(service)).toEqual({ unmerged: [] });
      expect(ancestryStatus(discardedSha)).toBe(1);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(resetSha);
    },
  );

  it('keeps the leader reset when a worker returns to its inherited tip after a later observation', async () => {
    const { initial, worker, resetSha, inheritedSha, discardedSha } = await prepareInheritedWorker();
    await initial.unregisterWorker('worker-1');
    writeFileSync(join(worker.path, 'README.md'), '# later worker result\n');
    execFileSync('git', ['commit', '-m', 'Later worker result', '--', 'README.md'], {
      cwd: worker.path, stdio: 'pipe',
    });
    const laterSha = fixture.getBranchSha(worker.branch);
    await initial.pollOnce();
    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(ancestryStatus(laterSha)).toBe(0);
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8'))).toMatchObject({
      lastShas: { [worker.workerName]: laterSha },
      inheritedShas: { [worker.workerName]: inheritedSha },
    });

    execFileSync('git', ['reset', '--hard', inheritedSha], { cwd: worker.path, stdio: 'pipe' });
    execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
    expect(ancestryStatus(discardedSha)).toBe(1);

    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    await restarted.pollOnce();
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(resetSha);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(discardedSha)).toBe(1);
  });

  it('drains a worker commit beyond its inherited rebase tip', async () => {
    const { worker } = await prepareInheritedWorkerAfterLeaderReset();
    writeFileSync(join(worker.path, 'README.md'), '# worker result after rebase\n');
    execFileSync('git', ['commit', '-m', 'Worker result after rebase', '--', 'README.md'], {
      cwd: worker.path, stdio: 'pipe',
    });
    const workerSha = fixture.getBranchSha(worker.branch);
    expect(ancestryStatus(workerSha)).toBe(1);

    const restarted = await start();
    await restarted.registerWorker(worker.workerName);
    expect(await drain(restarted)).toEqual({ unmerged: [] });
    expect(ancestryStatus(workerSha)).toBe(0);
  });

  it.each(['before shutdown', 'while stopped'])(
    'keeps the leader reset when a worker rewinds to an earlier inherited tip %s',
    async (timing) => {
      const worker = fixture.workers[1];
      const initial = await start();
      await initial.registerWorker(worker.name);
      await initial.registerWorker('worker-1');

      writeFileSync(join(config.repoRoot, 'discarded.txt'), 'later discarded by the leader\n');
      execFileSync('git', ['add', '--', 'discarded.txt'], { cwd: config.repoRoot, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Leader-only change'], { cwd: config.repoRoot, stdio: 'pipe' });
      const discardedSha = fixture.getBranchSha(config.leaderBranch);

      await fixture.commitFile('worker-1', 'first.txt', 'first worker result\n');
      await initial.pollOnce();
      const firstInheritedSha = fixture.getBranchSha(worker.branch);
      expect(firstInheritedSha).toBe(fixture.getBranchSha(config.leaderBranch));

      const resetSha = await fixture.commitFile('worker-1', 'second.txt', 'second worker result\n');
      await initial.pollOnce();
      const secondInheritedSha = fixture.getBranchSha(worker.branch);
      expect(secondInheritedSha).toBe(fixture.getBranchSha(config.leaderBranch));
      expect(secondInheritedSha).not.toBe(firstInheritedSha);
      expect(ancestryStatus(firstInheritedSha)).toBe(0);

      const rewind = () => execFileSync('git', ['reset', '--hard', firstInheritedSha], {
        cwd: worker.worktreePath, stdio: 'pipe',
      });
      if (timing === 'before shutdown') {
        rewind();
        await initial.pollOnce();
      }
      await initial.unregisterWorker('worker-1');
      expect(await drain(initial)).toEqual({ unmerged: [] });
      if (timing === 'while stopped') rewind();

      execFileSync('git', ['reset', '--hard', resetSha], { cwd: config.repoRoot, stdio: 'pipe' });
      expect(ancestryStatus(discardedSha)).toBe(1);
      expect(readFileSync(join(config.repoRoot, 'first.txt'), 'utf-8')).toBe('first worker result\n');
      expect(readFileSync(join(config.repoRoot, 'second.txt'), 'utf-8')).toBe('second worker result\n');

      const restarted = await start();
      await restarted.registerWorker(worker.name);
      await restarted.pollOnce();
      expect(await drain(restarted)).toEqual({ unmerged: [] });
      expect(fixture.getBranchSha(worker.branch)).toBe(firstInheritedSha);
      expect(ancestryStatus(discardedSha)).toBe(1);
      expect(fixture.getBranchSha(config.leaderBranch)).toBe(resetSha);
    },
  );

  it('keeps a previously integrated worker observation during a later rebase pause', async () => {
    const { initial, worker, inheritedSha } = await prepareInheritedWorker();
    const firstWorkerSha = await fixture.commitFile('worker-1', 'README.md', '# next first worker edit\n');
    writeFileSync(join(worker.path, 'README.md'), '# inherited worker edit\n');
    execFileSync('git', ['commit', '-m', 'Inherited worker edit', '--', 'README.md'], {
      cwd: worker.path, stdio: 'pipe',
    });
    const pausedWorkerSha = fixture.getBranchSha(worker.branch);

    await initial.pollOnce();
    expect(ancestryStatus(firstWorkerSha)).toBe(0);
    expect(execFileSync('git', ['status', '--porcelain'], {
      cwd: worker.path, encoding: 'utf-8',
    })).toMatch(/^UU README\.md$/m);

    expect(await drain(initial)).toEqual({ unmerged: [] });
    expect(JSON.parse(readFileSync(persistedPath, 'utf-8')).lastShas[worker.workerName]).toBe(inheritedSha);
    expect(fixture.getBranchSha(worker.branch)).toBe(pausedWorkerSha);
    expect(ancestryStatus(pausedWorkerSha)).toBe(1);
  });
});

// Regression tests for rebase reflog parsing and the no-reflog conflict path.
// Uses real git via the ephemeral git fixture.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  type OrchestratorConfig,
  type OrchestratorHandle,
} from '../merge-orchestrator.js';

describe('auto-merge rebase reflog parsing and no-reflog conflicts', () => {
  let fixture: GitFixture;
  let handles: OrchestratorHandle[] = [];

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function gitWithEnv(cwd: string, env: Record<string, string>, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: 'pipe',
      env: { ...process.env, ...env },
    }).trim();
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

  function headLogPath(worktreePath: string): string {
    const reported = git(worktreePath, 'rev-parse', '--git-path', 'logs/HEAD');
    return isAbsolute(reported) ? reported : join(worktreePath, reported);
  }

  function createForeignCommit(repoRoot: string, base: string, fileName: string, content: string): string {
    const foreignPath = join(repoRoot, '.omc', `foreign-${randomUUID().slice(0, 8)}`);
    git(repoRoot, 'worktree', 'add', '--detach', foreignPath, base);
    try {
      writeFileSync(join(foreignPath, fileName), content);
      git(foreignPath, 'add', fileName);
      git(foreignPath, 'commit', '-qm', 'foreign commit');
      return git(foreignPath, 'rev-parse', 'HEAD');
    } finally {
      git(repoRoot, 'worktree', 'remove', '--force', foreignPath);
    }
  }

  function commitFileWithSubject(
    workerName: string,
    relPath: string,
    content: string,
    subject: string,
  ): string {
    const worker = fixture.workers.find((entry) => entry.name === workerName);
    if (!worker) throw new Error(`No worker named ${workerName}`);
    writeFileSync(join(worker.worktreePath, relPath), content);
    git(worker.worktreePath, 'add', relPath);
    git(worker.worktreePath, 'commit', '-qm', subject);
    return git(worker.worktreePath, 'rev-parse', 'HEAD');
  }

  function baseConfig(teamName: string): { repoRoot: string; base: string; config: OrchestratorConfig } {
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const config: OrchestratorConfig = {
      teamName,
      instanceId: randomUUID(),
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    };
    return { repoRoot, base, config };
  }

  async function setupTwoWorkers(teamName: string, options: { noReflog?: boolean } = {}): Promise<{
    repoRoot: string;
    base: string;
    config: OrchestratorConfig;
    handle: OrchestratorHandle;
  }> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 2, teamName, keepLeaderBranchCheckedOut: true });
    const { repoRoot, base, config } = baseConfig(teamName);
    if (options.noReflog) {
      git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
      for (const cwd of [repoRoot, ...fixture.workers.map((worker) => worker.worktreePath)]) {
        const reported = git(cwd, 'rev-parse', '--git-path', 'logs/HEAD');
        rmSync(isAbsolute(reported) ? reported : join(cwd, reported), { force: true });
      }
    }
    const handle = await startMergeOrchestrator(config);
    handles.push(handle);
    await handle.registerWorker('worker-1', base);
    await handle.registerWorker('worker-2', base);
    return { repoRoot, base, config, handle };
  }

  async function createFanOutConflict(repoRoot: string): Promise<{
    worker1Sha: string;
    worker2Sha: string;
  }> {
    const worker1Sha = await fixture.commitFile('worker-1', 'shared.txt', 'worker one\n');
    const worker2Sha = await fixture.commitFile('worker-2', 'shared.txt', 'worker two\n');
    await handles[handles.length - 1]!.pollOnce();
    const rebaseMergeDir = git(
      fixture.workers[1]!.worktreePath,
      'rev-parse',
      '--git-path',
      'rebase-merge',
    );
    expect(git(repoRoot, 'rev-parse', `refs/heads/${fixture.workers[1]!.branch}`)).toBe(worker2Sha);
    expect(rebaseMergeDir.length).toBeGreaterThan(0);
    expect(git(fixture.workers[1]!.worktreePath, 'status', '--porcelain')).toContain('shared.txt');
    return { worker1Sha, worker2Sha };
  }

  afterEach(async () => {
    for (const handle of handles) {
      try {
        await handle.drainAndStop();
      } catch {
        // The test already stopped the service.
      }
    }
    handles = [];
    vi.unstubAllEnvs();
    await fixture?.cleanup();
  });

  it('holds a resolved fan-out conflict whose resolution changed the commit when HEAD reflogs are disabled', async () => {
    const teamName = `reflog-off-resolve-${randomUUID().slice(0, 12)}`;
    const { repoRoot, handle } = await setupTwoWorkers(teamName, { noReflog: true });
    const { worker1Sha } = await createFanOutConflict(repoRoot);
    const worker2 = fixture.workers[1]!;
    const worker2Original = git(repoRoot, 'rev-parse', `refs/heads/${worker2.branch}`);

    writeFileSync(join(worker2.worktreePath, 'shared.txt'), 'worker one and two\n');
    git(worker2.worktreePath, 'add', 'shared.txt');
    gitWithEnv(worker2.worktreePath, { GIT_EDITOR: 'true' }, 'rebase', '--continue');
    const worker2Rebased = git(repoRoot, 'rev-parse', `refs/heads/${worker2.branch}`);
    expect(worker2Rebased).not.toBe(worker2Original);

    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([{ workerName: 'worker-2', reason: 'worker-base-unknown' }]);
    expect(isAncestor(repoRoot, worker1Sha, `refs/heads/${fixture.leaderBranch}`)).toBe(true);
    expect(isAncestor(repoRoot, worker2Rebased, `refs/heads/${fixture.leaderBranch}`)).toBe(false);
    expect(git(repoRoot, 'show', `${fixture.leaderBranch}:shared.txt`)).toBe('worker one');
  }, 30_000);

  it('does not accept an aborted no-reflog conflict through the observed onto', async () => {
    const teamName = `reflog-off-abort-${randomUUID().slice(0, 12)}`;
    const { repoRoot, handle } = await setupTwoWorkers(teamName, { noReflog: true });
    const { worker1Sha, worker2Sha } = await createFanOutConflict(repoRoot);
    const worker2 = fixture.workers[1]!;

    git(worker2.worktreePath, 'rebase', '--abort');
    expect(git(repoRoot, 'rev-parse', `refs/heads/${worker2.branch}`)).toBe(worker2Sha);

    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([{ workerName: 'worker-2', reason: 'merge-conflict' }]);
    expect(isAncestor(repoRoot, worker1Sha, `refs/heads/${fixture.leaderBranch}`)).toBe(true);
    expect(isAncestor(repoRoot, worker2Sha, `refs/heads/${fixture.leaderBranch}`)).toBe(false);
  }, 30_000);

  it('does not accept a quit no-reflog conflict through the observed onto', async () => {
    const teamName = `reflog-off-quit-${randomUUID().slice(0, 12)}`;
    const { repoRoot, handle } = await setupTwoWorkers(teamName, { noReflog: true });
    const { worker2Sha } = await createFanOutConflict(repoRoot);
    const worker2 = fixture.workers[1]!;

    git(worker2.worktreePath, 'rebase', '--quit');
    expect(git(repoRoot, 'rev-parse', `refs/heads/${worker2.branch}`)).toBe(worker2Sha);

    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([{ workerName: 'worker-2', reason: 'merge-conflict' }]);
    expect(isAncestor(repoRoot, worker2Sha, `refs/heads/${fixture.leaderBranch}`)).toBe(false);
  }, 30_000);

  it('merges when the rebased commit subject mentions start and abort text', async () => {
    const teamName = `subject-phases-${randomUUID().slice(0, 12)}`;
    const { repoRoot, handle } = await setupTwoWorkers(teamName);

    await fixture.commitFile('worker-1', 'worker-1.txt', 'one\n');
    const worker2Original = commitFileWithSubject(
      'worker-2',
      'worker-2.txt',
      'two\n',
      'Fix rebase (start): checkout prompt; handle (abort): returning',
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const tip = git(repoRoot, 'rev-parse', `refs/heads/${fixture.workers[1]!.branch}`);
      if (tip !== worker2Original && isAncestor(repoRoot, tip, `refs/heads/${fixture.leaderBranch}`)) break;
      await handle.pollOnce();
    }
    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([]);
    const leaderTip = git(repoRoot, 'rev-parse', `refs/heads/${fixture.leaderBranch}`);
    const worker2Tip = git(repoRoot, 'rev-parse', `refs/heads/${fixture.workers[1]!.branch}`);
    expect(worker2Tip).not.toBe(worker2Original);
    expect(isAncestor(repoRoot, worker2Tip, leaderTip)).toBe(true);
    expect(git(repoRoot, 'show', `${fixture.leaderBranch}:worker-2.txt`)).toBe('two');
  }, 30_000);

  it.each(['scratch(start)', 'scratch(finish)', '(start)', 'scratch-start'])('merges after a fan-out rebase of a worker that merged the branch %s', async (branch) => {
    const { repoRoot, handle } = await setupTwoWorkers(`merged-branch-${randomUUID().slice(0, 12)}`);
    const worker2 = fixture.workers[1]!;
    git(worker2.worktreePath, 'checkout', '-q', '-b', branch);
    await fixture.commitFile('worker-2', 'scratch.txt', 'scratch\n');
    git(worker2.worktreePath, 'checkout', '-q', worker2.branch);
    await fixture.commitFile('worker-2', 'worker2.txt', 'worker two\n');
    git(worker2.worktreePath, 'merge', '--no-ff', '--no-edit', branch);
    expect(git(worker2.worktreePath, 'reflog', '-1', '--format=%gs')).toContain(`merge ${branch}: Merge made by`);
    await fixture.commitFile('worker-1', 'worker1.txt', 'worker one\n');

    for (let poll = 0; poll < 4; poll += 1) await handle.pollOnce();

    const tip = git(repoRoot, 'rev-parse', `refs/heads/${worker2.branch}`);
    expect(isAncestor(repoRoot, tip, `refs/heads/${fixture.leaderBranch}`)).toBe(true);
    expect(git(repoRoot, 'show', `${fixture.leaderBranch}:scratch.txt`)).toBe('scratch');
  }, 30_000);

  it('fails closed when a custom GIT_REFLOG_ACTION makes rebase entries ambiguous', async () => {
    const teamName = `custom-action-colon-${randomUUID().slice(0, 12)}`;
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const { repoRoot, base, config } = baseConfig(teamName);
    writeFileSync(join(repoRoot, 'leader-advance.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader-advance.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const leader = git(repoRoot, 'rev-parse', 'HEAD');
    const worker = fixture.workers[0]!;
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');

    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: originalSha },
      verified: {
        instanceId: config.instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: {
          [worker.name]: { baseSha: base, originalSha, ontoSha: leader, kind: 'rebase' },
        },
      },
    }));

    gitWithEnv(
      worker.worktreePath,
      { GIT_REFLOG_ACTION: 'custom: x' },
      'rebase',
      fixture.leaderBranch,
    );
    const rebasedSha = git(repoRoot, 'rev-parse', `refs/heads/${worker.branch}`);
    expect(rebasedSha).not.toBe(originalSha);

    const handle = await startMergeOrchestrator(config);
    handles.push(handle);
    await handle.registerWorker(worker.name);
    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(leader);
    expect(isAncestor(repoRoot, rebasedSha, `refs/heads/${fixture.leaderBranch}`)).toBe(false);
  }, 30_000);

  it.each(['temporary branch', 'detached HEAD'])('merges after a %s was rebased onto a foreign commit and switched back', async (holder) => {
    const teamName = `temp-branch-rebase-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, handle } = await setupTwoWorkers(teamName);
    const worker2 = fixture.workers[1]!;
    const worker1Sha = await fixture.commitFile('worker-1', 'worker-1.txt', 'one\n');
    const worker2Sha = await fixture.commitFile('worker-2', 'worker-2.txt', 'two\n');
    const foreign = createForeignCommit(repoRoot, base, 'foreign.txt', 'foreign\n');

    git(worker2.worktreePath, 'checkout', ...(holder === 'detached HEAD' ? ['--detach'] : ['-b', 'temp']));
    git(worker2.worktreePath, 'rebase', foreign);
    git(worker2.worktreePath, 'checkout', worker2.branch);
    expect(git(repoRoot, 'rev-parse', `refs/heads/${worker2.branch}`)).toBe(worker2Sha);
    expect(readFileSync(headLogPath(worker2.worktreePath), 'utf-8').includes('rebase (finish): returning to refs/heads/temp'))
      .toBe(holder === 'temporary branch');

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const tip = git(repoRoot, 'rev-parse', `refs/heads/${worker2.branch}`);
      if (tip !== worker2Sha && isAncestor(repoRoot, tip, `refs/heads/${fixture.leaderBranch}`)) break;
      await handle.pollOnce();
    }
    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([]);
    const worker2Tip = git(repoRoot, 'rev-parse', `refs/heads/${worker2.branch}`);
    expect(worker2Tip).not.toBe(worker2Sha);
    expect(isAncestor(repoRoot, worker1Sha, `refs/heads/${fixture.leaderBranch}`)).toBe(true);
    expect(isAncestor(repoRoot, worker2Tip, `refs/heads/${fixture.leaderBranch}`)).toBe(true);
    expect(isAncestor(repoRoot, foreign, worker2Tip)).toBe(false);
  }, 30_000);

  it.each([
    ['temporary branch', 'its tip', ''],
    ['detached HEAD', 'its tip', ''],
    ['temporary branch', 'an earlier commit', '~1'],
  ])('merges a worker after a %s was rebased onto %s and the fan-out rebase was refused', async (holder, _target, suffix) => {
    const teamName = `temp-branch-own-tip-${randomUUID().slice(0, 12)}`;
    const { repoRoot, base, handle } = await setupTwoWorkers(teamName);
    const worker2 = fixture.workers[1]!;
    const worker1Sha = await fixture.commitFile('worker-1', 'worker-1.txt', 'one\n');
    await fixture.commitFile('worker-2', 'worker-2.txt', 'two\n');
    const worker2Sha = await fixture.commitFile('worker-2', 'worker-2-more.txt', 'more\n');

    git(worker2.worktreePath, 'checkout', ...(holder === 'detached HEAD' ? ['--detach'] : ['-b', 'temp']), base);
    writeFileSync(join(worker2.worktreePath, 'temp.txt'), 'temp\n');
    git(worker2.worktreePath, 'add', 'temp.txt');
    git(worker2.worktreePath, 'commit', '-qm', 'temp work');
    const tempSha = git(worker2.worktreePath, 'rev-parse', 'HEAD');
    git(worker2.worktreePath, 'rebase', `${worker2Sha}${suffix}`);
    git(worker2.worktreePath, 'checkout', worker2.branch);
    // Git refuses to rebase a worktree with unstaged edits.
    writeFileSync(join(worker2.worktreePath, 'worker-2.txt'), 'unstaged\n');

    await handle.pollOnce();
    await handle.pollOnce();
    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(readFileSync(join(repoRoot, '.omc', 'state', 'team', teamName, 'orchestrator-events.jsonl'), 'utf-8'))
      .toContain('rebase_start_failed');
    expect(drained.unmerged).toEqual([]);
    expect(isAncestor(repoRoot, worker1Sha, `refs/heads/${fixture.leaderBranch}`)).toBe(true);
    expect(isAncestor(repoRoot, worker2Sha, `refs/heads/${fixture.leaderBranch}`)).toBe(true);
    expect(isAncestor(repoRoot, tempSha, `refs/heads/${fixture.leaderBranch}`)).toBe(false);
  }, 30_000);

  it.each((['reset', 'partial reset', 'target reset', 'merge', 'rebase'] as const).flatMap((kind) => [
    { kind, holder: 'temporary-branch' }, { kind, holder: 'detached-HEAD' },
  ]))(
    'fails closed when a $holder rebase result is brought into the worker branch by $kind',
    async ({ kind, holder }) => {
      const teamName = `temp-branch-into-worker-${kind.replace(' ', '-')}-${randomUUID().slice(0, 12)}`;
      vi.stubEnv('OMC_RUNTIME_V2', '1');
      vi.stubEnv('OMC_STATE_DIR', undefined);
      vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
      vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
      fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
      const { repoRoot, base, config } = baseConfig(teamName);
      const worker = fixture.workers[0]!;
      const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');
      const foreign = createForeignCommit(repoRoot, base, 'foreign.txt', 'foreign\n');

      git(worker.worktreePath, 'checkout', ...(holder === 'detached-HEAD' ? ['--detach'] : ['-b', 'temp']), base);
      writeFileSync(join(worker.worktreePath, 'temp.txt'), 'temp\n');
      git(worker.worktreePath, 'add', 'temp.txt');
      git(worker.worktreePath, 'commit', '-qm', 'temp work');
      git(worker.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'more temp work');
      git(worker.worktreePath, 'rebase', foreign);
      const tempResult = git(worker.worktreePath, 'rev-parse', 'HEAD');
      git(worker.worktreePath, 'checkout', worker.branch);
      if (kind === 'reset') git(worker.worktreePath, 'reset', '--hard', tempResult);
      else if (kind === 'partial reset') git(worker.worktreePath, 'reset', '--hard', `${tempResult}~1`);
      else if (kind === 'target reset') git(worker.worktreePath, 'reset', '--hard', foreign);
      else if (kind === 'merge') git(worker.worktreePath, 'merge', '--no-edit', tempResult);
      else git(worker.worktreePath, 'rebase', tempResult);
      expect(isAncestor(repoRoot, tempResult, `refs/heads/${worker.branch}`)).toBe(kind !== 'partial reset' && kind !== 'target reset');
      expect(isAncestor(repoRoot, foreign, `refs/heads/${fixture.leaderBranch}`)).toBe(false);

      const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
        lastShas: { [worker.name]: originalSha },
        verified: {
          instanceId: config.instanceId,
          leaderBranch: fixture.leaderBranch,
          bases: {},
          retiredBases: {
            [worker.name]: { baseSha: base, originalSha, ontoSha: base, kind: 'rebase' },
          },
        },
      }));

      const handle = await startMergeOrchestrator({
        teamName,
        instanceId: config.instanceId,
        repoRoot,
        leaderBranch: fixture.leaderBranch,
        cwd: repoRoot,
        pollIntervalMs: 60_000,
        drainTimeoutMs: 5_000,
      });
      handles.push(handle);
      await handle.registerWorker(worker.name);
      await handle.pollOnce();
      const drained = await handle.drainAndStop();
      handles = handles.filter((entry) => entry !== handle);

      expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
      expect(fixture.getBranchSha(fixture.leaderBranch)).toBe(base);
      expect(isAncestor(repoRoot, foreign, `refs/heads/${fixture.leaderBranch}`)).toBe(false);
    },
    30_000,
  );

  it.each(['', 'custom action'])('accepts a non-ambiguous GIT_REFLOG_ACTION %j', async (action) => {
    const teamName = `custom-action-${randomUUID().slice(0, 12)}`;
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const { repoRoot, base, config } = baseConfig(teamName);
    writeFileSync(join(repoRoot, 'leader-advance.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader-advance.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const leader = git(repoRoot, 'rev-parse', 'HEAD');
    const worker = fixture.workers[0]!;
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');

    const stateDir = join(repoRoot, '.omc', 'state', 'team', teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [worker.name]: originalSha },
      verified: {
        instanceId: config.instanceId,
        leaderBranch: fixture.leaderBranch,
        bases: {},
        retiredBases: {
          [worker.name]: { baseSha: base, originalSha, ontoSha: leader, kind: 'rebase' },
        },
      },
    }));

    gitWithEnv(
      worker.worktreePath,
      { GIT_REFLOG_ACTION: action },
      'rebase',
      fixture.leaderBranch,
    );
    const rebasedSha = git(repoRoot, 'rev-parse', `refs/heads/${worker.branch}`);
    expect(rebasedSha).not.toBe(originalSha);

    const handle = await startMergeOrchestrator(config);
    handles.push(handle);
    await handle.registerWorker(worker.name);
    const drained = await handle.drainAndStop();
    handles = handles.filter((entry) => entry !== handle);

    expect(drained.unmerged).toEqual([]);
    expect(isAncestor(repoRoot, rebasedSha, `refs/heads/${fixture.leaderBranch}`)).toBe(true);
  }, 30_000);
});

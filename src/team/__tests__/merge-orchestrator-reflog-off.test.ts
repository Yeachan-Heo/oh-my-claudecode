// Regression: with core.logAllRefUpdates=false a synchronous rebase in fanOutRebase
// has no HEAD reflog. Within this process the unchanged leader tip is still proof.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { leaderInboxPath } from '../leader-inbox.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('auto-merge fan-out rebase without reflogs', () => {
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

  function writeRetiredRebaseState(input: {
    repoRoot: string;
    teamName: string;
    instanceId: string;
    leaderBranch: string;
    workerName: string;
    baseSha: string;
    originalSha: string;
    ontoSha: string;
  }): void {
    const stateDir = join(input.repoRoot, '.omc', 'state', 'team', input.teamName);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
      lastShas: { [input.workerName]: input.originalSha },
      verified: {
        instanceId: input.instanceId,
        leaderBranch: input.leaderBranch,
        bases: {},
        retiredBases: {
          [input.workerName]: {
            baseSha: input.baseSha,
            originalSha: input.originalSha,
            ontoSha: input.ontoSha,
            kind: 'rebase',
          },
        },
      },
    }));
  }

  function persistedState(repoRoot: string, teamName: string): {
    verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> };
  } {
    return JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'), 'utf-8',
    )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
  }

  function leaderInbox(repoRoot: string, teamName: string): string {
    const path = leaderInboxPath(teamName, repoRoot);
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path, 'utf-8') : '';
  }

  function heldNoticeCount(inbox: string): number {
    return inbox.split('## Auto-merge held:').length - 1;
  }

  function treeCommit(repoRoot: string, treeOf: string, parents: string[], message: string): string {
    return git(
      repoRoot, 'commit-tree', `${treeOf}^{tree}`, ...parents.flatMap((parent) => ['-p', parent]), '-m', message,
    );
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

  it('keeps a rebased peer mergeable when HEAD reflogs are disabled', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId: randomUUID(),
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    active = handle;
    await handle.registerWorker('worker-1', base);
    await handle.registerWorker('worker-2', base);
    const worker1Sha = await fixture.commitFile('worker-1', 'w1.txt', 'one\n');
    const worker2Sha = await fixture.commitFile('worker-2', 'w2.txt', 'two\n');
    const worker1Branch = fixture.workers[0]!.branch;
    const worker2Branch = fixture.workers[1]!.branch;

    await handle.pollOnce();
    expect(isAncestor(repoRoot, worker1Sha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    // The fan-out rebase rewrites worker-2, and the next poll must still see it as mergeable.
    for (let attempt = 0; attempt < 4 && !isAncestor(repoRoot, fixture.getBranchSha(worker2Branch), leaderSha(repoRoot, fixture.leaderBranch)); attempt += 1) {
      await handle.pollOnce();
    }
    expect(worker2Sha).not.toBe(fixture.getBranchSha(worker2Branch));
    expect(isAncestor(repoRoot, fixture.getBranchSha(worker2Branch), leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    const persisted = JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'), 'utf-8',
    )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
    expect(persisted.verified?.bases?.['worker-2']).toBe(fixture.getBranchSha(worker2Branch));
    expect(persisted.verified?.retiredBases?.['worker-2']).toBeUndefined();
    expect(isAncestor(repoRoot, fixture.getBranchSha(worker1Branch), leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
  }, 30_000);

  it.each([
    ['merges a commit made between owners', false],
    ['holds a commit made between owners when the leader moved back meanwhile', true],
  ])('%s when HEAD reflogs are disabled', async (_name, rewind) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-handoff-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const leaderRef = `refs/heads/${fixture.leaderBranch}`;
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const leaderWork = git(repoRoot, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'leader work');
    git(repoRoot, 'update-ref', leaderRef, leaderWork);
    const first = await startMergeOrchestrator(config);
    active = first;
    await first.registerWorker('worker-1', base);
    await first.pollOnce();
    await first.drainAndStop();
    active = undefined;

    const sha = await fixture.commitFile('worker-1', 'between.txt', 'between owners\n');
    if (rewind) git(repoRoot, 'update-ref', leaderRef, base);
    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1', base);
    await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestor(repoRoot, sha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(!rewind);
    expect(drained.unmerged.map(({ reason }) => reason)).toEqual(rewind ? ['worker-base-unknown'] : []);
  }, 30_000);

  it.each([
    ['holds an integrated worker level with the leader that took a leader commit removed before the next owner', true, true],
    ['holds an integrated worker behind the leader that took a leader commit removed before the next owner', true, false],
    ['merges later work of an integrated worker that took nothing from the leader', false, false],
  ])('%s when HEAD reflogs are disabled', async (_name, tookLeader, level) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-integrated-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    // The leader branch has no reflog either, so nothing records the commit it drops later.
    const leaderLog = git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`);
    rmSync(isAbsolute(leaderLog) ? leaderLog : join(repoRoot, leaderLog), { force: true });
    const leaderRef = `refs/heads/${fixture.leaderBranch}`;
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const worker = fixture.workers[0]!;
    const first = await startMergeOrchestrator(config);
    active = first;
    await first.registerWorker('worker-1', base);
    const integrated = await fixture.commitFile('worker-1', 'integrated.txt', 'integrated\n');
    await first.pollOnce();
    const savedLeader = leaderSha(repoRoot, fixture.leaderBranch);
    if (level) {
      git(worker.worktreePath, 'merge', '-q', '--ff-only', savedLeader);
      await first.pollOnce();
    }
    await first.drainAndStop();
    active = undefined;
    expect(leaderSha(repoRoot, fixture.leaderBranch)).toBe(savedLeader);
    expect(isAncestor(repoRoot, integrated, savedLeader)).toBe(true);
    expect(fixture.getBranchSha(worker.branch)).toBe(level ? savedLeader : integrated);

    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoRoot, encoding: 'utf-8', input: 'removed\n' }).trim();
    const tree = execFileSync('git', ['mktree'], {
      cwd: repoRoot, encoding: 'utf-8', input: `${git(repoRoot, 'ls-tree', savedLeader)}\n100644 blob ${blob}\tremoved.txt\n`,
    }).trim();
    const removed = git(repoRoot, 'commit-tree', tree, '-p', savedLeader, '-m', 'leader work removed later');
    git(repoRoot, 'update-ref', leaderRef, removed);
    if (tookLeader) git(worker.worktreePath, 'rebase', '-q', removed);
    git(repoRoot, 'update-ref', leaderRef, savedLeader);
    const later = await fixture.commitFile('worker-1', 'later.txt', 'later\n');
    expect(isAncestor(repoRoot, integrated, later)).toBe(true);

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1', base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestor(repoRoot, removed, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(isAncestor(repoRoot, later, leaderSha(repoRoot, fixture.leaderBranch))).toBe(!tookLeader);
    expect(drained.unmerged.map(({ reason }) => reason)).toEqual(tookLeader ? ['worker-base-unknown'] : []);
  }, 30_000);

  // Without a reflog, Git's traces of these commands are the same as those of a rebase onto a leader commit that is gone.
  it.each([
    ['git stash', ['stash']],
    ['git reset --hard HEAD', ['reset', '-q', '--hard', 'HEAD']],
  ])('holds a worker that ran %s between owners until its work is merged by hand', async (_name, command) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-stash-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const leaderLog = git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`);
    rmSync(isAbsolute(leaderLog) ? leaderLog : join(repoRoot, leaderLog), { force: true });
    git(repoRoot, 'checkout', '-q', fixture.leaderBranch);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const config = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const worker = fixture.workers[0]!;
    const first = await startMergeOrchestrator(config);
    active = first;
    await first.registerWorker('worker-1', base);
    await fixture.commitFile('worker-1', 'integrated.txt', 'integrated\n');
    await first.pollOnce();
    await first.drainAndStop();
    active = undefined;
    appendFileSync(join(worker.worktreePath, 'integrated.txt'), 'scratch\n');
    git(worker.worktreePath, ...command);
    const held = await fixture.commitFile('worker-1', 'later.txt', 'later\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1', base);
    for (let poll = 0; poll < 3; poll += 1) await successor.pollOnce();
    expect(isAncestor(repoRoot, held, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);

    git(repoRoot, 'merge', '-q', '--no-edit', worker.branch);
    await successor.pollOnce();
    const next = await fixture.commitFile('worker-1', 'next.txt', 'next\n');
    await successor.pollOnce();
    expect(isAncestor(repoRoot, next, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    const drained = await successor.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
  }, 30_000);

  it('restores a refused no-reflog rebase base and merges the worker edits committed before the next poll', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-refused-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId: randomUUID(),
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    active = handle;
    await handle.registerWorker('worker-1', base);
    await handle.registerWorker('worker-2', base);
    const worker1Sha = await fixture.commitFile('worker-1', 'w1.txt', 'one\n');
    const worker2Sha = await fixture.commitFile('worker-2', 'w2.txt', 'two\n');
    const worker2 = fixture.workers[1]!;
    // Git refuses the fan-out rebase before writing any state while tracked edits are unstaged.
    writeFileSync(join(worker2.worktreePath, 'README.md'), '# unstaged edit\n');

    await handle.pollOnce();
    expect(isAncestor(repoRoot, worker1Sha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    expect(fixture.getBranchSha(worker2.branch)).toBe(worker2Sha);
    const afterRefusal = persistedState(repoRoot, teamName);
    expect([base, worker2Sha]).toContain(afterRefusal.verified?.bases?.['worker-2']);
    expect(afterRefusal.verified?.retiredBases?.['worker-2']).toBeUndefined();

    // The worker commits its remaining edits on top of the original tip before the next poll.
    git(worker2.worktreePath, 'add', 'README.md');
    git(worker2.worktreePath, 'commit', '-qm', 'commit remaining edits');
    const worker2FinalSha = git(worker2.worktreePath, 'rev-parse', 'HEAD');

    for (let attempt = 0; attempt < 4 && !isAncestor(repoRoot, worker2FinalSha, leaderSha(repoRoot, fixture.leaderBranch)); attempt += 1) {
      await handle.pollOnce();
    }
    expect(isAncestor(repoRoot, worker2FinalSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([]);
  }, 30_000);

  it('restores a refused no-reflog rebase base after an owner restarts with the original tip unchanged', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-restart-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const leader = leaderSha(repoRoot, fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');
    const instanceId = randomUUID();
    writeRetiredRebaseState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch,
      workerName: worker.name, baseSha: base, originalSha, ontoSha: leader,
    });
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    active = handle;
    await handle.registerWorker(worker.name);
    await handle.pollOnce();
    expect(isAncestor(repoRoot, originalSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(true);
    const recovered = persistedState(repoRoot, teamName);
    expect(recovered.verified?.retiredBases?.[worker.name]).toBeUndefined();
    await handle.drainAndStop();
    active = undefined;
  }, 30_000);

  it('does not restore a refused no-reflog rebase base after the worker tip moved before reconciliation', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-moved-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const leader = leaderSha(repoRoot, fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');
    // The worker committed again on top of the original tip before the successor reconciled.
    const movedSha = await fixture.commitFile(worker.name, 'remaining.txt', 'remaining edits\n');
    const instanceId = randomUUID();
    writeRetiredRebaseState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch,
      workerName: worker.name, baseSha: base, originalSha, ontoSha: leader,
    });
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    active = handle;
    await handle.registerWorker(worker.name);
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(leaderSha(repoRoot, fixture.leaderBranch)).toBe(leader);
    expect(isAncestor(repoRoot, movedSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(persistedState(repoRoot, teamName).verified?.bases?.[worker.name]).toBeUndefined();
  }, 30_000);

  it('does not restore a refused no-reflog rebase base after the leader rewound past the recorded onto', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-rewind-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    disableHeadReflogs(repoRoot);
    const base = fixture.getBranchSha(fixture.leaderBranch);
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader advance');
    const leader = leaderSha(repoRoot, fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const originalSha = await fixture.commitFile(worker.name, 'worker.txt', 'worker result\n');
    // The leader is rewound to the base after the retired rebase was recorded onto the advance.
    git(repoRoot, 'reset', '--hard', base);
    const instanceId = randomUUID();
    writeRetiredRebaseState({
      repoRoot, teamName, instanceId, leaderBranch: fixture.leaderBranch,
      workerName: worker.name, baseSha: base, originalSha, ontoSha: leader,
    });
    const handle = await startMergeOrchestrator({
      teamName,
      instanceId,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 5_000,
    });
    active = handle;
    await handle.registerWorker(worker.name);
    const drained = await handle.drainAndStop();
    active = undefined;
    expect(drained.unmerged).toEqual([{ workerName: worker.name, reason: 'worker-base-unknown' }]);
    expect(leaderSha(repoRoot, fixture.leaderBranch)).toBe(base);
    expect(isAncestor(repoRoot, originalSha, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(persistedState(repoRoot, teamName).verified?.bases?.[worker.name]).toBeUndefined();
  }, 30_000);

  it('holds a worker that took an amended leader merge which was undone', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-amended-merge-${randomUUID().slice(0, 12)}`;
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
    const later = await fixture.commitFile('worker-1', 'later.txt', 'later\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1', base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const inboxBeforeShutdown = leaderInbox(repoRoot, teamName);
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestor(repoRoot, dropped, later)).toBe(true);
    expect(isAncestor(repoRoot, dropped, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(isAncestor(repoRoot, later, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: 'worker-1', reason: 'worker-base-unknown' }]);
    expect(heldNoticeCount(inboxBeforeShutdown)).toBe(1);
    expect(inboxBeforeShutdown).toContain('## Auto-merge held: the commits of worker-1 could not be checked');
    expect(inboxBeforeShutdown).toContain('git merge');
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);
  }, 30_000);

  it.each([
    ['an amended ordinary leader commit', false],
    ['a leader commit that replaced one in another file', true],
  ])('holds a worker that took %s which was undone', async (_name, replaced) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-amended-ordinary-${randomUUID().slice(0, 12)}`;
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
    const merged = leaderSha(repoRoot, fixture.leaderBranch);
    git(worker.worktreePath, 'merge', '-q', '--ff-only', merged);
    const advance = commitWithFile(repoRoot, merged, [merged], { path: 'leader.txt', content: 'leader\n' }, 'leader advance');
    git(repoRoot, 'update-ref', leaderRef, advance);
    await first.pollOnce();
    await first.drainAndStop();
    active = undefined;

    const dropped = commitWithFile(repoRoot, replaced ? merged : advance, [merged], { path: 'removed.txt', content: 'removed\n' }, 'amended ordinary');
    git(repoRoot, 'update-ref', leaderRef, dropped);
    git(worker.worktreePath, 'rebase', '-q', dropped);
    git(repoRoot, 'update-ref', leaderRef, advance);
    const later = await fixture.commitFile('worker-1', 'later.txt', 'later\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1', base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestor(repoRoot, dropped, later)).toBe(true);
    expect(isAncestor(repoRoot, dropped, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(isAncestor(repoRoot, later, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: 'worker-1', reason: 'worker-base-unknown' }]);
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);
  }, 30_000);

  it('holds a worker that took rebased leader commits which were undone', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `no-reflog-rebased-leader-${randomUUID().slice(0, 12)}`;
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
    const merged = leaderSha(repoRoot, fixture.leaderBranch);
    git(worker.worktreePath, 'merge', '-q', '--ff-only', merged);
    const advance1 = commitWithFile(repoRoot, merged, [merged], { path: 'leader.txt', content: 'leader\n' }, 'leader advance');
    const advance2 = commitWithFile(repoRoot, advance1, [advance1], { path: 'leader2.txt', content: 'leader two\n' }, 'leader advance two');
    git(repoRoot, 'update-ref', leaderRef, advance2);
    await first.pollOnce();
    await first.drainAndStop();
    active = undefined;

    const rebased1 = treeCommit(repoRoot, advance1, [merged], 'rebased leader advance');
    const rebased2 = treeCommit(repoRoot, advance2, [rebased1], 'rebased leader advance two');
    git(repoRoot, 'update-ref', leaderRef, rebased2);
    git(worker.worktreePath, 'rebase', '-q', rebased2);
    git(repoRoot, 'update-ref', leaderRef, advance2);
    const later = await fixture.commitFile('worker-1', 'later.txt', 'later\n');

    const successor = await startMergeOrchestrator(config);
    active = successor;
    await successor.registerWorker('worker-1', base);
    for (let poll = 0; poll < 5; poll += 1) await successor.pollOnce();
    const drained = await successor.drainAndStop();
    active = undefined;

    expect(isAncestor(repoRoot, rebased2, later)).toBe(true);
    expect(isAncestor(repoRoot, rebased2, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(isAncestor(repoRoot, later, leaderSha(repoRoot, fixture.leaderBranch))).toBe(false);
    expect(drained.unmerged).toEqual([{ workerName: 'worker-1', reason: 'worker-base-unknown' }]);
    expect(heldNoticeCount(leaderInbox(repoRoot, teamName))).toBe(1);
  }, 30_000);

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

// Regression: a worker's saved work was merged into the leader and removed again while no owner ran, and Git then expired
// both from the leader's reflog. The next owner must not restore the older base, which would publish the work again.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ path: '', tipRef: '', triggered: 0 }));

async function withStatFault(importOriginal: () => Promise<Record<string, unknown>>) {
  const actual = await importOriginal();
  const real = actual.statSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    statSync: (...args: unknown[]) => {
      if (fault.path && String(args[0]) === fault.path) {
        fault.path = '';
        fault.triggered += 1;
        throw Object.assign(new Error('EIO: injected rebase-state stat failure'), { code: 'EIO' });
      }
      return real(...args);
    },
  };
}

async function withTipFault(importOriginal: () => Promise<Record<string, unknown>>) {
  const actual = await importOriginal();
  const real = actual.execFileSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => {
      const [command, commandArgs] = args as [string, string[] | undefined];
      if (fault.tipRef && command === 'git' && commandArgs?.[0] === 'rev-parse' && commandArgs[1] === fault.tipRef) {
        fault.tipRef = '';
        fault.triggered += 1;
        throw Object.assign(new Error('EIO: injected worker tip read failure'), { code: 'EIO' });
      }
      return real(...args);
    },
  };
}

vi.mock('node:fs', withStatFault);
vi.mock('fs', withStatFault);
vi.mock('node:child_process', withTipFault);
vi.mock('child_process', withTipFault);

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';

type Probe = 'works' | 'rebase-state' | 'worker-tip';
type Change = 'append' | 'amend' | 'nothing' | 'aborts a rebase' | 'finishes a rebase';
type Log = 'complete' | 'without the saved tip' | 'missing';

describe('saved worker bases after a publication that the leader reflog no longer shows', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    Object.assign(fault, { path: '', tipRef: '', triggered: 0 });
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

  async function handOver(probe: Probe, change: Change, log: Log, published: boolean, expires: 'before' | 'after' = 'before', hasLeaderLog: boolean | 'never' | 'overridden' = true) {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `hidden-publication-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(fixture.leaderBranch);
    const worker = fixture.workers[0]!;
    const cwd = worker.worktreePath;
    const saved = await fixture.commitFile(worker.name, 'worker.txt', 'original\n');
    // The worker does not have this one, so nothing it adds later can have come from the leader.
    writeFileSync(join(repoRoot, 'leader.txt'), 'leader\n');
    git(repoRoot, 'add', 'leader.txt');
    git(repoRoot, 'commit', '-qm', 'leader work');
    const leader = fixture.getBranchSha(fixture.leaderBranch);
    const config: OrchestratorConfig = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch: fixture.leaderBranch, cwd: repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    // Git makes the file again with the next change of the branch.
    if (hasLeaderLog === 'never') git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
    if (hasLeaderLog !== true) rmSync(resolve(repoRoot, git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${fixture.leaderBranch}`)));
    const first = active = await startMergeOrchestrator({ ...config, drainTimeoutMs: 0 });
    if (probe === 'rebase-state') fault.path = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'rebase-merge');
    if (probe === 'worker-tip') fault.tipRef = `refs/heads/${worker.branch}`;
    await first.registerWorker(worker.name, base);
    expect(fault.triggered).toBe(probe === 'works' ? 0 : 1);
    await first.drainAndStop();
    active = undefined;

    const expire = (): void => {
      git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${fixture.leaderBranch}`);
    };
    if (published) {
      // Only these commands keep no reflog; the configuration of the repository does not show it.
      const options = hasLeaderLog === 'overridden' ? ['-c', 'core.logAllRefUpdates=false'] : [];
      git(repoRoot, ...options, 'merge', '-q', '--no-ff', '-m', 'publish worker', worker.branch);
      git(repoRoot, ...options, 'reset', '-q', '--hard', leader);
      if (expires === 'before' && typeof hasLeaderLog === 'boolean') expire();
    }
    if (change === 'append') {
      await fixture.commitFile(worker.name, 'later.txt', 'later\n');
      await fixture.commitFile(worker.name, 'latest.txt', 'latest\n');
    }
    if (change === 'amend') {
      writeFileSync(join(cwd, 'worker.txt'), 'amended\n');
      git(cwd, 'commit', '-qa', '--amend', '-m', 'amended');
    }
    const headLog = resolve(cwd, git(cwd, 'rev-parse', '--git-path', 'logs/HEAD'));
    if (log === 'missing') rmSync(headLog);
    if (log === 'without the saved tip') {
      // As after an expiry: only what came after the saved tip is left.
      const entries = readFileSync(headLog, 'utf-8').split('\n').filter(Boolean);
      const last = entries.findLastIndex((line) => line.includes(saved));
      writeFileSync(headLog, entries.slice(last + 1).map((line) => `${line}\n`).join(''));
    }

    const rebases = change === 'aborts a rebase' || change === 'finishes a rebase';
    if (rebases) {
      // Another committer date, so the copy is another commit also within the same second.
      vi.stubEnv('GIT_COMMITTER_DATE', '2020-01-01T00:00:00Z');
      expect(() => git(cwd, 'rebase', '-q', '--force-rebase', '--exec', 'false', base)).toThrow();
      vi.stubEnv('GIT_COMMITTER_DATE', undefined);
    }

    const next = active = await startMergeOrchestrator(config);
    await next.registerWorker(worker.name, base);
    if (rebases) {
      await next.pollOnce();
      if (expires === 'after') expire();
      git(cwd, 'rebase', change === 'aborts a rebase' ? '--abort' : '--continue');
      expect(fixture.getBranchSha(worker.branch) === saved).toBe(change === 'aborts a rebase');
    }
    for (let poll = 0; poll < 5; poll += 1) await next.pollOnce();
    const { unmerged } = await next.drainAndStop();
    active = undefined;
    const reasons = unmerged.map(({ reason }) => reason);
    return { reasons, onLeader: existsSync(join(repoRoot, 'worker.txt')) };
  }

  it.each([
    ['works', 'append', 'complete'],
    ['works', 'append', 'missing'],
    ['works', 'append', 'without the saved tip'],
    ['works', 'nothing', 'complete'],
    ['rebase-state', 'append', 'complete'],
    ['rebase-state', 'amend', 'complete'],
    ['works', 'aborts a rebase', 'complete'],
    ['works', 'finishes a rebase', 'complete'],
  ] as Array<[Probe, Change, Log]>)('holds removed work (first read: %s, worker then: %s, worker reflog: %s)', async (probe, change, log) => {
    expect(await handOver(probe, change, log, true)).toEqual({ reasons: ['worker-base-unknown'], onLeader: false });
  }, 30_000);

  it.each(['append', 'amend', 'nothing', 'aborts a rebase', 'finishes a rebase'] as Change[])(
    'holds removed work when the leader had no reflog at first (worker then: %s)', async (change) => {
      expect(await handOver('works', change, 'complete', true, 'before', false)).toEqual({ reasons: ['worker-base-unknown'], onLeader: false });
    }, 30_000,
  );

  it.each(['append', 'amend', 'nothing', 'aborts a rebase', 'finishes a rebase'] as Change[])(
    'holds removed work when Git keeps no leader reflog at all (worker then: %s)', async (change) => {
      expect(await handOver('works', change, 'complete', true, 'before', 'never')).toEqual({ reasons: ['worker-base-unknown'], onLeader: false });
    }, 30_000,
  );

  it.each(['append', 'amend', 'nothing', 'aborts a rebase', 'finishes a rebase'] as Change[])(
    'holds removed work when the commands that moved the leader kept no reflog (worker then: %s)', async (change) => {
      expect(await handOver('works', change, 'complete', true, 'before', 'overridden')).toEqual({ reasons: ['worker-base-unknown'], onLeader: false });
    }, 30_000,
  );

  // It looks the same as the case above.
  it.each(['append', 'nothing', 'aborts a rebase'] as Change[])(
    'also holds work that was never published when the leader has no reflog (worker then: %s)', async (change) => {
      expect(await handOver('works', change, 'complete', false, 'before', false)).toEqual({ reasons: ['worker-base-unknown'], onLeader: false });
    }, 30_000,
  );

  it.each(['aborts a rebase', 'finishes a rebase'] as Change[])(
    'holds removed work when the leader got its first reflog while the worker rebased (worker then: %s)', async (change) => {
      expect(await handOver('works', change, 'complete', true, 'after', false)).toEqual({ reasons: ['worker-base-unknown'], onLeader: false });
    }, 30_000,
  );

  it.each(['aborts a rebase', 'finishes a rebase'] as Change[])(
    'holds removed work when the leader reflog expires after the next owner found the rebase (worker then: %s)', async (change) => {
      expect(await handOver('works', change, 'complete', true, 'after')).toEqual({ reasons: ['worker-base-unknown'], onLeader: false });
    }, 30_000,
  );

  it.each([
    ['works', 'append', 'complete'],
    ['works', 'append', 'missing'],
    ['works', 'append', 'without the saved tip'],
    ['works', 'nothing', 'complete'],
    ['rebase-state', 'append', 'complete'],
    ['rebase-state', 'amend', 'complete'],
    ['worker-tip', 'append', 'complete'],
    ['works', 'aborts a rebase', 'complete'],
    ['works', 'finishes a rebase', 'complete'],
  ] as Array<[Probe, Change, Log]>)('merges work that was never published (first read: %s, worker then: %s, worker reflog: %s)', async (probe, change, log) => {
    expect(await handOver(probe, change, log, false)).toEqual({ reasons: [], onLeader: true });
  }, 30_000);
});

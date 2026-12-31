// The worker's saved work is merged into the leader and removed again while no owner runs. A worker that then resets onto the leader can
// still have that work staged, so its next commit is not always new work.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';

describe('a reset onto the leader before the next owner registers the worker', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;
  afterEach(async () => {
    try { await active?.drainAndStop(); } finally { active = undefined; vi.unstubAllEnvs(); await fixture?.cleanup(); }
  });
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, {
    cwd, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' },
  }).trim();
  it.each([
    ['holds', 'soft reset', 'removed, log expired', true],
    ['holds', 'soft reset', 'removed, log expired', false],
    ['holds', 'mixed reset', 'removed, log expired', true],
    ['holds', 'soft reset, line added to it', 'removed', true],
    ['holds', 'soft reset, line added to it', 'removed', false],
    ['holds', 'soft reset, renamed', 'removed', true],
    ['holds', 'soft reset, renamed', 'removed', false],
    ['holds', 'hard reset, old file restored', 'removed, log expired', true],
    // The reflog does not tell a hard reset from a soft one, so other work in the same file could be a rewritten form.
    ['holds', 'hard reset, other work in that file', 'removed', true],
    ['merges', 'soft reset, work taken out', 'removed, log expired', true],
    ['merges', 'hard reset', 'removed', true],
    ['merges', 'hard reset', 'removed, log expired', false],
    ['merges', 'soft reset', 'never published', true],
    ['merges', 'hard reset, other work in that file', 'never published', true],
  ])('%s after a %s (work %s, rebased first: %s)', async (expected, then, leaderDid, rebase) => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `reset-after-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const repoRoot = realpathSync(fixture.repoRoot);
    const { leaderBranch } = fixture;
    git(repoRoot, 'checkout', '-q', leaderBranch);
    appendFileSync(join(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    const base = fixture.getBranchSha(leaderBranch);
    const worker = fixture.workers[0]!;
    const cwd = worker.worktreePath;
    const saved = await fixture.commitFile(worker.name, 'worker.txt', 'removed worker line\n');
    const leaderCommit = (file: string): void => {
      writeFileSync(join(repoRoot, file), `${file}\n`);
      git(repoRoot, 'add', file);
      git(repoRoot, 'commit', '-qm', file);
    };
    leaderCommit('leader.txt');
    const leader = fixture.getBranchSha(leaderBranch);
    const config: OrchestratorConfig = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const first = active = await startMergeOrchestrator({ ...config, drainTimeoutMs: 0 });
    await first.registerWorker(worker.name, base);
    await first.drainAndStop();
    active = undefined;

    const published = leaderDid.startsWith('removed');
    if (published) {
      git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'publish worker', worker.branch);
      git(repoRoot, 'reset', '-q', '--hard', leader);
    }
    if (leaderDid.endsWith('expired')) git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${leaderBranch}`);
    // Without a rebase the worker needs the leader's files first, or a soft reset would commit their removal.
    if (rebase) git(cwd, 'rebase', '-q', leaderBranch);
    else if (!then.startsWith('hard')) git(cwd, 'checkout', '-q', leaderBranch, '--', '.');
    git(cwd, 'reset', '-q', then.startsWith('hard') ? '--hard' : then.startsWith('mixed') ? '--mixed' : '--soft', leaderBranch);
    if (then === 'soft reset, line added to it') appendFileSync(join(cwd, 'worker.txt'), 'mine\n');
    if (then === 'soft reset, renamed') git(cwd, 'mv', 'worker.txt', 'renamed.txt');
    if (then === 'soft reset, work taken out') git(cwd, 'rm', '-qf', 'worker.txt');
    if (then === 'hard reset, old file restored') git(cwd, 'checkout', '-q', saved, '--', 'worker.txt');
    if (then === 'hard reset, other work in that file') writeFileSync(join(cwd, 'worker.txt'), 'something else entirely\n');
    writeFileSync(join(cwd, 'own.txt'), 'own new work\n');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-qm', 'after the reset');

    const next = active = await startMergeOrchestrator(config);
    await next.registerWorker(worker.name, base);
    for (let i = 0; i < 5; i += 1) await next.pollOnce();
    const { unmerged } = await next.drainAndStop();
    active = undefined;
    const files = git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n');
    expect(files.includes('own.txt')).toBe(expected === 'merges');
    if (published) expect(files).not.toContain('worker.txt');
    expect(unmerged).toHaveLength(expected === 'merges' ? 0 : 1);
  }, 60_000);
});

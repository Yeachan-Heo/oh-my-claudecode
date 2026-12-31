// The leader drops a commit, takes it back, and removes it later in a normal commit. A worker that has all of that and adds it
// again does new work: it must merge. A worker that still has it from before must stay held.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';

describe('dropped leader work that came back and was removed in normal work', () => {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let active: OrchestratorHandle | undefined;
  beforeEach(async () => {
    process.env.OMC_RUNTIME_V2 = '1';
    fixture = await createGitFixture({ workerCount: 1 });
    config = {
      teamName: fixture.teamName, repoRoot: fixture.repoRoot, leaderBranch: fixture.leaderBranch, cwd: fixture.repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 15_000,
    };
    git(config.repoRoot, 'checkout', config.leaderBranch);
  });
  afterEach(async () => {
    await active?.drainAndStop();
    active = undefined;
    await fixture.cleanup();
  });
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  function commit(cwd: string): void {
    git(cwd, 'add', '-A', '--', '*.txt');
    git(cwd, 'commit', '-m', 'work');
  }

  type Back = 'cherry-pick' | 'amend' | 'squash' | 'none';
  const modes = [{ restart: false }, { restart: true }];
  describe.each(modes)('restart $restart', ({ restart }) => it.each([
    { name: 'new file, cherry-picked back, git rm; worker writes it again', back: 'cherry-pick', how: 'write' },
    { name: 'new file, cherry-picked back, revert; worker reverts the revert', back: 'cherry-pick', gone: 'revert', how: 'revert' },
    { name: 'new file, cherry-picked back, git rm; worker cherry-picks it', back: 'cherry-pick', how: 'pick' },
    { name: 'new file, cherry-picked back, git rm; worker writes it again and adds a line', back: 'cherry-pick', how: 'write', extra: 'worker line\n' },
    { name: 'line in an old file, cherry-picked back, removed; worker writes it again', back: 'cherry-pick', old: true, how: 'write' },
    { name: 'new file, commit only amended, git rm; worker writes it again', back: 'amend', how: 'write' },
    { name: 'new file, taken back in a larger commit, git rm; worker writes it again', back: 'squash', how: 'write' },
    { name: 'control: worker does not add it again', back: 'cherry-pick', how: 'nothing' },
    { name: 'control: worker squashed it onto the old base, leader never took it back', back: 'none', how: 'nothing', carries: true, held: true },
    { name: 'control: worker squashed it onto the old base, leader took it back and removed it', back: 'cherry-pick', how: 'nothing', carries: true, held: true },
    { name: 'control: same, and the worker merged the leader again', back: 'cherry-pick', how: 'nothing', carries: true, merges: true, held: true },
  ])('$name', async ({ back, how, gone = 'rm', old = false, extra = '', carries = false, merges = false, held = false }: {
    name: string; back: string; how: string; gone?: string; old?: boolean; extra?: string; carries?: boolean; merges?: boolean; held?: boolean;
  }) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0]!;
    const wt = worker.worktreePath;
    const kind = back as Back;
    const file = old ? 'old.txt' : 'removed.txt';
    const without = old ? 'first line\nsecond line\nthird line\n' : '';
    const withIt = `${without}dropped work\n`;
    const write = (cwd: string, content: string): void => writeFileSync(join(cwd, file), content);
    writeFileSync(join(repoRoot, 'old.txt'), 'first line\nsecond line\nthird line\n');
    commit(repoRoot);
    git(wt, 'merge', '-q', '--ff-only', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    let handle = active = await startMergeOrchestrator(config);
    await handle.registerWorker(worker.name, base);
    await handle.pollOnce();

    write(repoRoot, withIt);
    commit(repoRoot);
    const dropped = fixture.getBranchSha(leaderBranch);
    if (carries) {
      writeFileSync(join(wt, 'worker.txt'), 'worker work\n');
      commit(wt);
      git(wt, 'rebase', '-q', leaderBranch);
      git(wt, 'reset', '-q', '--soft', base);
      git(wt, 'commit', '-qm', 'squashed');
    }
    if (kind === 'amend') git(repoRoot, 'commit', '-q', '--amend', '-m', 'better message');
    else git(repoRoot, 'reset', '-q', '--hard', base);
    if (kind === 'cherry-pick') git(repoRoot, 'cherry-pick', '-x', dropped);
    if (kind === 'squash') {
      write(repoRoot, withIt);
      writeFileSync(join(repoRoot, 'larger.txt'), 'larger\n');
      commit(repoRoot);
    }
    const restored = fixture.getBranchSha(leaderBranch);
    if (kind !== 'none') {
      if (gone === 'revert') git(repoRoot, 'revert', '--no-edit', restored);
      else if (old) { write(repoRoot, without); commit(repoRoot); }
      else { git(repoRoot, 'rm', '-q', file); git(repoRoot, 'commit', '-qm', 'Not needed any more'); }
    }
    const removal = fixture.getBranchSha(leaderBranch);

    if (!carries) git(wt, 'merge', '-q', '--ff-only', leaderBranch);
    else if (merges) spawnSync('git', ['merge', '-q', '--no-edit', leaderBranch], { cwd: wt });
    await handle.pollOnce();
    if (how === 'write') { write(wt, withIt + extra); commit(wt); }
    if (how === 'pick') git(wt, 'cherry-pick', restored);
    if (how === 'revert') git(wt, 'revert', '--no-edit', removal);
    writeFileSync(join(wt, 'last.txt'), 'last\n');
    commit(wt);
    if (restart) {
      await handle.drainAndStop();
      handle = active = await startMergeOrchestrator(config);
      await handle.registerWorker(worker.name, base);
    }
    for (let i = 0; i < 4; i += 1) await handle.pollOnce();
    const merged = git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n').includes('last.txt');
    const leaderHasIt = spawnSync('git', ['grep', '-q', 'dropped work', leaderBranch], { cwd: repoRoot }).status === 0;
    const { unmerged } = await handle.drainAndStop();
    active = undefined;
    expect(merged).toBe(!held);
    expect(leaderHasIt).toBe(!held && how !== 'nothing');
    expect(unmerged).toHaveLength(held ? 1 : 0);
  }, 60_000));
});

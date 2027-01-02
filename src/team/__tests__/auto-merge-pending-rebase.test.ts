// An owner saves worker commit A. Without an owner the worker moves on to B, so the next owner keeps the saved base pending for A.
// A rebase of B then stops at a conflict and ends under that owner.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorHandle } from '../merge-orchestrator.js';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, {
  cwd, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' },
}).trim();

function save(cwd: string, files: Record<string, string>, message: string, ...args: string[]): void {
  for (const [file, text] of Object.entries(files)) writeFileSync(join(cwd, file), text);
  git(cwd, 'add', ...Object.keys(files));
  git(cwd, 'commit', '-qm', message, ...args);
}

describe('a rebase while the saved base of an earlier commit is pending', () => {
  let fixture: GitFixture | undefined;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      vi.unstubAllEnvs();
      await fixture?.cleanup();
      fixture = undefined;
    }
  });

  const rows = (['added a commit', 'amended the commit'] as const).flatMap((moved) => (
    (['before', 'after'] as const).map((started) => ({ moved, started }))));

  async function run({ moved, started }: (typeof rows)[number], removed?: 'A' | 'B'): Promise<{ files: string[]; unmerged: number }> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `pending-rebase-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 1, teamName });
    const { leaderBranch } = fixture;
    const repoRoot = realpathSync(fixture.repoRoot);
    git(repoRoot, 'checkout', '-q', leaderBranch);
    appendFileSync(resolve(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    save(repoRoot, { 'shared.txt': 'base line of the file\n' }, 'base');
    const base = fixture.getBranchSha(leaderBranch);
    const { name, worktreePath: cwd } = fixture.workers[0]!;
    git(cwd, 'reset', '-q', '--hard', base);
    save(cwd, { 'shared.txt': 'line of the worker\n', 'b.txt': 'work of the worker\n' }, 'A');
    const commitA = git(cwd, 'rev-parse', 'HEAD');
    save(repoRoot, { 'shared.txt': 'line of the leader\n' }, 'leader');
    const leader = fixture.getBranchSha(leaderBranch);
    const instanceId = randomUUID();
    const open = async (drainTimeoutMs: number): Promise<OrchestratorHandle> => {
      const handle = active = await startMergeOrchestrator({
        teamName, instanceId, repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000, drainTimeoutMs,
      });
      await handle.registerWorker(name, base);
      return handle;
    };
    const removeAgain = (commit: string): void => {
      git(repoRoot, 'merge', '-q', '--no-ff', '-X', 'ours', '-m', 'publish the worker', commit);
      git(repoRoot, 'reset', '-q', '--hard', leader);
      git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${leaderBranch}`);
    };
    const rebase = (): void => { expect(() => git(cwd, 'rebase', leaderBranch)).toThrow(); };

    await (await open(0)).drainAndStop();
    active = undefined;
    if (removed === 'A') removeAgain(commitA);
    save(cwd, { 'extra.txt': 'more work\n' }, 'B', ...(moved === 'amended the commit' ? ['--amend'] : []));
    const commitB = git(cwd, 'rev-parse', 'HEAD');
    if (started === 'before') rebase();
    const handle = await open(5_000);
    if (started === 'after') rebase();
    await handle.pollOnce();
    expect(existsSync(resolve(cwd, git(cwd, 'rev-parse', '--git-path', 'rebase-merge')))).toBe(true);
    if (removed === 'B') removeAgain(commitB);
    writeFileSync(join(cwd, 'shared.txt'), 'line of both\n');
    git(cwd, 'add', 'shared.txt');
    git(cwd, 'rebase', '--continue');
    for (let i = 0; i < 5; i += 1) await handle.pollOnce();
    const { unmerged } = await handle.drainAndStop();
    active = undefined;
    return { files: git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n'), unmerged: unmerged.length };
  }

  it.each((['A', 'B'] as const).flatMap((removed) => rows.map((row) => ({ ...row, removed }))))(
    'does not bring back $removed, which the leader removed: the worker $moved and started the rebase $started the next owner', async ({ removed, ...row }) => {
      const { files, unmerged } = await run(row, removed);
      expect(files).not.toContain('b.txt');
      expect(unmerged).toBe(1);
    }, 60_000,
  );

  it.each(rows)('merges work that was never published: the worker $moved and started the rebase $started the next owner', async (row) => {
    const { files, unmerged } = await run(row);
    expect(files).toEqual(expect.arrayContaining(['b.txt', 'extra.txt']));
    expect(unmerged).toBe(0);
  }, 60_000);
});

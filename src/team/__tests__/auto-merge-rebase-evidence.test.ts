// An owner records a rebase that stops at a conflict. Meanwhile the leader publishes the worker's original commit and resets it away.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';

// A reflog file that cannot be read at the moment.
const reflog = vi.hoisted(() => ({ unreadable: false }));
vi.mock('../leader-reflog-file.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../leader-reflog-file.js')>();
  return { ...original, leaderReflogFileId: (...args: Parameters<typeof original.leaderReflogFileId>) => (reflog.unreadable ? 'unknown:0' : original.leaderReflogFileId(...args)) };
});

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, {
  cwd, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' },
}).trim();

function save(cwd: string, files: Record<string, string>, message: string): void {
  for (const [file, text] of Object.entries(files)) writeFileSync(join(cwd, file), text);
  git(cwd, 'add', ...Object.keys(files));
  git(cwd, 'commit', '-qm', message);
}

describe('a recorded rebase whose original commit the leader removed', () => {
  let fixture: GitFixture | undefined;
  let active: OrchestratorHandle | undefined;

  afterEach(async () => {
    try {
      await active?.drainAndStop();
    } finally {
      active = undefined;
      reflog.unreadable = false;
      vi.unstubAllEnvs();
      await fixture?.cleanup();
      fixture = undefined;
    }
  });

  const rows = (['owner', 'worker'] as const).flatMap((starter) => (['the same owner', 'a new owner', 'a new owner that starts after it'] as const)
    .flatMap((next) => (['continue', 'abort'] as const).map((how) => ({ starter, next, how }))));

  async function run(
    { starter, next, how }: (typeof rows)[number], removed: boolean, log: 'present' | 'missing' | 'made later' | 'unreadable' = 'present',
  ): Promise<{ hasWork: boolean; unmerged: string[] }> {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `rebase-evidence-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 2, teamName });
    const { leaderBranch } = fixture;
    const repoRoot = realpathSync(fixture.repoRoot);
    git(repoRoot, 'checkout', '-q', leaderBranch);
    appendFileSync(resolve(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')), '.omc/\n');
    save(repoRoot, { 'shared.txt': 'base line of the file\n' }, 'base');
    const base = fixture.getBranchSha(leaderBranch);
    const [a, b] = [fixture.workers[0]!, fixture.workers[1]!];
    for (const worker of [a, b]) git(worker.worktreePath, 'reset', '-q', '--hard', base);
    save(b.worktreePath, { 'shared.txt': 'line of worker b\n', 'b.txt': 'work of worker b\n' }, 'b');
    const config: OrchestratorConfig = {
      teamName, instanceId: randomUUID(), repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 60_000, drainTimeoutMs: 5_000,
    };
    const open = async (drainTimeoutMs: number): Promise<OrchestratorHandle> => {
      const handle = active = await startMergeOrchestrator({ ...config, drainTimeoutMs });
      await handle.registerWorker(a.name, base);
      await handle.registerWorker(b.name, base);
      return handle;
    };

    if (log === 'missing' || log === 'made later') {
      git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
      rmSync(resolve(repoRoot, git(repoRoot, 'rev-parse', '--git-path', `logs/refs/heads/${leaderBranch}`)));
    }
    reflog.unreadable = log === 'unreadable';
    let handle = await open(next === 'the same owner' ? 5_000 : 0);
    if (starter === 'owner') save(a.worktreePath, { 'shared.txt': 'line of worker a\n' }, 'a');
    else {
      save(repoRoot, { 'shared.txt': 'line of the leader\n' }, 'leader');
      expect(() => git(b.worktreePath, 'rebase', leaderBranch)).toThrow();
    }
    await handle.pollOnce();
    expect(existsSync(resolve(b.worktreePath, git(b.worktreePath, 'rev-parse', '--git-path', 'rebase-merge')))).toBe(true);
    const leader = fixture.getBranchSha(leaderBranch);
    if (next !== 'the same owner') {
      await handle.drainAndStop();
      active = undefined;
    }

    reflog.unreadable = false;
    if (log === 'made later') git(repoRoot, 'config', 'core.logAllRefUpdates', 'true');
    if (removed) {
      git(repoRoot, 'merge', '-q', '--no-ff', '-X', 'ours', '-m', 'publish worker b', b.branch);
      git(repoRoot, 'reset', '-q', '--hard', leader);
      if (log !== 'missing') git(repoRoot, 'reflog', 'expire', '--expire-unreachable=now', `refs/heads/${leaderBranch}`);
    }
    const end = (): void => {
      if (how === 'abort') {
        git(b.worktreePath, 'rebase', '--abort');
        // Otherwise the worker would conflict, and nothing could merge.
        save(repoRoot, { 'shared.txt': 'base line of the file\n' }, 'take the line back');
      } else {
        writeFileSync(join(b.worktreePath, 'shared.txt'), 'line of both\n');
        git(b.worktreePath, 'add', 'shared.txt');
        git(b.worktreePath, 'rebase', '--continue');
      }
    };
    if (next === 'a new owner that starts after it') end();
    if (next !== 'the same owner') handle = await open(5_000);
    if (next !== 'a new owner that starts after it') {
      await handle.pollOnce();
      end();
    }
    for (let i = 0; i < 5; i += 1) await handle.pollOnce();
    const { unmerged } = await handle.drainAndStop();
    active = undefined;
    return {
      hasWork: git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n').includes('b.txt'),
      unmerged: unmerged.map(({ workerName }) => workerName),
    };
  }

  it.each(rows)('does not bring it back: $starter started it, $next saw the $how', async (row) => {
    const { hasWork, unmerged } = await run(row, true);
    expect(hasWork).toBe(false);
    expect(unmerged).toContain(fixture!.workers[1]!.name);
  }, 60_000);

  it.each((['missing', 'made later', 'unreadable'] as const).flatMap((log) => rows.map((row) => ({ ...row, log }))))(
    'does not bring it back with a leader reflog that is $log: $starter started it, $next saw the $how', async ({ log, ...row }) => {
      const { hasWork, unmerged } = await run(row, true, log);
      expect(hasWork).toBe(false);
      expect(unmerged).toContain(fixture!.workers[1]!.name);
    }, 60_000,
  );

  it.each(rows)('merges work that was never published: $starter started it, $next saw the $how', async (row) => {
    expect(await run(row, false)).toEqual({ hasWork: true, unmerged: [] });
  }, 60_000);
});

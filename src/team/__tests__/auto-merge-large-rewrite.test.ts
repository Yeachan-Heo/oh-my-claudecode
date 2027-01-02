import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMergeOrchestrator } from '../merge-orchestrator.js';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';

const SIZE = 1_000;
const LIMIT_MS = 5_000;
const block = (line: (i: number) => string, size = SIZE): string => Array.from({ length: size }, (_, i) => `${line(i)}\n`).join('');

describe('a large rewrite of dropped leader lines', () => {
  let fixture: GitFixture;
  beforeEach(async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    fixture = await createGitFixture({ workerCount: 1 });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fixture.cleanup();
  });

  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  const commit = (cwd: string, lines: string): void => {
    writeFileSync(join(cwd, 'x.ts'), `top();\n${lines}bottom();\n`);
    git(cwd, 'add', 'x.ts');
    git(cwd, 'commit', '-qm', 'Update x.ts');
  };

  const pollRewrite = async (size: number, undone: boolean, ownLine: (i: number) => string, leaderLine = (i: number): string => `const leaderValue${i} = computeLeader(${i});`): Promise<number> => {
    const { repoRoot, leaderBranch } = fixture;
    const worker = fixture.workers[0]!;
    const cwd = worker.worktreePath;
    git(repoRoot, 'checkout', '-q', leaderBranch);
    commit(repoRoot, '');
    git(cwd, 'reset', '-q', '--hard', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await startMergeOrchestrator({
      teamName: fixture.teamName, repoRoot, leaderBranch, cwd: repoRoot, pollIntervalMs: 3_600_000, drainTimeoutMs: 5_000,
    });
    await handle.registerWorker(worker.name, base);
    await handle.pollOnce();
    commit(repoRoot, block(leaderLine, size));
    git(cwd, 'merge', '-q', '--ff-only', leaderBranch);
    commit(cwd, block(ownLine, size));
    if (undone) {
      commit(repoRoot, '');
      git(cwd, 'merge', '-q', '-s', 'ours', '--no-edit', leaderBranch);
    }
    git(repoRoot, 'reset', '-q', '--hard', base);
    const start = performance.now();
    await handle.pollOnce();
    const time = performance.now() - start;
    await handle.drainAndStop();

    expect(git(repoRoot, 'show', `${leaderBranch}:x.ts`)).not.toContain(leaderLine(0));
    return time;
  };

  // Comparing each pair of lines took minutes here. The limit is far above the time that the lookup needs, also on a busy machine.
  it.each([
    ['that the leader dropped', false],
    ['that the leader first removed in another commit', true],
  ])(`does not block the merge loop for a worker that rewrote ${SIZE} lines %s`, async (_name, undone) => {
    expect(await pollRewrite(SIZE, undone, (i) => `export let mine${i} = [${i}, own${i}];`)).toBeLessThan(LIMIT_MS);
  }, 600_000);

  it('does not compare each pair of lines that all call the same function', async () => {
    expect(await pollRewrite(4_000, true, (i) => `const after${i} = computeLeader();`, (i) => `const before${i} = computeLeader();`)).toBeLessThan(LIMIT_MS);
  }, 600_000);

  it('does not scan the common `const` bucket for a large rewrite that keeps the same keywords on both sides', async () => {
    expect(await pollRewrite(4_000, false, (i) => `const mine${i} = [${i}, own${i}];`)).toBeLessThan(LIMIT_MS);
  }, 600_000);
});

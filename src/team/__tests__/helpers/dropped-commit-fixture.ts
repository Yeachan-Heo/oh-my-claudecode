// Shared setup of the tests in which the leader drops commits that a worker still has.
import { afterEach, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../../merge-orchestrator.js';
import { createGitFixture, type GitFixture } from './git-fixture.js';

// Set again before each test. An import of these always reads the current value.
export let fixture: GitFixture;
export let config: OrchestratorConfig;
let active: OrchestratorHandle | undefined;

/** Registers the hooks that create and remove the fixture. Call it once in the `describe` of a test file. */
export function useDroppedCommitFixture(): void {
  beforeEach(async () => {
    process.env.OMC_RUNTIME_V2 = '1';
    fixture = await createGitFixture({ workerCount: 2 });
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
}

/** For a test that has stopped its orchestrator itself. */
export function forgetActive(): void {
  active = undefined;
}

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

export function commit(cwd: string, path: string, content: string): string {
  writeFileSync(join(cwd, path), content);
  git(cwd, 'add', '--', path);
  git(cwd, 'commit', '-m', `Update ${path}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

export const leaderFiles = (): string[] => git(config.repoRoot, 'ls-tree', '--name-only', config.leaderBranch).split('\n');

export async function start(base: string): Promise<OrchestratorHandle> {
  const handle = active = await startMergeOrchestrator(config);
  for (const worker of fixture.workers) await handle.registerWorker(worker.name, base);
  return handle;
}

export async function poll(handle: OrchestratorHandle): Promise<void> {
  for (let i = 0; i < 4; i += 1) await handle.pollOnce();
}

/** The worker has its merged commit, a later leader commit and new work. The leader drops the first two. */
export async function dropAfterMerge() {
  const cwd = fixture.workers[0]!.worktreePath;
  const base = fixture.getBranchSha(config.leaderBranch);
  const handle = await start(base);
  const merged = commit(cwd, 'worker.txt', 'worker work\n');
  await handle.pollOnce();
  const dropped = commit(config.repoRoot, 'leader-own.txt', 'leader own work\n');
  git(cwd, 'merge', '--ff-only', config.leaderBranch);
  await handle.pollOnce();
  commit(cwd, 'newer.txt', 'newer work\n');
  git(config.repoRoot, 'reset', '--hard', base);
  await handle.pollOnce();
  return { cwd, base, handle, merged, dropped };
}

export const mergeLeader = (cwd: string): string => git(cwd, 'merge', '--no-edit', config.leaderBranch);

export const restoredFile = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
export const restoredText = (edit?: string): string => `${restoredFile.map((line, i) => (i === 5 && edit !== undefined ? edit : line)).join('\n')}\n`;

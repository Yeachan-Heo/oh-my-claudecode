import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { leaderHasChangesOf } from '../restored-changes.js';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';
import { createGitFixture, orchestratorEventLogPath, readEventLog, type GitFixture } from './helpers/git-fixture.js';

describe('a leader commit that was dropped together with restored worker work', () => {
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

  function commit(cwd: string, path: string, content: string): string {
    writeFileSync(join(cwd, path), content);
    git(cwd, 'add', '--', path);
    git(cwd, 'commit', '-m', `Update ${path}`);
    return git(cwd, 'rev-parse', 'HEAD');
  }

  const leaderHasFile = (path: string): boolean => (
    spawnSync('git', ['cat-file', '-e', `refs/heads/${config.leaderBranch}:${path}`], { cwd: config.repoRoot }).status === 0
  );

  async function start(): Promise<OrchestratorHandle> {
    active = await startMergeOrchestrator(config);
    return active;
  }

  /** A file with edits at its two ends, far enough apart for Git to merge them separately. */
  const lines = (first: string, last: string): string => [first, 'b', 'c', 'd', 'e', 'f', 'g', 'h', last, ''].join('\n');

  /** The worker has its merged work, a later leader commit and new work; the leader then drops the first two. */
  async function dropBoth(path = 'leader-own.txt', content = 'leader own work\n'): Promise<{ handle: OrchestratorHandle; merged: string; dropped: string; base: string }> {
    const worker = fixture.workers[0];
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const merged = commit(worker.worktreePath, 'worker.txt', 'worker work\n');
    await handle.pollOnce();
    expect(leaderHasFile('worker.txt')).toBe(true);
    const dropped = commit(config.repoRoot, path, content);
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    await handle.pollOnce();
    commit(worker.worktreePath, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();
    expect(leaderHasFile('newer.txt')).toBe(false);
    return { handle, merged, dropped, base };
  }

  it.each([[false], [true]])('stays out when the leader restores only the worker commit (restart: %s)', async (restart) => {
    const { handle: first, merged, base } = await dropBoth();
    let handle = first;
    if (restart) {
      await handle.drainAndStop();
      handle = await start();
      await handle.registerWorker(fixture.workers[0].name, base);
      await handle.pollOnce();
    }
    git(config.repoRoot, 'cherry-pick', merged);
    await handle.pollOnce();
    await handle.pollOnce();

    expect(leaderHasFile('leader-own.txt')).toBe(false);
    expect(leaderHasFile('newer.txt')).toBe(false);
    expect((await handle.drainAndStop()).unmerged).toEqual([{ workerName: fixture.workers[0].name, reason: 'worker-base-unknown' }]);
  });

  it('does not hold the worker when the leader restores both commits', async () => {
    const { handle, merged, dropped } = await dropBoth();
    git(config.repoRoot, 'cherry-pick', merged, dropped);
    await handle.pollOnce();

    expect(leaderHasFile('newer.txt')).toBe(true);
    expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
  });

  it.each([
    ['merges the worker when the leader has the change and an edit of its own', lines('changed', 'leader edit'), undefined],
    ['holds the worker when the leader has only an edit of its own', lines('first', 'leader edit'), 'worker-base-unknown'],
    ['holds the worker when the leader edited the same line differently', lines('other', 'last'), 'merge-conflict'],
  ])('for a dropped change of an existing file, %s', async (_name, leaderText, heldFor) => {
    commit(config.repoRoot, 'data.txt', lines('first', 'last'));
    git(fixture.workers[0].worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const { handle, merged } = await dropBoth('data.txt', lines('changed', 'last'));
    const work = fixture.getBranchSha(fixture.workers[0].branch);
    const events = () => readEventLog(orchestratorEventLogPath(fixture.repoRoot, fixture.teamName));

    git(config.repoRoot, 'cherry-pick', merged);
    commit(config.repoRoot, 'data.txt', leaderText);
    await handle.pollOnce();
    await handle.pollOnce();

    expect(leaderHasFile('newer.txt')).toBe(heldFor === undefined);
    expect(readFileSync(join(config.repoRoot, 'data.txt'), 'utf-8')).toBe(leaderText);
    expect(events().some((event) => event.type === 'merge_attempted' && (event.data as { targetSha?: string } | undefined)?.targetSha === work)).toBe(heldFor === undefined);
    expect((await handle.drainAndStop()).unmerged).toEqual(heldFor ? [{ workerName: fixture.workers[0].name, reason: heldFor }] : []);
  });

  it.each([
    ['worker commit', false], ['leader commit', false], ['worker commit', true], ['leader commit', true],
  ])('merges the worker when the leader restores both commits between polls, the %s first (restart: %s)', async (first, restart) => {
    const { handle: before, merged, dropped, base } = await dropBoth();
    let handle = before;
    const order = first === 'worker commit' ? [merged, dropped] : [dropped, merged];
    git(config.repoRoot, 'cherry-pick', order[0]);
    await handle.pollOnce();
    await handle.pollOnce();
    expect(leaderHasFile('newer.txt')).toBe(false);
    if (restart) {
      await handle.drainAndStop();
      handle = await start();
      await handle.registerWorker(fixture.workers[0].name, base);
      await handle.pollOnce();
      expect(leaderHasFile('newer.txt')).toBe(false);
    }
    git(config.repoRoot, 'cherry-pick', order[1]);
    await handle.pollOnce();

    expect(leaderHasFile('newer.txt')).toBe(true);
    expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
  });

  it.each([[false], [true]])('merges the worker when the leader takes back its original commit and restores the dropped one later (restart: %s)', async (restart) => {
    const { handle: before, merged, dropped, base } = await dropBoth();
    let handle = before;
    git(config.repoRoot, 'merge', '--ff-only', merged);
    await handle.pollOnce();
    expect(leaderHasFile('newer.txt')).toBe(false);
    if (restart) {
      await handle.drainAndStop();
      handle = await start();
      await handle.registerWorker(fixture.workers[0].name, base);
      await handle.pollOnce();
      expect(leaderHasFile('newer.txt')).toBe(false);
    }
    git(config.repoRoot, 'cherry-pick', dropped);
    await handle.pollOnce();

    expect(leaderHasFile('newer.txt')).toBe(true);
    expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
  });

  it('accepts restored text when only the leader changed the executable mode', () => {
    const { repoRoot } = config;
    const base = commit(repoRoot, 'tool.sh', 'first\nsecond\n');
    const dropped = commit(repoRoot, 'tool.sh', 'first\nchanged\n');
    git(repoRoot, 'reset', '--hard', base);
    git(repoRoot, 'update-index', '--chmod=+x', 'tool.sh');
    git(repoRoot, 'commit', '-m', 'Make the tool executable');
    git(repoRoot, 'reset', '--hard');
    const executable = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'cherry-pick', dropped);
    const restored = git(repoRoot, 'rev-parse', 'HEAD');

    expect(leaderHasChangesOf(repoRoot, dropped, [base], executable)).toBe(false);
    expect(leaderHasChangesOf(repoRoot, dropped, [base], restored)).toBe(true);
  });

  it.each([[true, true], [false, false]])('compares a restored executable mode apart from the text (mode restored: %s)', (restored, expected) => {
    const { repoRoot } = config;
    const base = commit(repoRoot, 'tool.sh', 'first\nsecond\nthird\nfourth\n');
    git(repoRoot, 'update-index', '--chmod=+x', 'tool.sh');
    git(repoRoot, 'commit', '-m', 'Make the tool executable');
    const dropped = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'reset', '--hard', base);
    commit(repoRoot, 'tool.sh', 'first\nsecond\nthird\nleader edit\n');
    if (restored) {
      git(repoRoot, 'update-index', '--chmod=+x', 'tool.sh');
      git(repoRoot, 'commit', '-m', 'Make the tool executable again');
    }
    const leader = git(repoRoot, 'rev-parse', 'HEAD');

    expect(leaderHasChangesOf(repoRoot, dropped, [base], leader)).toBe(expected);
  });

  it('releases the worker after a restart between restoring the worker and leader commits', async () => {
    const { handle: first, merged, dropped, base } = await dropBoth();
    git(config.repoRoot, 'cherry-pick', merged);
    await first.pollOnce();
    await first.pollOnce();
    expect(leaderHasFile('newer.txt')).toBe(false);
    await first.drainAndStop();

    const handle = await start();
    await handle.registerWorker(fixture.workers[0].name, base);
    await handle.pollOnce();
    expect(leaderHasFile('newer.txt')).toBe(false);
    git(config.repoRoot, 'cherry-pick', dropped);
    await handle.pollOnce();

    expect(leaderHasFile('newer.txt')).toBe(true);
    expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
  });

  it('merges the worker when the leader restores a dropped executable mode and edits the file text', async () => {
    const worker = fixture.workers[0];
    commit(config.repoRoot, 'data.txt', lines('first', 'last'));
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const merged = commit(worker.worktreePath, 'worker.txt', 'worker work\n');
    await handle.pollOnce();
    expect(leaderHasFile('worker.txt')).toBe(true);
    git(config.repoRoot, 'update-index', '--chmod=+x', 'data.txt');
    git(config.repoRoot, 'commit', '-m', 'Make data.txt executable');
    git(worker.worktreePath, 'merge', '--ff-only', config.leaderBranch);
    await handle.pollOnce();
    commit(worker.worktreePath, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();
    expect(leaderHasFile('newer.txt')).toBe(false);

    git(config.repoRoot, 'cherry-pick', merged);
    writeFileSync(join(config.repoRoot, 'data.txt'), lines('changed', 'leader edit'));
    git(config.repoRoot, 'add', 'data.txt');
    git(config.repoRoot, 'update-index', '--chmod=+x', 'data.txt');
    git(config.repoRoot, 'commit', '-m', 'Restore executable mode and edit data');
    await handle.pollOnce();
    await handle.pollOnce();

    expect(leaderHasFile('newer.txt')).toBe(true);
    expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
  });
});

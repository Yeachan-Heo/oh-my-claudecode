import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';

const LINES = ['dropped work alpha', 'dropped work bravo', 'dropped work charlie', 'dropped work delta'];
const text = (lines: string[]): string => `${lines.join('\n')}\n`;

describe('dropped leader work that the worker edited', () => {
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

  // carries: the worker takes the dropped commit and squashes it with reset --soft. pollFirst: it is held before it edits.
  it.each([
    { name: 'not edited', carries: true, pollFirst: true, expectMerged: false, edit: (): void => {} },
    { name: 'one line added at the end', carries: true, pollFirst: true, expectMerged: false, edit: (d: string): void => writeFileSync(join(d, 'removed.txt'), text([...LINES, 'worker line'])) },
    { name: 'one line added at the end, no poll before', carries: true, pollFirst: false, expectMerged: false, edit: (d: string): void => writeFileSync(join(d, 'removed.txt'), text([...LINES, 'worker line'])) },
    { name: 'one line added at the start', carries: true, pollFirst: true, expectMerged: false, edit: (d: string): void => writeFileSync(join(d, 'removed.txt'), text(['worker line', ...LINES])) },
    { name: 'one line changed', carries: true, pollFirst: true, expectMerged: false, edit: (d: string): void => writeFileSync(join(d, 'removed.txt'), text([LINES[0]!, 'worker line', LINES[2]!, LINES[3]!])) },
    { name: 'one of two files taken out', carries: true, pollFirst: true, expectMerged: false, edit: (d: string): void => rmSync(join(d, 'removed-2.txt')) },
    { name: 'moved to another file', carries: true, pollFirst: true, expectMerged: false, edit: (d: string): void => { rmSync(join(d, 'removed.txt')); rmSync(join(d, 'removed-2.txt')); writeFileSync(join(d, 'moved.txt'), text([...LINES, 'worker line'])); } },
    { name: 'line added to the changed part of an old file', carries: true, pollFirst: true, expectMerged: false, old: true, edit: (d: string): void => writeFileSync(join(d, 'old.txt'), `${readFileSync(join(d, 'old.txt'), 'utf-8')}worker line\n`) },
    { name: 'control: all of it taken out', carries: true, pollFirst: true, expectMerged: true, edit: (d: string): void => { rmSync(join(d, 'removed.txt')); rmSync(join(d, 'removed-2.txt')); } },
    { name: 'control: never had it, own file at the same path', carries: false, pollFirst: false, expectMerged: true, edit: (d: string): void => writeFileSync(join(d, 'removed.txt'), 'something of its own\n') },
    { name: 'control: never had it, other file shares one line', carries: false, pollFirst: false, expectMerged: true, edit: (d: string): void => writeFileSync(join(d, 'other.txt'), text(['own start', LINES[1]!, 'own end'])) },
  ])('$name', async ({ carries, pollFirst, expectMerged, edit, ...rest }) => {
    const old = 'old' in rest;
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0]!;
    const wt = worker.worktreePath;
    writeFileSync(join(repoRoot, 'old.txt'), 'old line\n');
    commit(repoRoot);
    git(wt, 'merge', '-q', '--ff-only', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = active = await startMergeOrchestrator(config);
    await handle.registerWorker(worker.name, base);
    if (old) writeFileSync(join(repoRoot, 'old.txt'), text(['old line', ...LINES]));
    else {
      writeFileSync(join(repoRoot, 'removed.txt'), text(LINES));
      writeFileSync(join(repoRoot, 'removed-2.txt'), 'second dropped file, with a line of its own\n');
    }
    commit(repoRoot);
    writeFileSync(join(wt, 'worker.txt'), 'worker work\n');
    commit(wt);
    if (carries) {
      git(wt, 'rebase', '-q', leaderBranch);
      git(wt, 'reset', '-q', '--soft', base);
      git(wt, 'commit', '-qm', 'squashed');
    }
    git(repoRoot, 'reset', '-q', '--hard', base);
    if (pollFirst) await handle.pollOnce();
    edit(wt);
    writeFileSync(join(wt, 'last.txt'), 'last\n');
    commit(wt);
    for (let i = 0; i < 4; i += 1) await handle.pollOnce();
    const back = spawnSync('git', ['grep', '-l', '-e', 'dropped work', '-e', 'second dropped', leaderBranch, '--', '.', ':!other.txt'], { cwd: repoRoot, encoding: 'utf-8' });
    const files = git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n');
    const { unmerged } = await handle.drainAndStop();
    expect(files.includes('last.txt')).toBe(expectMerged);
    expect(back.stdout).toBe('');
    expect(unmerged).toHaveLength(expectMerged ? 0 : 1);
  }, 60_000);

  // The reflogs of both branches expire while the worker is held.
  it.each([
    { name: 'edited before the poll', editFirst: true, restart: false, takeOut: false },
    { name: 'edited before the poll, restart', editFirst: true, restart: true, takeOut: false },
    { name: 'edited after the reflogs expired', editFirst: false, restart: false, takeOut: false },
    { name: 'edited after the reflogs expired, restart', editFirst: false, restart: true, takeOut: false },
    { name: 'control: taken out later', editFirst: true, restart: true, takeOut: true },
  ])('without reflogs: $name', async ({ editFirst, restart, takeOut }) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0]!;
    const wt = worker.worktreePath;
    const base = fixture.getBranchSha(leaderBranch);
    let handle = active = await startMergeOrchestrator(config);
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, 'removed.txt'), text(LINES));
    commit(repoRoot);
    git(wt, 'reset', '-q', '--hard', leaderBranch);
    git(wt, 'reset', '-q', '--soft', base);
    git(wt, 'commit', '-qm', 'squashed');
    const edit = (): void => {
      writeFileSync(join(wt, 'removed.txt'), text([LINES[0]!, 'worker line', LINES[2]!, LINES[3]!]));
      commit(wt);
    };
    if (editFirst) edit();
    git(repoRoot, 'reset', '-q', '--hard', base);
    await handle.pollOnce();
    const carried = (): string => git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/omc/team-merge/').split('\n').filter((ref) => ref.includes('/carried/')).join();
    expect(carried()).toContain(`/carried/${worker.branch}/`);

    if (restart) await handle.drainAndStop({ handOff: true });
    git(repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    if (restart) {
      handle = active = await startMergeOrchestrator(config);
      await handle.registerWorker(worker.name, base);
    }
    if (!editFirst) edit();
    if (takeOut) rmSync(join(wt, 'removed.txt'));
    writeFileSync(join(wt, 'last.txt'), 'last\n');
    commit(wt);
    for (let i = 0; i < 4; i += 1) await handle.pollOnce();
    const files = git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n');
    const records = carried();
    const { unmerged } = await handle.drainAndStop();
    expect(files).not.toContain('removed.txt');
    expect(files.includes('last.txt')).toBe(takeOut);
    expect(records === '').toBe(takeOut);
    expect(unmerged).toHaveLength(takeOut ? 0 : 1);
  }, 60_000);

  // Both independent dropped histories are recorded, so the hold outlives the reflogs after one edited heading is removed.
  it('keeps a worker that retains the edited heading of one of two independent dropped histories after the reflogs expire', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0]!;
    const wt = worker.worktreePath;
    const body = (heading?: string): string => `${['first line of the file', ...(heading ? [heading] : []), 'last line of the file', ''].join('\n')}`;
    const mergeKeeping = (path: string, kept: string): void => {
      spawnSync('git', ['merge', '--no-commit', '--no-ff', leaderBranch], { cwd: wt });
      writeFileSync(join(wt, path), kept);
      git(wt, 'add', '-A', '--', '*.txt');
      git(wt, 'commit', '-m', 'Merge the leader');
    };
    writeFileSync(join(repoRoot, 'a.txt'), body());
    writeFileSync(join(repoRoot, 'b.txt'), body());
    commit(repoRoot);
    git(wt, 'reset', '-q', '--hard', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    let handle = active = await startMergeOrchestrator(config);
    await handle.registerWorker(worker.name, base);

    writeFileSync(join(repoRoot, 'a.txt'), body('# Fast A'));
    commit(repoRoot);
    git(wt, 'merge', '-q', '--ff-only', leaderBranch);
    writeFileSync(join(repoRoot, 'a.txt'), body());
    commit(repoRoot);
    const aTip = fixture.getBranchSha(leaderBranch);
    writeFileSync(join(wt, 'a.txt'), body('# Slow A'));
    commit(wt);
    mergeKeeping('a.txt', body('# Slow A'));
    git(repoRoot, 'reset', '-q', '--hard', base);

    writeFileSync(join(repoRoot, 'b.txt'), body('# Fast B'));
    commit(repoRoot);
    git(wt, 'merge', '-q', '--no-edit', leaderBranch);
    writeFileSync(join(repoRoot, 'b.txt'), body());
    commit(repoRoot);
    const bTip = fixture.getBranchSha(leaderBranch);
    writeFileSync(join(wt, 'b.txt'), body('# Slow B'));
    commit(wt);
    mergeKeeping('b.txt', body('# Slow B'));
    writeFileSync(join(wt, 'worker.txt'), 'worker work\n');
    commit(wt);
    git(repoRoot, 'reset', '-q', '--hard', base);

    for (let i = 0; i < 4; i += 1) await handle.pollOnce();
    const dropped = (): string[] => git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/omc/team-merge/')
      .split('\n').filter((ref) => ref.includes('/dropped/'));
    expect(dropped()).toEqual(expect.arrayContaining([
      expect.stringMatching(new RegExp(`/dropped/${aTip}$`)), expect.stringMatching(new RegExp(`/dropped/${bTip}$`)),
    ]));
    await handle.drainAndStop({ handOff: true });
    const recorded = dropped().map((ref) => ref.slice(ref.lastIndexOf('/') + 1));
    const removeB = recorded.includes(bTip) || !recorded.includes(aTip);
    const remainingPath = removeB ? 'a.txt' : 'b.txt';
    writeFileSync(join(wt, removeB ? 'b.txt' : 'a.txt'), body());
    commit(wt);
    git(repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    handle = active = await startMergeOrchestrator(config);
    await handle.registerWorker(worker.name, base);
    for (let i = 0; i < 4; i += 1) await handle.pollOnce();

    const files = git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n');
    const remaining = git(repoRoot, 'show', `${leaderBranch}:${remainingPath}`);
    const { unmerged } = await handle.drainAndStop();
    expect(remaining).toBe(body().trim());
    expect(files).not.toContain('worker.txt');
    expect(unmerged).toHaveLength(1);
  }, 60_000);

  // Registered only after the leader dropped the commit. `undone`: the leader had removed the work in another commit first.
  it.each([
    { name: 'kept the work', undone: false, restored: false },
    { name: 'kept an edited copy of undone work', undone: true, restored: false },
    { name: 'control: the leader has the work again', undone: false, restored: true },
  ])('without the leader reflog, registered after the drop: $name', async ({ undone, restored }) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0]!;
    const wt = worker.worktreePath;
    const base = fixture.getBranchSha(leaderBranch);
    writeFileSync(join(repoRoot, 'removed.txt'), text(LINES));
    commit(repoRoot);
    const dropped = fixture.getBranchSha(leaderBranch);
    git(wt, 'merge', '-q', '--ff-only', leaderBranch);
    if (undone) {
      git(wt, 'mv', 'removed.txt', 'kept.txt');
      git(wt, 'commit', '-qm', 'rename');
      git(repoRoot, 'rm', '-q', 'removed.txt');
      git(repoRoot, 'commit', '-qm', 'undo');
      git(wt, 'merge', '-q', '-s', 'ours', '--no-edit', leaderBranch);
    }
    writeFileSync(join(wt, 'worker.txt'), 'worker work\n');
    commit(wt);
    git(repoRoot, 'reset', '-q', '--hard', base);
    const handle = active = await startMergeOrchestrator(config);
    await handle.registerWorker(worker.name, base);
    await handle.pollOnce();
    git(repoRoot, 'reflog', 'expire', '--expire=all', `refs/heads/${leaderBranch}`, 'HEAD');
    if (restored) git(repoRoot, 'cherry-pick', dropped);
    writeFileSync(join(wt, 'last.txt'), 'last\n');
    commit(wt);
    for (let i = 0; i < 4; i += 1) await handle.pollOnce();
    const files = git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n');
    const { unmerged } = await handle.drainAndStop();
    expect(files.includes('last.txt')).toBe(restored);
    expect(files).not.toContain('kept.txt');
    expect(unmerged).toHaveLength(restored ? 0 : 1);
  }, 60_000);
});

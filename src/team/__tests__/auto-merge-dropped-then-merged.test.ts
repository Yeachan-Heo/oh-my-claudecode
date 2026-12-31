// The leader drops commits that a worker still has. The worker must not bring them back, also after it merged the leader
// again, but a worker that took them out itself must not stay held.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';
import { createGitFixture, orchestratorEventLogPath, readEventLog, type GitFixture } from './helpers/git-fixture.js';

describe('dropped leader commits that a worker still has', () => {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let active: OrchestratorHandle | undefined;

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

  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

  function commit(cwd: string, path: string, content: string): string {
    writeFileSync(join(cwd, path), content);
    git(cwd, 'add', '--', path);
    git(cwd, 'commit', '-m', `Update ${path}`);
    return git(cwd, 'rev-parse', 'HEAD');
  }

  const leaderFiles = (): string[] => git(config.repoRoot, 'ls-tree', '--name-only', config.leaderBranch).split('\n');

  async function start(base: string): Promise<OrchestratorHandle> {
    const handle = active = await startMergeOrchestrator(config);
    for (const worker of fixture.workers) await handle.registerWorker(worker.name, base);
    return handle;
  }

  async function poll(handle: OrchestratorHandle): Promise<void> {
    for (let i = 0; i < 4; i += 1) await handle.pollOnce();
  }

  /** The worker has its merged commit, a later leader commit and new work. The leader drops the first two. */
  async function dropAfterMerge() {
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

  const mergeLeader = (cwd: string): string => git(cwd, 'merge', '--no-edit', config.leaderBranch);

  it.each([
    ['merges the leader before a poll', 'before', false],
    ['merges the leader after a poll', 'after', false],
    ['merges the leader before the owner restarts', 'before', true],
  ])('keeps the dropped commit out when the worker commit is restored and the worker %s', async (_name, merge, restart) => {
    const { cwd, base, handle: first, merged } = await dropAfterMerge();
    let handle = first;
    git(config.repoRoot, 'cherry-pick', merged);
    if (merge === 'after') await handle.pollOnce();
    mergeLeader(cwd);
    if (restart) {
      await handle.drainAndStop();
      handle = await start(base);
    }
    await poll(handle);

    expect(leaderFiles()).not.toContain('leader-own.txt');
    expect(leaderFiles()).not.toContain('newer.txt');
    const reported = readEventLog(orchestratorEventLogPath(fixture.repoRoot, fixture.teamName));
    expect(reported.some((event) => event.type === 'worker_base_rewritten' || event.type === 'worker_withdrawn')).toBe(true);
    expect((await handle.drainAndStop()).unmerged).toEqual([{ workerName: fixture.workers[0]!.name, reason: 'worker-base-unknown' }]);
  });

  it.each([
    ['the leader restores both commits', true, undefined, true],
    ['the worker reverts the dropped commit', false, undefined, true],
    ['the worker reverts the dropped commit but keeps its line in another file', false, 'leader own work\n', false],
  ])('after the worker merges the leader and %s, merges it only if nothing comes back', async (_name, both, moved, expected) => {
    const { cwd, handle, merged, dropped } = await dropAfterMerge();
    git(config.repoRoot, 'cherry-pick', merged, ...(both ? [dropped] : []));
    mergeLeader(cwd);
    if (!both) git(cwd, 'revert', '--no-edit', dropped);
    if (moved) commit(cwd, 'moved.txt', moved);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(leaderFiles().includes('leader-own.txt')).toBe(both);
    expect(leaderFiles()).not.toContain('moved.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('merges a worker that took over the edited form in which the leader restored a commit', async () => {
    const { cwd, handle, merged, dropped } = await dropAfterMerge();
    git(config.repoRoot, 'cherry-pick', merged, dropped);
    commit(config.repoRoot, 'leader-own.txt', 'edited by the leader\n');
    git(cwd, 'merge', '--no-edit', '-X', 'theirs', config.leaderBranch);
    await poll(handle);

    expect(leaderFiles()).toContain('newer.txt');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:leader-own.txt`)).toBe('edited by the leader');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['copied the text to another file', 'copy', 'none', false, false],
    ['copied the text to another file, after a restart', 'copy', 'none', true, false],
    ['did not copy the text', 'plain', 'none', false, true],
    ['copied the text, when the leader takes both commits again', 'copy', 'both', false, true],
  ])('when the leader drops a commit together with its own removal of it, handles a worker that %s', async (_name, work, restored, restart, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    let handle = await start(base);
    const added = commit(config.repoRoot, 'leader-own.txt', 'withdrawn leader text\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', work === 'copy' ? 'withdrawn leader text\n' : 'newer work\n');
    git(config.repoRoot, 'rm', '-q', 'leader-own.txt');
    git(config.repoRoot, 'commit', '-m', 'Remove leader-own.txt');
    const removed = git(config.repoRoot, 'rev-parse', 'HEAD');
    mergeLeader(cwd);
    git(config.repoRoot, 'reset', '--hard', base);
    if (restored === 'both') git(config.repoRoot, 'cherry-pick', '-x', added, removed);
    if (restart) {
      await handle.drainAndStop();
      handle = await start(base);
    }
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(leaderFiles()).not.toContain('leader-own.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('merges a worker with similar lines when the leader squashed two commits that edit the same line', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'tool.ts', 'export function tool() {\n  const first = 1;\n  return undefined;\n}\n');
    commit(config.repoRoot, 'tool.ts', 'export function tool() {\n  const second = 2;\n  return undefined;\n}\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', 'export function other() {\n  return undefined;\n}\n');
    git(config.repoRoot, 'reset', '--soft', base);
    git(config.repoRoot, 'commit', '-m', 'Squash both commits');
    await poll(handle);

    expect(leaderFiles()).toContain('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['the new value', '200', false, true],
    ['the new value, after a restart', '200', true, true],
    ['the dropped value', '100', false, false],
  ])('when the leader amends a line and the worker resolves the conflict to %s, merges it only if nothing comes back', async (_name, value, restart, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (limit: string, own = 'const last = 18;'): string => (
      [`const limit = ${limit};`, ...Array.from({ length: 16 }, (_, i) => `const line${i} = ${i};`), own, ''].join('\n')
    );
    commit(config.repoRoot, 'x.ts', body('1'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    let handle = await start(base);
    await handle.pollOnce();
    commit(config.repoRoot, 'x.ts', body('100'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body('100', 'const own = true;'));
    writeFileSync(join(config.repoRoot, 'x.ts'), body('200'));
    git(config.repoRoot, 'commit', '--amend', '-am', 'Amend x.ts');
    expect(() => mergeLeader(cwd)).toThrow();
    writeFileSync(join(cwd, 'x.ts'), body(value, 'const own = true;'));
    git(cwd, 'commit', '--no-edit', '-a');
    if (restart) {
      await handle.drainAndStop();
      handle = await start(base);
    }
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body('200', expected ? 'const own = true;' : undefined).trim());
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['edits the line next to the amended one before the merge', 'before', '200', false, true],
    ['edits the line next to the amended one before the merge, and restarts', 'before', '200', true, true],
    ['edits the line next to the amended one after the merge', 'after', '200', false, true],
    ['edits the line next to the amended one but keeps the dropped value', 'before', '100', false, false],
    ['edits the line next to the amended one but keeps a short dropped line', 'short', '200', false, false],
    ['edits the file that the amend added', 'added', '200', false, true],
    ['edits the file that the amend added but keeps the dropped value', 'added', '100', false, false],
    ['edits the file that the amend added and the line next to the amended one', 'both', '200', false, true],
    ['deletes the file that the amend added', 'delete', '200', false, true],
    ['renames the file and keeps the dropped value', 'rename', '100', false, false],
  ])('after the leader amended a commit, handles a worker that merges it and %s', async (_name, how, value, restart, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (limit: string, next = lines[0]!, ...more: string[]): string => (
      `${[`const limit = ${limit};`, ...more, next, ...lines.slice(1)].join('\n')}\n`
    );
    const extra = `${lines.map((line) => line.replace('line', 'extra')).join('\n')}\n`;
    const own = 'const own = true;';
    const short = how === 'short' ? ['x = 5;'] : [];
    commit(config.repoRoot, 'x.ts', body('1'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    let handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('100', undefined, ...short));
    mergeLeader(cwd);
    commit(cwd, 'newer.txt', 'newer work\n');
    if (how === 'before' || how === 'short') commit(cwd, 'x.ts', body('100', own, ...short));
    writeFileSync(join(config.repoRoot, 'x.ts'), body('200'));
    writeFileSync(join(config.repoRoot, 'extra.ts'), extra);
    git(config.repoRoot, 'add', '-A', '.');
    git(config.repoRoot, 'commit', '--amend', '--no-edit');
    const amended = body('200');
    expect(spawnSync('git', ['merge', '--no-edit', config.leaderBranch], { cwd }).status).not.toBe(0);
    writeFileSync(join(cwd, 'x.ts'), body(value, how === 'before' || how === 'short' ? own : undefined, ...short));
    git(cwd, 'commit', '--no-edit', '-a');
    if (how === 'after' || how === 'both') commit(cwd, 'x.ts', body(value, own));
    if (how === 'added' || how === 'both') commit(cwd, 'extra.ts', extra.replace('extra6 = 6', 'extra6 = 66'));
    if (how === 'delete') git(cwd, 'rm', '-q', 'extra.ts');
    if (how === 'rename') git(cwd, 'mv', 'x.ts', 'z.ts');
    if (how === 'delete' || how === 'rename') git(cwd, 'commit', '-m', 'Change files');
    if (restart) {
      await handle.drainAndStop();
      handle = await start(base);
    }
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    const edits = expected && ['before', 'after', 'both'].includes(how);
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe((edits ? body('200', own) : amended).trim());
    expect(leaderFiles().includes('extra.ts')).toBe(how !== 'delete');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['keeps the removal', 'ours', undefined, false, false],
    ['keeps the removal, after a restart', 'ours', undefined, true, false],
    ['keeps the removal and edits the line next to it', 'edit', undefined, false, false],
    ['keeps the removal and edits the line next to it, while another file has the same line', 'edit', 'copy', false, false],
    ['keeps the removal and edits the line next to it, after it removed and restored the line itself', 'edit', 'restored', false, false],
    ['keeps the removal, edits the line next to it and squashes', 'edit', 'squash', false, false],
    ['keeps the removal, edits the line next to it and squashes, after a restart', 'edit', 'squash', true, false],
    ['keeps the removal, edits the line next to it and rebases', 'edit', 'rebase', false, false],
    ['takes the line back and squashes', 'take', 'squash', false, true],
    ['keeps the removal but takes out another dropped commit', 'ours', 'extra', false, false],
    ['takes the line back', 'take', undefined, false, true],
    ['takes the line back and takes out another dropped commit', 'take', 'extra', false, true],
  ])('when the leader drops its removal of a line together with the commit that restored it, handles a worker that %s', async (_name, resolve, extra, restart, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (...without: number[]): string => `${lines.filter((_, i) => !without.includes(i)).join('\n')}\n`;
    if (extra === 'copy') commit(config.repoRoot, 'copy.ts', body());
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    let handle = await start(base);
    const edited = body(5).replace('line6 = 6', 'line6 = 66');
    if (extra === 'restored') {
      // Without this commit, the next two could get the same SHAs as the leader's.
      commit(cwd, 'own.txt', 'own work\n');
      commit(cwd, 'x.ts', body(5));
      commit(cwd, 'x.ts', body());
    }
    commit(config.repoRoot, 'x.ts', body(5));
    mergeLeader(cwd);
    if (extra === 'rebase') commit(cwd, 'x.ts', edited);
    commit(cwd, 'newer.txt', 'newer work\n');
    commit(config.repoRoot, 'x.ts', body());
    const other = extra === 'extra' ? commit(config.repoRoot, 'extra.txt', 'another dropped commit\n') : undefined;
    if (extra === 'rebase') {
      expect(spawnSync('git', ['rebase', config.leaderBranch], { cwd }).status).not.toBe(0);
      writeFileSync(join(cwd, 'x.ts'), edited);
      git(cwd, 'add', 'x.ts');
      git(cwd, '-c', 'core.editor=true', 'rebase', '--continue');
    } else {
      git(cwd, 'merge', '--no-edit', '--no-commit', config.leaderBranch);
      if (resolve !== 'take') writeFileSync(join(cwd, 'x.ts'), resolve === 'edit' ? edited : body(5));
      git(cwd, 'commit', '--no-edit', '-a');
    }
    if (extra === 'squash') {
      git(cwd, 'reset', '--soft', config.leaderBranch);
      git(cwd, 'commit', '-m', 'Squash the work');
    }
    if (other) git(cwd, 'revert', '--no-edit', other);
    git(config.repoRoot, 'reset', '--hard', base);
    if (restart) {
      await handle.drainAndStop();
      handle = await start(base);
    }
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body().trim());
    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(leaderFiles()).not.toContain('extra.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('releases a worker that deleted another copy of a line, where the leader dropped a removal made below a third copy', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const copy = 'const duplicate = 1;';
    const body = ({ extra = false, first = true, second = true } = {}): string => `${[
      ...(extra ? [copy] : []),
      ...Array.from({ length: 8 }, (_, i) => `const above${i} = ${i};`),
      ...(first ? [copy] : []),
      ...Array.from({ length: 8 }, (_, i) => `const between${i} = ${i};`),
      ...(second ? [copy] : []),
      ...Array.from({ length: 8 }, (_, i) => `const below${i} = ${i};`),
    ].join('\n')}\n`;
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body({ extra: true }));
    commit(config.repoRoot, 'x.ts', body({ extra: true, first: false }));
    commit(config.repoRoot, 'x.ts', body({ extra: true }));
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body({ second: false }));
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).toContain('newer.txt');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body({ second: false }).trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it('releases a worker after the leader dropped a submodule update and its restoration', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const point = (sha: string): void => {
      git(config.repoRoot, 'update-index', '--add', '--cacheinfo', `160000,${sha},module`);
      git(config.repoRoot, 'commit', '-m', 'Move the submodule');
    };
    point('1'.repeat(40));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    point('2'.repeat(40));
    point('1'.repeat(40));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).toContain('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it('releases a worker after the leader dropped a submodule update and its restoration, when the worker renamed it', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const point = (sha: string): void => {
      git(config.repoRoot, 'update-index', '--add', '--cacheinfo', `160000,${sha},module`);
      git(config.repoRoot, 'commit', '-m', 'Move the submodule');
    };
    point('1'.repeat(40));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    point('2'.repeat(40));
    point('1'.repeat(40));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},module2`);
    git(cwd, 'update-index', '--force-remove', 'module');
    git(cwd, 'commit', '-m', 'Rename the submodule');
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).toContain('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['a common line', 'const a = 1;', '  return null;', 'const b = 2;', 'function other() {\n  return null;\n}\n'],
    ['a blank line', 'text: |', '', '  second', 'plain\n'],
  ])('holds a worker that kept %s the leader added and removed, next to its own edit', async (_name, above, line, below, other) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (...lines: string[]): string => `top\n${lines.join('\n')}\nbottom\n`;
    commit(config.repoRoot, 'other.ts', other);
    commit(config.repoRoot, 'x.ts', body(above, below));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body(above, line, below));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'x.ts', body(above, below));
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    commit(cwd, 'x.ts', body(above, line, `${below} edited`));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body(above, below).trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([{ workerName: fixture.workers[0]!.name, reason: 'worker-base-unknown' }]);
  });

  it('holds a worker that kept a blank line the leader added with another line, next to its own edit', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (...lines: string[]): string => `top\n${lines.join('\n')}\nbottom\n`;
    commit(config.repoRoot, 'x.ts', body('text: |', '  second'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('text: |', '', '    withdrawn: true', '  second'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'x.ts', body('text: |', '  second'));
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    commit(cwd, 'x.ts', body('text: |', '', '  second edited'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body('text: |', '  second').trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([{ workerName: fixture.workers[0]!.name, reason: 'worker-base-unknown' }]);
  });

  it('releases a worker that wrote the same blank line itself', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (...lines: string[]): string => `top\n${lines.join('\n')}\nbottom\n`;
    commit(config.repoRoot, 'x.ts', body('one', 'two'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('one', '', 'two'));
    commit(config.repoRoot, 'x.ts', body('one', 'two'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body('one', '', 'two edited'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body('one', '', 'two edited').trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it('holds a worker that kept only the blank line the leader added with another line and then removed', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (...lines: string[]): string => `top\n${lines.join('\n')}\nbottom\n`;
    commit(config.repoRoot, 'other.ts', 'plain\n');
    commit(config.repoRoot, 'x.ts', body('text: |', '  second'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('text: |', '', '  first', '  second'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'x.ts', body('text: |', '  second'));
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    commit(cwd, 'x.ts', body('text: |', '', '  second edited'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body('text: |', '  second').trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([{ workerName: fixture.workers[0]!.name, reason: 'worker-base-unknown' }]);
  });

  it('releases a worker that deleted another copy of a line after the leader dropped its removal and restoration', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const duplicate = 'const duplicate = 1;';
    const body = (first = true, second = true): string => `${[
      'const line0 = 0;',
      ...(first ? [duplicate] : []),
      ...Array.from({ length: 8 }, (_, i) => `const line${i + 1} = ${i + 1};`),
      ...(second ? [duplicate] : []),
      ...Array.from({ length: 8 }, (_, i) => `const line${i + 9} = ${i + 9};`),
    ].join('\n')}\n`;
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body(false, true));
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body(true, false));
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).toContain('newer.txt');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body(true, false).trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it('holds a worker that kept an edited line in a renamed file the leader added and then dropped', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (limit?: number): string => `${[
      ...(limit === undefined ? [] : [`const limit = ${limit};`]),
      ...lines,
    ].join('\n')}\n`;
    commit(config.repoRoot, 'other.txt', 'base\n');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', body(100));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'mv', 'config.js', 'renamed.js');
    commit(cwd, 'renamed.js', body(250));
    git(config.repoRoot, 'rm', '-q', 'config.js');
    git(config.repoRoot, 'commit', '-m', 'Remove config');
    expect(spawnSync('git', ['merge', '--no-edit', config.leaderBranch], { cwd }).status).not.toBe(0);
    writeFileSync(join(cwd, 'renamed.js'), body(250));
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '--no-edit');
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('newer.txt');
    expect(leaderFiles()).not.toContain('renamed.js');
    expect(leaderFiles()).not.toContain('config.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it('holds a worker that kept an edited copy of a line the leader added and then dropped', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (limit?: number): string => `${[
      ...(limit === undefined ? [] : [`const limit = ${limit};`]),
      ...lines,
    ].join('\n')}\n`;
    commit(config.repoRoot, 'config.js', body());
    commit(config.repoRoot, 'other.txt', 'base\n');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', body(100));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    writeFileSync(join(cwd, 'copy.js'), body(100));
    git(cwd, 'add', '--', 'copy.js');
    git(cwd, 'commit', '-m', 'Copy the config');
    commit(cwd, 'copy.js', body(250));
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('copy.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it('merges a worker that removed another identical line when the leader dropped a removal and its restore', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (missing: number[] = []): string => [
      'function one() {', '  return;', '}', 'function two() {', '  return;', '}',
    ].filter((_, index) => !missing.includes(index)).join('\n') + '\n';
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body([1]));
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    commit(cwd, 'x.ts', body([4]));
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).toContain('newer.txt');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body([4]).trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it('releases a worker that deleted the same line in another file after the leader dropped its removal and restoration', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'a.txt', 'shared text\n');
    commit(config.repoRoot, 'b.txt', 'shared text\n');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'a.txt', '');
    commit(config.repoRoot, 'a.txt', 'shared text\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'b.txt', '');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:a.txt`)).toBe('shared text');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:b.txt`)).toBe('');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it('releases a worker that deleted the same line elsewhere in the file after the leader dropped its removal and restoration', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (one: string[], two: string[]): string => (
      ['one() {', ...one, '}', ...Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`), 'two() {', ...two, '}', ''].join('\n')
    );
    commit(config.repoRoot, 'x.ts', body(['return;'], ['return;']));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body([], ['return;']));
    commit(config.repoRoot, 'x.ts', body(['return;'], ['return;']));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body(['return;'], []));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body(['return;'], []).trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  const restoredFile = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
  const restoredText = (edit?: string): string => `${restoredFile.map((line, i) => (i === 5 && edit !== undefined ? edit : line)).join('\n')}\n`;

  it.each([
    ['renamed the restored file', 'moved.ts', restoredText(), true],
    ['renamed and edited the restored file', 'moved.ts', restoredText('const line5 = 50;'), true],
    ['edited the restored file', 'x.ts', restoredText('const line5 = 50;'), true],
    ['removed a line of the restored file', 'x.ts', restoredText(''), true],
    ['deleted the restored file', undefined, '', false],
  ])('when the leader drops the deletion of a file and its restoration, handles a worker that %s', async (_name, target, mine, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    git(config.repoRoot, 'rm', '-q', 'x.ts');
    git(config.repoRoot, 'commit', '-m', 'Delete x');
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (target === undefined) git(cwd, 'rm', '-q', 'x.ts');
    else {
      if (target !== 'x.ts') git(cwd, 'mv', 'x.ts', target);
      writeFileSync(join(cwd, target), mine);
      git(cwd, 'add', '--', target);
    }
    git(cwd, 'commit', '-m', 'Change x');
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(leaderFiles().includes('x.ts')).toBe(!expected || target === 'x.ts');
    if (expected) expect(git(config.repoRoot, 'show', `${config.leaderBranch}:${target}`)).toBe(mine.trim());
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('holds a worker that renamed a dropped file in a merge commit and edited it later', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', 'const limit = 100;\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'rm', '-q', 'config.js');
    git(config.repoRoot, 'commit', '-m', 'Remove config');
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    writeFileSync(join(cwd, 'renamed.js'), 'const limit = 100;\n');
    git(cwd, 'add', 'renamed.js');
    git(cwd, 'commit', '-m', 'Merge the leader and keep the config');
    commit(cwd, 'renamed.js', `const limit = 250;\n${Array.from({ length: 12 }, (_, i) => `own work ${i}`).join('\n')}\n`);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('newer.txt');
    expect(leaderFiles()).not.toContain('renamed.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it.each([
    ['kept an edited form of the dropped binary file', '\0\u0001\u0002\u0003', '\0\u0001\u0002\u0004', false],
    ['kept an edited form of a dropped file without words', '=====\n', '======\n', false],
    ['has its own text in a file of that name', '\0\u0001\u0002\u0003', 'own notes\n', true],
  ])('when the leader drops a file together with its removal, handles a worker that %s', async (_name, dropped, mine, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'asset.bin', dropped);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'rm', '-q', 'asset.bin');
    git(config.repoRoot, 'commit', '-m', 'Remove the asset');
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    writeFileSync(join(cwd, 'asset.bin'), mine);
    git(cwd, 'add', 'asset.bin');
    git(cwd, 'commit', '-m', 'Merge the leader');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(leaderFiles().includes('asset.bin')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.skipIf(process.platform === 'win32').each([
    ['kept an edited link the leader added and removed', 'lib/v2', false],
    ['kept the link the leader added and removed', 'lib/v1', false],
  ])('when the leader drops a symlink together with its removal, handles a worker that %s', async (_name, target, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    const blob = (content: string): string => execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: config.repoRoot, input: content, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    git(config.repoRoot, 'update-index', '--add', '--cacheinfo', `120000,${blob('lib/v1')},current`);
    git(config.repoRoot, 'commit', '-m', 'Add the link');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'update-index', '--force-remove', 'current');
    git(config.repoRoot, 'commit', '-m', 'Remove the link');
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    git(cwd, 'update-index', '--force-remove', 'current');
    git(cwd, 'update-index', '--add', '--cacheinfo', `120000,${blob(target)},current`);
    git(cwd, 'commit', '-m', 'Merge the leader');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(leaderFiles().includes('current')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['copied the restored link', false, 'lib/v1', true],
    ['renamed the restored link', true, 'lib/v1', true],
    ['copied the link and gave the copy another target', false, 'lib/v3', false],
    ['renamed the link and gave it another target', true, 'lib/v3', false],
  ] as Array<[string, boolean, string, boolean]>)('when the leader changed a symlink and restored it, handles a worker that %s', async (_name, renames, target, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const link = (repo: string, path: string, to: string): void => {
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: to, encoding: 'utf-8', stdio: 'pipe' }).trim();
      git(repo, 'update-index', '--add', '--cacheinfo', `120000,${blob},${path}`);
      git(repo, 'commit', '-m', `Point ${path} to ${to}`);
      git(repo, 'reset', '--hard');
    };
    link(config.repoRoot, 'current', 'lib/v1');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    link(config.repoRoot, 'current', 'lib/v2');
    link(config.repoRoot, 'current', 'lib/v1');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (renames) {
      git(cwd, 'mv', 'current', 'other');
      git(cwd, 'commit', '-m', 'Rename the link');
    } else link(cwd, 'other', 'lib/v1');
    if (target !== 'lib/v1') link(cwd, 'other', target);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('other')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('holds a worker that kept the rename of a dropped commit which the leader had undone', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    for (const [from, to] of [['x.ts', 'dropped.ts'], ['dropped.ts', 'x.ts']]) {
      git(config.repoRoot, 'mv', from!, to!);
      git(config.repoRoot, 'commit', '-m', `Rename ${from}`);
    }
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'mv', 'x.ts', 'dropped.ts');
    git(cwd, 'commit', '-m', 'Keep the rename');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('dropped.ts');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it.each([
    ['keeps an edited form of the dropped line in the renamed file', 250, 1, false],
    ['keeps an edited form there and edits the file it made again', 250, 2, false],
    ['has the restored line in both files', 1, 1, true],
    ['keeps an edited form there and renamed the file it made again', 250, 1, false, 'q.ts'],
    ['has the restored line in both files, the second one renamed as well', 1, 1, true, 'q.ts'],
  ] as Array<[string, number, number, boolean, string?]>)('handles a worker that renamed a file, made the old path again, and %s', async (_name, renamed, again, expected, movedTo) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (limit: number, last = 'last'): string => [
      `const limit = ${limit};`, ...Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`), `const end = '${last}';`, '',
    ].join('\n');
    commit(config.repoRoot, 'x.ts', body(1));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body(100));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'mv', 'x.ts', 'z.ts');
    commit(cwd, 'z.ts', body(renamed, 'mine'));
    commit(config.repoRoot, 'x.ts', body(1));
    git(cwd, 'merge', '--no-edit', '-X', 'ours', config.leaderBranch);
    commit(cwd, 'z.ts', body(renamed, 'mine again'));
    commit(cwd, 'x.ts', body(1, again === 1 ? 'last' : 'edited'));
    if (movedTo) {
      git(cwd, 'mv', 'x.ts', movedTo);
      git(cwd, 'commit', '-m', 'Rename the new file');
    }
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('z.ts')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('holds a worker that renamed a dropped file and edited its line', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', 'const limit = 100;\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'mv', 'config.js', 'renamed.js');
    git(cwd, 'commit', '-m', 'Rename');
    commit(cwd, 'renamed.js', 'const limit = 250;\n');
    git(config.repoRoot, 'rm', '-q', 'config.js');
    git(config.repoRoot, 'commit', '-m', 'Delete');
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('renamed.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it.each(['copied a dropped file', 'renamed a dropped file and copied it'])('holds a worker that %s and edited the line in the copy', async (how) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (limit?: number): string => `${[...(limit === undefined ? [] : [`const limit = ${limit};`]), ...lines].join('\n')}\n`;
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', body(100));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (how.startsWith('renamed')) {
      git(cwd, 'mv', 'config.js', 'moved.js');
      git(cwd, 'commit', '-m', 'Move config');
    }
    writeFileSync(join(cwd, 'copied.js'), body(100));
    git(cwd, 'add', '--', 'copied.js');
    git(cwd, 'commit', '-m', 'Copy config');
    commit(cwd, 'copied.js', body(250));
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('newer.txt');
    expect(leaderFiles()).not.toContain('copied.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it('releases a worker that copied a file after it took the removal of the dropped line', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (...first: string[]): string => `${[...first, ...lines].join('\n')}\n`;
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', body('const limit = 100;'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'copied.js', body('import { join } from "node:path";'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).toContain('copied.js');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['renamed the file', 'const line3 = 3;', true],
    ['renamed the file and keeps an edited form of the change', 'const line3 = 33;', false],
    ['deleted the file', undefined, true],
  ] as Array<[string, string | undefined, boolean]>)('when the leader drops a change together with its undo, handles a worker that %s', async (_name, line, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (third: string): string => `${Array.from({ length: 12 }, (_, i) => (i === 3 ? third : `const line${i} = ${i};`)).join('\n')}\n`;
    commit(config.repoRoot, 'x.ts', body('const line3 = 3;'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('const line3 = 30;'));
    commit(config.repoRoot, 'x.ts', body('const line3 = 3;'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (line === undefined) git(cwd, 'rm', '-q', 'x.ts');
    else {
      git(cwd, 'mv', 'x.ts', 'y.ts');
      writeFileSync(join(cwd, 'y.ts'), body(line));
    }
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-m', 'Own work');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('x.ts')).toBe(!expected);
    expect(leaderFiles().includes('y.ts')).toBe(expected && line !== undefined);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['keeps the removal and edits the replaced line', 'merge', false],
    ['keeps the removal of a short line only', 'short', false],
    ['keeps the removal and adds the line to a new file', 'elsewhere', false],
    ['takes the lines back and later removes them itself, which looks the same after a squash', 'own', false],
    ['takes the lines back', 'taken', true],
  ])('when the leader drops a commit that removed and replaced lines together with its undo, handles a worker that %s', async (_name, how, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => (i === 5 ? 'x = 5;' : `const line${i} = ${i};`));
    const body = (without: number[] = [], six = '6'): string => `${lines.map((line, i) => (i === 6 ? `const line6 = ${six};` : line))
      .filter((_, i) => !without.includes(i)).join('\n')}\n`;
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body([4, 5], '60'));
    mergeLeader(cwd);
    commit(cwd, 'newer.txt', 'newer work\n');
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'merge', '--no-edit', '--no-commit', config.leaderBranch);
    const kept = { merge: body([4, 5], '66'), elsewhere: body([4, 5], '66'), short: body([5], '66'), own: body(), taken: body() }[how]!;
    writeFileSync(join(cwd, 'x.ts'), kept);
    if (how === 'elsewhere') writeFileSync(join(cwd, 'y.ts'), 'const line4 = 4;\nx = 5;\n');
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '--no-edit');
    if (how === 'own') commit(cwd, 'x.ts', body([4, 5], '66'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body().trim());
    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  describe.each([false, true])('after the leader added a line and reset, with a restart: %s', (restart) => {
    it.each([
      ['edits the line', 'edit', 'none', false],
      ['edits the line and squashes onto the dropped commit', 'edit', 'squash', false],
      ['edits the line and merges newer leader work', 'edit', 'later', false],
      ['edits the line, deletes the one before it and merges newer leader work', 'edit-before', 'later', false],
      ['edits the line, deletes the one after it and merges newer leader work', 'edit-after', 'later', false],
      ['takes the line out', 'out', 'none', true],
      ['takes the line out and merges newer leader work', 'out', 'later', true],
    ])('handles a worker that %s', async (_name, how, then, expected) => {
      const cwd = fixture.workers[0]!.worktreePath;
      const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
      const body = (added: string[] = [], without?: number): string => (
        `${lines.flatMap((line, i) => [...(i === 5 ? added : []), ...(i === without ? [] : [line])]).join('\n')}\n`
      );
      const mine = how === 'out' ? body() : body(['const limit = 250; // worker'], { 'edit-before': 4, 'edit-after': 5 }[how]);
      commit(config.repoRoot, 'x.ts', body());
      git(cwd, 'reset', '--hard', config.leaderBranch);
      const base = fixture.getBranchSha(config.leaderBranch);
      let handle = await start(base);
      const dropped = commit(config.repoRoot, 'x.ts', body(['const limit = 100;']));
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      commit(cwd, 'newer.txt', 'newer work\n');
      commit(cwd, 'x.ts', mine);
      if (then === 'squash') {
        git(cwd, 'reset', '--soft', dropped);
        git(cwd, 'commit', '-m', 'Squash the work');
      }
      git(config.repoRoot, 'reset', '--hard', base);
      if (then === 'later') {
        commit(config.repoRoot, 'later.txt', 'later\n');
        if (spawnSync('git', ['merge', '--no-edit', config.leaderBranch], { cwd }).status !== 0) {
          writeFileSync(join(cwd, 'x.ts'), mine);
          git(cwd, 'commit', '--no-edit', '-a');
        }
      }
      if (restart) {
        await handle.drainAndStop();
        handle = await start(base);
      }
      await poll(handle);

      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body().trim());
      expect(leaderFiles().includes('newer.txt')).toBe(expected);
      expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    });
  });

  describe.each([false, true])('after the leader added a line, the worker edited it and the leader removed it again, with a restart: %s', (restart) => {
    it.each([
      ['keeps the edited line', false],
      ['takes the line out', true],
    ])('handles a worker that %s', async (_name, expected) => {
      const cwd = fixture.workers[0]!.worktreePath;
      const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
      const body = (added: string[] = []): string => (
        `${lines.flatMap((line, i) => [...(i === 5 ? added : []), line]).join('\n')}\n`
      );
      const edited = body(['const limit = 250;']);
      commit(config.repoRoot, 'x.ts', body());
      git(cwd, 'reset', '--hard', config.leaderBranch);
      const base = fixture.getBranchSha(config.leaderBranch);
      let handle = await start(base);
      commit(config.repoRoot, 'x.ts', body(['const limit = 100;']));
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      if (!expected) commit(cwd, 'x.ts', edited);
      commit(config.repoRoot, 'x.ts', body());
      if (spawnSync('git', ['merge', '--no-edit', config.leaderBranch], { cwd }).status !== 0) {
        writeFileSync(join(cwd, 'x.ts'), edited);
        git(cwd, 'commit', '--no-edit', '-a');
      }
      commit(cwd, 'worker.txt', 'worker work\n');
      git(config.repoRoot, 'reset', '--hard', base);
      if (restart) {
        await handle.drainAndStop();
        handle = await start(base);
      }
      await poll(handle);

      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body().trim());
      expect(leaderFiles().includes('worker.txt')).toBe(expected);
      expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    });
  });

  it.each([
    ['and the amend adds a file', true, false],
    ['and the worker edits the line after it', false, true],
    ['and the amend adds a file and the worker edits the line after it', true, true],
    ['and neither happens', false, false],
  ])('merges a worker with a `}` in its own file when the leader amends a function %s', async (_name, added, near) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (value?: string, edited?: number): string => `${[
      ...(value ? ['function limit() {', `  return ${value};`, '}'] : []),
      ...lines.map((line, i) => (i === edited ? 'const own = true;' : line)),
    ].join('\n')}\n`;
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('100'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body('100', near ? 0 : 9));
    commit(cwd, 'newer.txt', 'function mine() {\n  ownWork();\n}\n');
    writeFileSync(join(config.repoRoot, 'x.ts'), body('200'));
    if (added) writeFileSync(join(config.repoRoot, 'added.ts'), 'added();\n');
    git(config.repoRoot, 'add', '-A', '.');
    git(config.repoRoot, 'commit', '--amend', '--no-edit');
    expect(spawnSync('git', ['merge', '--no-edit', config.leaderBranch], { cwd }).status).not.toBe(0);
    const mine = body('200', near ? 0 : 9);
    writeFileSync(join(cwd, 'x.ts'), mine);
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '--no-edit');
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(mine.trim());
    expect(leaderFiles()).toContain('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['has a new function where the dropped one was', ['function mine() {', '  work();', '  return null;', '}'], true],
    ['keeps an edited form of the dropped function', ['function draft() {', '  const draftLimit = 6;', '}'], false],
    ['keeps one line of the dropped function', ['  const draftLimit = 5;'], false],
    ['has one line of the dropped function in another file', [], false, 'const draftLimit = 5;\n'],
    ['has a line of its own in another file', [], true, 'return null;\n'],
  ] as Array<[string, string[], boolean, string?]>)('when the leader amends a function away, handles a worker that %s', async (_name, own, expected, moved) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (limit: number, ...tail: string[]): string => (
      [`const limit = ${limit};`, ...Array.from({ length: 9 }, (_, i) => `const line${i} = ${i};`), ...tail, ''].join('\n')
    );
    commit(config.repoRoot, 'common.ts', 'function common() {\n  return null;\n}\n');
    commit(config.repoRoot, 'x.ts', body(1));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const handle = await start(fixture.getBranchSha(config.leaderBranch));
    commit(config.repoRoot, 'x.ts', body(3, 'function draft() {', '  const draftLimit = 5;', '  return null;', '}'));
    mergeLeader(cwd);
    commit(cwd, 'x.ts', body(3, ...own));
    if (moved) commit(cwd, 'moved.ts', moved);
    writeFileSync(join(config.repoRoot, 'x.ts'), body(2));
    git(config.repoRoot, 'commit', '--amend', '--no-edit', '-a');
    expect(() => git(cwd, 'merge', '--no-edit', config.leaderBranch)).toThrow();
    writeFileSync(join(cwd, 'x.ts'), body(2, ...own));
    git(cwd, 'commit', '--no-edit', '-a');
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe((expected ? body(2, ...own) : body(2)).trim());
    expect(leaderFiles().includes('moved.ts')).toBe(expected && moved !== undefined);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    active = undefined;
  });

  describe.each([false, true])('with another dropped commit that the worker reverted: %s', (extra) => {
    it.each([
      ['keeps an edited form of an added line', 'added', false, false],
      ['keeps an edited form of an added line and squashes its work', 'added', true, false],
      ['keeps the removal of a blank line and edits the next line', 'blank', false, false],
      ['keeps an edited form of a replaced line', 'replaced', false, false],
      ['takes the line out and edits a line far from it', 'none', false, true],
      ['takes a replaced line back and edits the next line', 'next', false, true],
      ['has a new function where the dropped one was', 'function', false, true],
    ])('when the leader drops a change together with its undo, handles a worker that %s', async (_name, how, squash, expected) => {
      const cwd = fixture.workers[0]!.worktreePath;
      const lines = Array.from({ length: 12 }, (_, i) => (i === 5 ? '' : `const line${i} = ${i};`));
      const body = (edits: Record<number, string[]> = {}): string => `${lines.flatMap((line, i) => edits[i] ?? [line]).join('\n')}\n`;
      const [dropped, mine] = ({
        added: [body({ 3: ['const limit = 100;', lines[3]!] }), body({ 3: ['const limit = 250;', lines[3]!] })],
        blank: [body({ 5: [] }), body({ 5: [], 6: ['const line6 = 60;'] })],
        replaced: [body({ 3: ['const line3 = 30;'] }), body({ 3: ['const line3 = 33;'] })],
        none: [body({ 3: ['const limit = 100;', lines[3]!] }), body({ 9: ['const line9 = 90;'] })],
        function: [
          body({ 11: [lines[11]!, 'function draft() {', '  const draftLimit = 5;', '  return null;', '}'] }),
          body({ 11: [lines[11]!, 'function mine() {', '  work();', '  return null;', '}'] }),
        ],
        next: [body({ 3: ['const line3 = 30;'] }), body({ 4: ['const line4 = 40;'] })],
      } as Record<string, [string, string]>)[how]!;
      commit(config.repoRoot, 'common.ts', 'function common() {\n  return null;\n}\n');
      commit(config.repoRoot, 'x.ts', body());
      git(cwd, 'reset', '--hard', config.leaderBranch);
      const base = fixture.getBranchSha(config.leaderBranch);
      const handle = await start(base);
      commit(config.repoRoot, 'x.ts', dropped);
      mergeLeader(cwd);
      commit(cwd, 'newer.txt', 'newer work\n');
      commit(config.repoRoot, 'x.ts', body());
      const other = extra ? commit(config.repoRoot, 'extra.txt', 'another dropped commit\n') : undefined;
      git(cwd, 'merge', '--no-edit', '--no-commit', config.leaderBranch);
      writeFileSync(join(cwd, 'x.ts'), mine);
      git(cwd, 'commit', '--no-edit', '-a');
      if (squash) {
        git(cwd, 'reset', '--soft', config.leaderBranch);
        git(cwd, 'commit', '-m', 'Squash the work');
      }
      if (other) git(cwd, 'revert', '--no-edit', other);
      git(config.repoRoot, 'reset', '--hard', base);
      await poll(handle);

      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe((expected ? mine : body()).trim());
      expect(leaderFiles().includes('newer.txt')).toBe(expected);
      expect(leaderFiles()).not.toContain('extra.txt');
      expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    });
  });

  it.each([
    ['keeps one line of the block', [1], false, false],
    ['keeps one short line of the block', [2], false, false],
    ['keeps one line of the block and squashes its work', [1], true, false],
    ['keeps no line of the block and edits another line', [], false, true],
    ['keeps no line of the block and adds a function with the same `}`', 'function', false, true],
    ['keeps no line of the block, edits another line and squashes its work', [], true, true],
  ])('when the leader drops a commit that added a block together with its undo, handles a worker that %s', async (_name, kept, squash, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const block = ['function block() {', 'const block1 = 1;', 'y = 2;', '}'];
    const body = (added: string[] = [], last = 'const line11 = 11;'): string => (
      `${[...Array.from({ length: 11 }, (_, i) => (i === 5 ? [`const line${i} = ${i};`, ...added] : [`const line${i} = ${i};`])).flat(), last].join('\n')}\n`
    );
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body(block));
    mergeLeader(cwd);
    commit(cwd, 'newer.txt', 'newer work\n');
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'merge', '--no-edit', '--no-commit', config.leaderBranch);
    const mine = kept === 'function' ? body([], 'function own() {\n  ownWork();\n}')
      : body(block.filter((_, i) => (kept as number[]).includes(i)), 'const line11 = 110;');
    writeFileSync(join(cwd, 'x.ts'), mine);
    git(cwd, 'commit', '--no-edit', '-a');
    if (squash) {
      git(cwd, 'reset', '--soft', config.leaderBranch);
      git(cwd, 'commit', '-m', 'Squash the work');
    }
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe((expected ? mine : body()).trim());
    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['reverted the dropped work', false, true, false, false, undefined, true],
    ['reverted the dropped work, after a restart', false, true, false, true, undefined, true],
    ['did not revert the dropped work', false, false, false, false, undefined, false],
    ['reverted the work but not the leader commit', true, true, false, false, undefined, false],
    ['reverted the work and the leader commit', true, true, true, false, undefined, true],
    ['reverted the work but keeps its line in another file', false, true, false, false, 'sender work\n', false],
  ])('with an old leader merge commit, handles a worker that %s', async (_name, leaderOwn, revertWork, revertOwn, restart, moved, expected) => {
    const [sender, receiver] = fixture.workers;
    const cwd = receiver!.worktreePath;
    const first = fixture.getBranchSha(config.leaderBranch);
    let handle = await start(first);
    const base = commit(config.repoRoot, 'leader-base.txt', 'stays\n');
    const work = commit(sender!.worktreePath, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    expect(git(config.repoRoot, 'rev-list', '--parents', '-n', '1', config.leaderBranch).split(' ')).toHaveLength(3);
    const own = leaderOwn ? commit(config.repoRoot, 'leader-own.txt', 'leader own work\n') : undefined;
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    await handle.pollOnce();
    git(config.repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();
    if (own && revertOwn) git(cwd, 'revert', '--no-edit', own);
    if (revertWork) git(cwd, 'revert', '--no-edit', work);
    if (moved) commit(cwd, 'moved.txt', moved);
    commit(cwd, 'receiver.txt', 'own work\n');
    if (restart) {
      await handle.drainAndStop();
      handle = await start(first);
    }
    await poll(handle);

    expect(leaderFiles().includes('receiver.txt')).toBe(expected);
    expect(leaderFiles()).not.toContain('sender.txt');
    expect(leaderFiles()).not.toContain('leader-own.txt');
    expect(leaderFiles()).not.toContain('moved.txt');
    const { unmerged } = await handle.drainAndStop();
    expect(unmerged.some(({ workerName }) => workerName === receiver!.name)).toBe(!expected);
  });
});

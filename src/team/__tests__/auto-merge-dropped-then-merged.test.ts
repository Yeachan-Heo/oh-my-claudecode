// The leader drops commits that a worker still has. The worker must not bring them back, also after it merged the leader
// again, but a worker that took them out itself must not stay held.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, dropAfterMerge, fixture, git, leaderFiles, mergeLeader, poll, restoredText, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';
import { orchestratorEventLogPath, readEventLog } from './helpers/git-fixture.js';

describe('dropped leader commits that a worker still has', () => {
  useDroppedCommitFixture();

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

  it.each(['return undefined;', 'return process.cwd();'])('merges a worker that also has `%s` when the leader squashed two commits that edit the same line', async (line) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'tool.ts', `export function tool() {\n  const first = 1;\n  ${line}\n}\n`);
    commit(config.repoRoot, 'tool.ts', `export function tool() {\n  const second = 2;\n  ${line}\n}\n`);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', `export function other() {\n  ${line}\n}\n`);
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

  it('holds a worker that kept a common line the leader added with a discarded setting and then removed, next to its own edit', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (...lines: string[]): string => `top\n${lines.join('\n')}\nbottom\n`;
    commit(config.repoRoot, 'other.ts', 'function other() {\n  return null;\n}\n');
    commit(config.repoRoot, 'x.ts', body('text: |', '  second'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('text: |', '  return null;', '  withdrawn: true', '  second'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'x.ts', body('text: |', '  second'));
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    commit(cwd, 'x.ts', body('text: |', '  return null;', '  second edited'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body('text: |', '  second').trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([{ workerName: fixture.workers[0]!.name, reason: 'worker-base-unknown' }]);
  });

  it.each([
    ['holds a worker that changed the spaces of', '    ', false],
    ['releases a worker that has its own empty line instead of', '', true],
  ])('%s a dropped line of only spaces, next to its own edit', async (_name, own, released) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (...lines: string[]): string => `top\n${lines.join('\n')}\nbottom\n`;
    commit(config.repoRoot, 'x.yml', body('text: |', '  second'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.yml', body('text: |', '  ', '  second'));
    if (!released) git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'x.yml', body('text: |', '  second'));
    git(cwd, 'merge', ...(released ? ['--ff-only'] : ['--no-commit', '--no-ff']), config.leaderBranch);
    commit(cwd, 'x.yml', body('text: |', own, '  second edited'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    const merged = released ? body('text: |', own, '  second edited') : body('text: |', '  second');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.yml`)).toBe(merged.trim());
    expect((await handle.drainAndStop()).unmerged).toEqual(released ? [] : [{ workerName: fixture.workers[0]!.name, reason: 'worker-base-unknown' }]);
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

  it('releases a worker that wrote a blank line itself, where it has another one of the dropped commit in another file', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (...lines: string[]): string => `top\n${lines.join('\n')}\nbottom\n`;
    commit(config.repoRoot, 'x.ts', body('one', 'two'));
    commit(config.repoRoot, 'y.ts', body('one', 'two'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    writeFileSync(join(config.repoRoot, 'x.ts'), body('one', '', 'two'));
    writeFileSync(join(config.repoRoot, 'y.ts'), body('one', '', 'two'));
    git(config.repoRoot, 'commit', '-am', 'Add blank lines');
    commit(config.repoRoot, 'x.ts', body('one', 'two'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body('one', '', 'two edited'));
    git(config.repoRoot, 'reset', '--hard', base);
    commit(config.repoRoot, 'y.ts', body('one', '', 'two'));
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body('one', '', 'two edited').trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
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

  it('releases a worker that puts its own separator where the leader added and removed another', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (...lines: string[]): string => `top\n${lines.join('\n')}\nbottom\n`;
    commit(config.repoRoot, 'x.ts', body('middle'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('========', 'middle'));
    commit(config.repoRoot, 'x.ts', body('middle'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body('--------', 'middle'));
    git(config.repoRoot, 'reset', '--hard', base);
    commit(config.repoRoot, 'leader-own.txt', 'unrelated leader work\n');
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    await poll(handle);

    expect(leaderFiles()).toContain('leader-own.txt');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body('--------', 'middle').trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['adds a file', 'leader-only.txt', 'leader only work\n', false],
    ['edits a file of the leader', 'shared.ts', restoredText('const edited = true;'), false],
    ['adds nothing', undefined, '', true],
  ])('when the leader drops its own merge of a worker that %s, and restores the worker commit, merges the squashed worker only without that', async (_name, path, content, expected) => {
    const worker = fixture.workers[0]!;
    const cwd = worker.worktreePath;
    commit(config.repoRoot, 'shared.ts', restoredText());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    const own = commit(cwd, 'worker.txt', 'worker work\n');
    git(config.repoRoot, 'merge', '--no-ff', '--no-commit', own);
    if (path) {
      writeFileSync(join(config.repoRoot, path), content);
      git(config.repoRoot, 'add', '--', path);
    }
    git(config.repoRoot, 'commit', '-m', 'Merge the worker by hand');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    writeFileSync(join(cwd, 'newer.txt'), 'newer work\n');
    git(cwd, 'add', '--', 'newer.txt');
    git(cwd, 'reset', '--soft', base);
    git(cwd, 'commit', '-m', 'Squash all work');
    git(config.repoRoot, 'reset', '--hard', base);
    git(config.repoRoot, 'cherry-pick', own);
    await poll(handle);

    expect(leaderFiles()).not.toContain('leader-only.txt');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:shared.ts`)).toBe(restoredText().trim());
    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });
});

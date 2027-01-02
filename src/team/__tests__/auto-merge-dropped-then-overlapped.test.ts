// The leader drops a line and its removal, and has another line in the same place when the worker changes it.
import { describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mergedTipRef } from '../merge-tip-refs.js';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const body = (...lines: string[]): string => `first line of the file\n${lines.map((line) => `${line}\n`).join('')}last line of the file\n`;

describe('a dropped line in the place of another leader line', () => {
  useDroppedCommitFixture();

  /**
   * The leader makes `before` into `dropped`, undoes it, and is reset to where it began; then it commits `newer`, if that is given.
   * The worker has the change, commits each of `edits`, merges the undo and the new leader and resolves both to `kept`, then commits `later`.
   */
  async function run({ before, dropped, newer, edits = [], kept, later }: {
    before: string; dropped: string; newer?: string; edits?: string[]; kept: string; later: string[];
  }): Promise<string> {
    const cwd = fixture.workers[0]!.worktreePath;
    const merge = (): void => {
      try {
        git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
      } catch {
        // A conflict: the worker resolves it below.
      }
      writeFileSync(join(cwd, 'x.txt'), kept);
      git(cwd, 'add', '-A', '.');
      git(cwd, 'commit', '--allow-empty', '-m', 'Merge the leader');
    };
    commit(config.repoRoot, 'x.txt', before);
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.txt', dropped);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    for (const edit of edits) commit(cwd, 'x.txt', edit);
    commit(config.repoRoot, 'x.txt', before);
    if (edits.length > 0) merge();
    else git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(config.repoRoot, 'reset', '--hard', base);
    if (newer !== undefined) {
      commit(config.repoRoot, 'x.txt', newer);
      merge();
    }
    for (const text of later) commit(cwd, 'x.txt', text);
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    return merged ? 'merged' : 'held';
  }

  it.each([
    ['a setting that the leader added anew', {
      before: body(), dropped: body('timeout: 100'), newer: body('timeout: 200'), kept: body('timeout: 200'), later: [body('timeout: 250')],
    }],
    ['a heading that the leader added anew', {
      before: body(), dropped: body('# Fast mode'), newer: body('# Safe mode'), kept: body('# Safe mode'), later: [body('# Slow mode')],
    }],
    ['a new setting that it removed', {
      before: body(), dropped: body('timeout: 100'), newer: body('timeout: 200'), kept: body('timeout: 200'), later: [body()],
    }],
  ])('releases a worker that took the removal and then changed %s', async (_name, steps) => {
    expect(await run(steps)).toBe('merged');
  });

  it.each([
    ['edited the dropped setting and kept it in the place of the new one', {
      before: body(), dropped: body('timeout: 100'), newer: body('timeout: 200'), edits: [body('timeout: 150')], kept: body('timeout: 150'), later: [],
    }],
    ['edited the changed setting and kept it', {
      before: body('timeout: 200'), dropped: body('timeout: 100'), edits: [body('timeout: 150')], kept: body('timeout: 150'), later: [],
    }],
    ['took one of two changed settings back and edited the other one', {
      before: body('timeout: 200', 'retries: 2'), dropped: body('timeout: 100', 'retries: 1'), edits: [body('timeout: 100', 'retries: 5')],
      kept: body('timeout: 200', 'retries: 5'), later: [body('timeout: 250', 'retries: 5')],
    }],
    ['never had the leader line again, and replaced the dropped one in two steps', {
      before: body('enableSafe();'), dropped: body('enableFast();'), edits: [body()], kept: body(), later: [body('a text of its own')],
    }],
    ['never had one of two equal leader lines again', {
      before: body('}', 'a', '}'), dropped: body('}', 'a', 'enableFast();'), edits: [body('}', 'a')], kept: body('}', 'a'), later: [body('}', 'a', 'a text of its own')],
    }],
  ])('holds a worker that %s', async (_name, steps) => {
    expect(await run(steps)).toBe('held');
  });

  it('records the evidence of a held worker later when Git first refused it', async () => {
    const { repoRoot, leaderBranch } = config;
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start(base);
    const dropped = commit(repoRoot, 'removed.txt', 'dropped work alpha\ndropped work bravo\n');
    git(cwd, 'merge', '--ff-only', leaderBranch);
    commit(cwd, 'worker.txt', 'worker work\n');
    git(repoRoot, 'reset', '--hard', base);
    const lock = join(repoRoot, '.git', `${mergedTipRef(config.cwd, config.teamName, `dropped/${dropped}`)}.lock`);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, '');
    await handle.pollOnce();
    const evidence = (): string => git(repoRoot, 'for-each-ref', '--format=%(refname)', '--points-at', dropped, 'refs/omc/team-merge/');
    expect(evidence()).not.toContain('/carried/');
    rmSync(lock);
    await poll(handle);
    expect(evidence()).toContain('/carried/');

    git(repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    expect(leaderFiles()).not.toContain('removed.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it.each([
    ['holds a worker that has edited lines of two dropped histories and takes out the first one', ['a.txt'], false],
    ['holds a worker that has edited lines of two dropped histories and takes out the second one', ['b.txt'], false],
    ['releases a worker that takes out the edited lines of both dropped histories', ['a.txt', 'b.txt'], true],
  ])('%s after the reflogs expired', async (_name, takenOut, released) => {
    const { repoRoot, leaderBranch } = config;
    const cwd = fixture.workers[0]!.worktreePath;
    for (const file of ['a.txt', 'b.txt']) commit(repoRoot, file, body());
    git(cwd, 'reset', '--hard', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start(base);
    for (const [file, heading] of [['a.txt', '# Fast mode'], ['b.txt', '# Quick start']] as const) {
      commit(repoRoot, file, body(heading));
      git(cwd, 'merge', '--no-edit', leaderBranch);
      commit(cwd, file, body(`${heading} of the worker`));
      commit(repoRoot, file, body());
      try {
        git(cwd, 'merge', '--no-commit', '--no-ff', leaderBranch);
      } catch {
        // A conflict: the worker keeps its edited heading.
      }
      writeFileSync(join(cwd, file), body(`${heading} of the worker`));
      git(cwd, 'add', '-A', '.');
      git(cwd, 'commit', '--allow-empty', '-m', 'Merge the leader');
      git(repoRoot, 'reset', '--hard', base);
    }
    await poll(handle);
    git(repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    for (const file of takenOut) commit(cwd, file, body());
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    expect(leaderFiles().includes('newer.txt')).toBe(released);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(released ? 0 : 1);
  });
});

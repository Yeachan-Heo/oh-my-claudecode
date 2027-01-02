// A worker is held because it kept a part of a dropped leader change. The leader then renames the file, and the worker squashes its work.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const CALLS = ['openFirst();', 'openSecond();', 'openThird();'];
interface State { calls: string[]; isExecutable?: boolean }
const KINDS: Record<string, { out: State; dropped: State; kept: State }> = {
  'a part of a removal': { out: { calls: CALLS }, dropped: { calls: [] }, kept: { calls: CALLS.slice(1) } },
  'an edited new call': { out: { calls: [] }, dropped: { calls: ['enableFast();'] }, kept: { calls: ['enableSlow();'] } },
  'the executable bit': { out: { calls: CALLS }, dropped: { calls: CALLS, isExecutable: true }, kept: { calls: CALLS, isExecutable: true } },
  // Merging the dropped commit again would add its call, so only the mode shows that the worker kept a part.
  'the executable bit without the new call': { out: { calls: [] }, dropped: { calls: ['enableFast();'], isExecutable: true }, kept: { calls: [], isExecutable: true } },
};
const textOf = ({ calls }: State): string => `${[
  ...Array.from({ length: 12 }, (_, i) => `export const before${i} = ${i};`), ...calls, ...Array.from({ length: 12 }, (_, i) => `export const after${i} = ${i};`),
].join('\n')}\n`;
const ROWS = Object.keys(KINDS).flatMap((kind) => (['below the rename', 'on top of the rename', 'on top of the rename, with a new file at the old path'] as const)
  .flatMap((where) => ([['kept', 'held'], ['out', 'merged']] as const).map(([state, result]) => [kind, where, state, result] as const)));

describe('a worker that kept a part of a dropped change to a file that the leader then renamed', () => {
  useDroppedCommitFixture();

  it.each(ROWS)('with %s, squashed %s, where it has the version %s, it is %s', async (kind, where, state, result) => {
    const states = KINDS[kind]!;
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    const write = (at: string, version: State, path = 'x.ts'): string => {
      writeFileSync(join(at, path), textOf(version));
      chmodSync(join(at, path), version.isExecutable ? 0o755 : 0o644);
      git(at, 'add', path);
      git(at, 'commit', '--allow-empty', '-m', `Write ${path}`);
      return git(at, 'rev-parse', 'HEAD');
    };
    const base = write(root, states.out);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    write(root, states.dropped);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    write(cwd, states.kept);
    write(root, states.out);
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker keeps its text.
    }
    write(cwd, states.kept);
    git(root, 'reset', '--hard', base);
    commit(cwd, 'before.txt', 'work from before the squash\n');
    await poll(handle);
    expect(leaderFiles()).not.toContain('before.txt');

    git(root, 'mv', 'x.ts', 'y.ts');
    git(root, 'commit', '-m', 'Rename the file');
    if (where.endsWith('old path')) commit(root, 'x.ts', 'export const another = true;\n');
    git(root, 'reflog', 'expire', '--expire=all', '--all');
    git(cwd, 'reset', '--hard', where === 'below the rename' ? base : config.leaderBranch);
    write(cwd, states[state], where === 'below the rename' ? 'x.ts' : 'y.ts');
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    expect(merged ? 'merged' : 'held').toBe(result);
    expect(git(root, 'show', `${config.leaderBranch}:y.ts`)).toBe(textOf(states.out).trim());
    expect(git(root, 'ls-tree', config.leaderBranch, '--', 'y.ts').slice(0, 6)).toBe('100644');
  }, 60_000);

  it.each(Object.keys(KINDS).flatMap((kind) => ([['kept', 'held'], ['out', 'merged']] as const).map(([state, result]) => [kind, state, result] as const)))(
    'with %s, after a squash with the version %s and two renames by the worker, it is %s', async (kind, state, result) => {
      const states = KINDS[kind]!;
      const root = config.repoRoot;
      const cwd = fixture.workers[0]!.worktreePath;
      const write = (at: string, version: State): string => {
        writeFileSync(join(at, 'x.ts'), textOf(version));
        chmodSync(join(at, 'x.ts'), version.isExecutable ? 0o755 : 0o644);
        git(at, 'add', 'x.ts');
        git(at, 'commit', '--allow-empty', '-m', 'Write x.ts');
        return git(at, 'rev-parse', 'HEAD');
      };
      const base = write(root, states.out);
      git(cwd, 'reset', '--hard', base);
      const handle = await start(base);
      write(root, states.dropped);
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      write(cwd, states.kept);
      write(root, states.out);
      try {
        git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
      } catch {
        // A conflict: the worker keeps its text.
      }
      write(cwd, states.kept);
      git(root, 'reset', '--hard', base);
      commit(cwd, 'before.txt', 'work from before the squash\n');
      await poll(handle);
      git(root, 'reflog', 'expire', '--expire=all', '--all');

      git(cwd, 'reset', '--hard', base);
      // A squash has other work too: alone, the mode change would be the dropped commit again.
      writeFileSync(join(cwd, 'squashed.txt'), 'other work of the squash\n');
      git(cwd, 'add', 'squashed.txt');
      write(cwd, states[state]);
      await poll(handle);
      for (const [from, to] of [['x.ts', 'y.ts'], ['y.ts', 'z.ts']] as const) {
        git(cwd, 'mv', from, to);
        git(cwd, 'commit', '-m', `Rename ${from}`);
        await poll(handle);
      }
      commit(cwd, 'newer.txt', 'newer work\n');
      await poll(handle);
      const merged = leaderFiles().includes('newer.txt');
      expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
      expect(merged ? 'merged' : 'held').toBe(result);
    }, 60_000,
  );
});

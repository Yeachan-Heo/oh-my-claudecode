// The leader drops a change that the worker kept in part or edited. The worker then splits its work into several commits, and a small one comes first.
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const CALLS = ['openFirst();', 'openSecond();', 'openThird();'];
const textWith = (calls: string[]): string => `${[
  ...Array.from({ length: 12 }, (_, i) => `export const before${i} = ${i};`), ...calls,
  ...Array.from({ length: 12 }, (_, i) => `export const after${i} = ${i};`),
].join('\n')}\n`;
const KINDS = {
  'an edited call': { out: textWith([]), dropped: textWith(['enableFast();']), kept: textWith(['enableSlow();']), again: textWith(['enableSlower();']) },
  'a part of a removal': { out: textWith(CALLS), dropped: textWith([]), kept: textWith(CALLS.slice(1)), again: textWith([...CALLS.slice(1), 'ownCall();']) },
};
type Step = 'small' | 'out' | 'kept' | 'again';

describe('a worker that kept dropped work and split its commits', () => {
  useDroppedCommitFixture();

  it.each((Object.keys(KINDS) as Array<keyof typeof KINDS>).flatMap((kind) => ([
    [['small', 'kept'], 'held'],
    [['small', 'again'], 'held'],
    [['small', 'small', 'again'], 'held'],
    [['kept', 'small'], 'held'],
    [['small', 'again', 'out'], 'merged'],
    [['small'], 'merged'],
  ] as Array<[Step[], string]>).map(([steps, result]) => [kind, steps, result] as const)))('with %s and the commits %j it is %s', async (kind, steps, result) => {
    const texts = KINDS[kind];
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    const base = commit(root, 'x.ts', texts.out);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    commit(root, 'x.ts', texts.dropped);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', texts.kept);
    commit(root, 'x.ts', texts.out);
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker keeps its text.
    }
    commit(cwd, 'x.ts', texts.kept);
    git(root, 'reset', '--hard', base);
    await poll(handle);
    git(root, 'reflog', 'expire', '--expire=all', '--all');

    git(cwd, 'reset', '--hard', base);
    steps.forEach((step, i) => (step === 'small' ? commit(cwd, `small${i}.txt`, 'own work\n') : commit(cwd, 'x.ts', texts[step])));
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    expect(merged ? 'merged' : 'held').toBe(result);
    expect(git(root, 'show', `${config.leaderBranch}:x.ts`)).toBe(texts.out.trim());
  }, 60_000);

  it.each([
    ['another call', ['enableFast();'], ['enableSlow();'], 'held'],
    ['another argument', ['setMode(1);'], ['setMode(2);'], 'held'],
    ['nothing', ['enableFast();'], [], 'merged'],
  ])('after the leader only reset the commit, a worker with %s in its place is judged by that', async (_name, added, edited, result) => {
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    const base = commit(root, 'x.ts', textWith([]));
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    commit(root, 'x.ts', textWith(added));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', textWith(edited));
    commit(cwd, 'newer.txt', 'newer work\n');
    git(root, 'reset', '--hard', base);
    await poll(handle);
    expect(leaderFiles().includes('newer.txt') ? 'merged' : 'held').toBe(result);
  }, 60_000);
});

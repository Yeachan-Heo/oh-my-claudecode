// The leader drops a change that the worker kept in part or edited. The worker then splits its work into several commits, and the first one
// only changes a line next to that part. Git joins neighbouring changes into one hunk, so that commit can look as if it had the part already.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const ABOVE = 'export const before11 = 11;';
const CALLS = ['openFirst();', 'openSecond();', 'openThird();'];
interface State { calls: string[]; isExecutable?: boolean }
const KINDS: Record<string, { out: State; dropped: State; kept: State; again: State }> = {
  'a part of a removal': { out: { calls: CALLS }, dropped: { calls: [] }, kept: { calls: CALLS.slice(1) }, again: { calls: [...CALLS.slice(1), 'ownCall();'] } },
  'an edited new call': {
    out: { calls: [] }, dropped: { calls: ['enableFast();'] }, kept: { calls: ['enableSlow();'] }, again: { calls: ['enableSlower();'] },
  },
  'an edited changed line': {
    out: { calls: ['const limit = 10;'] }, dropped: { calls: ['const limit = 100;'] }, kept: { calls: ['const limit = 250;'] }, again: { calls: ['const limit = 300;'] },
  },
  'the executable bit': {
    out: { calls: ['runIt();'] }, dropped: { calls: ['runIt();'], isExecutable: true }, kept: { calls: ['runIt();'], isExecutable: true },
    again: { calls: ['runIt();', 'ownCall();'], isExecutable: true },
  },
};
const NEAR: Record<string, (lines: string[]) => string[]> = {
  'edits the line above': (lines) => lines.map((line) => (line === ABOVE ? `${line} // own note` : line)),
  'adds a line above': (lines) => lines.flatMap((line) => (line === ABOVE ? [line, 'ownNeighbour();'] : [line])),
  'edits the call below': (lines) => lines.map((line) => (line === 'openSecond();' ? `${line} // own note` : line)),
};
type Step = 'near' | 'kept' | 'again' | 'out';
const WAYS: Array<[Step[], 'held' | 'merged']> = [
  [['near', 'kept'], 'held'],
  [['near', 'again'], 'held'],
  [['near', 'kept', 'out'], 'merged'],
  [['near'], 'merged'],
];
const ROWS = Object.keys(KINDS).flatMap((kind) => Object.keys(NEAR)
  .filter((near) => near !== 'edits the call below' || kind === 'a part of a removal')
  .flatMap((near) => WAYS.map(([steps, result]) => [kind, near, steps, result] as const)));

describe('a worker whose first new commit changes a line next to the dropped work that it kept', () => {
  useDroppedCommitFixture();

  it.each(ROWS)('with %s, where it %s, and the commits %j it is %s', async (kind, near, steps, result) => {
    const states = KINDS[kind]!;
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    const textOf = ({ calls }: State, isNear: boolean): string => {
      const lines = [
        ...Array.from({ length: 12 }, (_, i) => `export const before${i} = ${i};`), ...calls, ...Array.from({ length: 12 }, (_, i) => `export const after${i} = ${i};`),
      ];
      return `${(isNear ? NEAR[near]!(lines) : lines).join('\n')}\n`;
    };
    const write = (at: string, state: State, isNear = false): string => {
      writeFileSync(join(at, 'x.ts'), textOf(state, isNear));
      chmodSync(join(at, 'x.ts'), state.isExecutable ? 0o755 : 0o644);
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
    write(cwd, states.kept, true);
    git(root, 'reset', '--hard', base);
    commit(cwd, 'before.txt', 'work from before the rewrite\n');
    await poll(handle);
    expect(leaderFiles()).not.toContain('before.txt');
    git(root, 'reflog', 'expire', '--expire=all', '--all');

    git(cwd, 'reset', '--hard', base);
    for (const step of steps) write(cwd, step === 'near' ? states.out : states[step], true);
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    expect(merged ? 'merged' : 'held').toBe(result);
    expect(git(root, 'show', `${config.leaderBranch}:x.ts`)).toBe(textOf(states.out, merged).trim());
    expect(git(root, 'ls-tree', config.leaderBranch, '--', 'x.ts').slice(0, 6)).toBe('100644');
  }, 60_000);
});

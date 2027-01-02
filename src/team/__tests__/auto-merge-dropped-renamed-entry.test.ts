// The leader drops a commit with a symlink or a binary file. The worker kept an edited one through a squash and renamed it, in steps, before or after it made its own.
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

/** Sets the entry of this name to a content, removes it for null, or renames it from another name. */
type Step = [name: string, content: string | null] | { from: string; to: string };

const KINDS = {
  symlink: (cwd: string, name: string, content: string): void => symlinkSync(content, join(cwd, name)),
  'binary file': (cwd: string, name: string, content: string): void => writeFileSync(join(cwd, name), Buffer.from(`\0${content}\0`.repeat(8))),
};

describe('a dropped entry without lines that the worker renamed in steps', () => {
  useDroppedCommitFixture();

  function take(kind: keyof typeof KINDS, cwd: string, step: Step): void {
    if (!Array.isArray(step)) git(cwd, 'mv', '--', step.from, step.to);
    else {
      const [name, content] = step;
      git(cwd, 'rm', '--quiet', '--force', '--ignore-unmatch', '--', name);
      if (content !== null) {
        KINDS[kind](cwd, name, content);
        git(cwd, 'add', '--', name);
      }
    }
    git(cwd, 'commit', '--allow-empty', '-m', 'Take a step');
  }

  const toMiddle: Step = { from: 'entry', to: 'middle' };
  const toLast: Step = { from: 'middle', to: 'last' };
  it.each((Object.keys(KINDS) as Array<keyof typeof KINDS>).flatMap((kind) => ([
    ['holds', 'renamed it twice', null, [toMiddle, toLast]],
    ['holds', 'renamed it over the name of an own one that it had taken out', null, [['last', 'own'], ['last', null], { from: 'entry', to: 'last' }]],
    ['holds', 'renamed a changed one twice', 'before', [toMiddle, toLast]],
    ['releases', 'took it out after a rename, made its own and renamed that', null, [toMiddle, ['middle', null], ['middle', 'own'], toLast]],
    ['releases', 'took it out, made its own and renamed that twice', null, [['entry', null], ['entry', 'own'], toMiddle, toLast]],
    ['releases', 'took it out after a rename and made its own', null, [toMiddle, ['middle', null], ['middle', 'own']]],
    // A binary file with the version before is known by its lines: a later edit of it counts as one of the dropped work.
    ...(kind === 'symlink' ? [
      ['releases', 'took the one before after a rename, made its own and renamed that', 'before', [toMiddle, ['middle', 'before'], ['middle', 'own'], toLast]],
      ['releases', 'took the one before and made its own', 'before', [['entry', 'before'], ['entry', 'own']]],
    ] : []),
    ['releases', 'took the one before after a rename', 'before', [toMiddle, ['middle', 'before']]],
    ['releases', 'took the one before and renamed it', 'before', [['entry', 'before'], toMiddle]],
  ] as Array<[string, string, string | null, Step[]]>).map((row) => [kind, ...row] as const)))('with a %s, %s a worker that %s', async (kind, result, _what, before, steps) => {
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    if (before !== null) take(kind, root, ['entry', before]);
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    take(kind, root, ['entry', 'dropped']);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    take(kind, cwd, ['entry', 'edited']);
    git(root, 'reset', '--hard', base);
    await poll(handle);
    git(root, 'reflog', 'expire', '--expire=all', '--all');
    git(cwd, 'reset', '--soft', base);
    git(cwd, 'commit', '-m', 'Squash the work');
    for (const step of steps) take(kind, cwd, step);
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    expect(merged ? 'releases' : 'holds').toBe(result);
  }, 60_000);
});

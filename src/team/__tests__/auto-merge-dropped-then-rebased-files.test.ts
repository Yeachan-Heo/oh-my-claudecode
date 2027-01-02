// A held worker rewrites its branch without a dropped change to a file that has no text to compare: no commit of its own gave the old content back.
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

describe('a held worker that rewrote its branch without a dropped change', () => {
  useDroppedCommitFixture();

  const files: Array<[string, { before: string; dropped: string; newer: string }]> = [
    ['a binary file', { before: '\0\x01\x02\x01', dropped: '\0\x01\x02\x03', newer: '\0\x01\x02\x05' }],
    ['a file that the change emptied', { before: 'const second = 2;\n', dropped: '', newer: 'const third = 3;\n' }],
    ['a file of only signs', { before: '===\n', dropped: '+++\n', newer: '///\n' }],
  ];
  const ways = ['a rebase', 'a reset and a cherry-pick', 'a rebase onto a leader that changed the file', 'a rebase, seen after a restart'];

  it.each(files.flatMap(([what, file]) => ways.map((way) => [what, way, file] as const)))('merges it: %s, %s', async (_what, way, { before, dropped, newer }) => {
    const { repoRoot, leaderBranch } = config;
    const cwd = fixture.workers[0]!.worktreePath;
    const base = commit(repoRoot, 'x.dat', before);
    git(cwd, 'reset', '--hard', base);
    let handle = await start(base);
    const bad = commit(repoRoot, 'x.dat', dropped);
    git(cwd, 'merge', '--ff-only', leaderBranch);
    const own = commit(cwd, 'own.ts', 'workerOwnWork();\n');
    git(repoRoot, 'reset', '--hard', base);
    await poll(handle);
    expect(leaderFiles()).not.toContain('own.ts');

    if (way.startsWith('a reset')) {
      git(cwd, 'reset', '--hard', base);
      git(cwd, 'cherry-pick', own);
    } else {
      if (way.endsWith('changed the file')) commit(repoRoot, 'x.dat', newer);
      git(cwd, 'rebase', '--onto', leaderBranch, bad);
    }
    const version = git(repoRoot, 'rev-parse', `${leaderBranch}:x.dat`);
    if (way.endsWith('restart')) {
      await handle.drainAndStop();
      handle = await start(base);
    }
    await poll(handle);
    expect(leaderFiles()).toContain('own.ts');
    expect(git(repoRoot, 'rev-parse', `${leaderBranch}:x.dat`)).toBe(version);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(0);
  });
});

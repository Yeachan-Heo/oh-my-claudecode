// The leader takes lines out and puts them back, and drops both commits. The worker kept a part of the removal and then squashed its commits.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const CALLS = ['openFirst();', 'openSecond();', 'openThird();'];
const textWith = (calls: string[], end = ''): string => [
  ...Array.from({ length: 12 }, (_, i) => `export const before${i} = ${i};`), ...calls,
  ...Array.from({ length: 12 }, (_, i) => `export const after${i} = ${i};`), end,
].join('\n');
const [ALL, KEPT] = [textWith(CALLS), textWith(CALLS.slice(1))];

describe('a worker that kept a part of a dropped removal and squashed its commits', () => {
  useDroppedCommitFixture();

  /** Writes the files, or removes those with null, and commits them. */
  const write = (cwd: string, files: Record<string, string | null>): void => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) git(cwd, 'rm', '--quiet', '--force', '--', path);
      else {
        writeFileSync(join(cwd, path), text);
        git(cwd, 'add', '--', path);
      }
    }
    git(cwd, 'commit', '--allow-empty', '-m', 'Write files');
  };

  interface Steps { removed?: Record<string, string | null>; kept: Record<string, string | null>; between?: Array<Record<string, string | null>>; later?: Array<Record<string, string | null>>; conflict?: boolean }

  async function run({ removed = { 'x.ts': textWith([]) }, kept, between = [], later = [], conflict = false }: Steps): Promise<string> {
    const cwd = fixture.workers[0]!.worktreePath;
    write(config.repoRoot, { 'x.ts': ALL, 'y.ts': ALL.replaceAll('export', 'const y; export') });
    const before = { 'x.ts': ALL, 'y.ts': ALL.replaceAll('export', 'const y; export') };
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    write(config.repoRoot, removed);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    write(config.repoRoot, before);
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    write(cwd, kept);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    for (const files of between) {
      write(cwd, files);
      await poll(handle);
    }
    git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    git(cwd, 'reset', '--soft', base);
    git(cwd, 'commit', '--allow-empty', '-m', 'Squash the work');
    if (conflict) {
      // The leader has the whole removal again for a while, but the worker conflicts with it in another file.
      write(cwd, { 'own.txt': 'text of the worker\n' });
      write(config.repoRoot, { ...removed, 'own.txt': 'text of the leader\n' });
      await poll(handle);
      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:own.txt`)).toBe('text of the leader');
      git(config.repoRoot, 'reset', '--hard', base);
      git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    }
    for (const files of later) write(cwd, files);
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    return merged ? 'merged' : 'held';
  }

  it.each([
    ['one of three removed lines', { kept: { 'x.ts': KEPT } }],
    ['it and changed another line', { kept: { 'x.ts': KEPT }, later: [{ 'x.ts': textWith(CALLS.slice(1), 'ownCall();') }] }],
    ['it and renamed the file', { kept: { 'x.ts': KEPT }, later: [{ 'x.ts': null, 'renamed.ts': KEPT }] }],
    ['one of two removed files', { removed: { 'x.ts': null, 'y.ts': null }, kept: { 'x.ts': null } }],
    ['the lines of one of two files', { removed: { 'x.ts': textWith([]), 'y.ts': null }, kept: { 'x.ts': KEPT } }],
    ['one of three removed lines, after a merge that conflicted while the leader had the removal again', { kept: { 'x.ts': KEPT }, conflict: true }],
    ['one of two removed files, after a merge that conflicted while the leader had the removal again', {
      removed: { 'x.ts': null, 'y.ts': null }, kept: { 'x.ts': null }, conflict: true,
    }],
  ] as Array<[string, Steps]>)('holds it while it keeps %s', async (_name, steps) => {
    expect(await run(steps)).toBe('held');
  });

  it.each([
    ['put the line back', { kept: { 'x.ts': KEPT }, later: [{ 'x.ts': ALL }] }],
    ['put the line back after a merge that conflicted while the leader had the removal again', { kept: { 'x.ts': KEPT }, conflict: true, later: [{ 'x.ts': ALL }] }],
    ['put the line back and then took it out itself', { kept: { 'x.ts': KEPT }, later: [{ 'x.ts': ALL }, { 'x.ts': KEPT }] }],
    ['put the file back and then took it out itself', {
      removed: { 'x.ts': null, 'y.ts': null }, kept: { 'x.ts': null }, later: [{ 'x.ts': ALL }, { 'x.ts': null }],
    }],
    ['put the line back and then took another one out', { kept: { 'x.ts': KEPT }, later: [{ 'x.ts': ALL }, { 'x.ts': textWith(CALLS.slice(0, 2)) }] }],
  ] as Array<[string, Steps]>)('merges it once it %s', async (_name, steps) => {
    expect(await run(steps)).toBe('merged');
  });
});

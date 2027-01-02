// The leader drops two histories, one after the other. The worker squashed its commits after the first one, and again after it kept a part of the second.
import { chmodSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const textWith = (...calls: string[]): string => [
  ...Array.from({ length: 12 }, (_, i) => `export const before${i} = ${i};`), ...calls,
  ...Array.from({ length: 12 }, (_, i) => `export const after${i} = ${i};`), '',
].join('\n');
const CALLS = ['openFirst();', 'openSecond();', 'openThird();'];
type Entry = string | { link: string } | { module: string } | { program: string } | null;
type Files = Record<string, Entry>;

describe('a worker that kept a part of a second dropped history', () => {
  useDroppedCommitFixture();

  /** Writes the files, or removes those with null, and commits them. */
  const write = (cwd: string, files: Files): void => {
    for (const [path, entry] of Object.entries(files)) {
      const file = join(cwd, path);
      if (lstatSync(file, { throwIfNoEntry: false })) rmSync(file, { recursive: true });
      if (entry !== null && typeof entry === 'object' && 'module' in entry) {
        mkdirSync(file);
        git(cwd, 'update-index', '--add', '--cacheinfo', `160000,${entry.module.repeat(40)},${path}`);
        continue;
      }
      if (typeof entry === 'string') writeFileSync(file, entry);
      else if (entry && 'link' in entry) symlinkSync(entry.link, file);
      else if (entry && 'program' in entry) {
        writeFileSync(file, entry.program);
        chmodSync(file, 0o755);
      }
      git(cwd, 'add', '-A', '--', path);
    }
    git(cwd, 'commit', '--allow-empty', '-m', 'Write files');
  };

  const rows: Array<[string, { first?: Files[]; before: Files; change: Files; kept: Files }]> = [
    ['one of three removed lines', { before: { 'x.ts': textWith(...CALLS) }, change: { 'x.ts': textWith() }, kept: { 'x.ts': textWith(...CALLS.slice(1)) } }],
    ['one of two removed files', { before: { 'x.ts': textWith(...CALLS), 'y.ts': 'const y = 1;\n' }, change: { 'x.ts': null, 'y.ts': null }, kept: { 'y.ts': null } }],
    ['a removed symlink', { before: { 'x.ts': textWith(...CALLS), link: { link: 'x.ts' } }, change: { 'x.ts': textWith(), link: null }, kept: { link: null } }],
    ['a changed file mode', { before: { 'x.ts': textWith(...CALLS), 'run.ts': 'run();\n' }, change: { 'x.ts': textWith(), 'run.ts': { program: 'run();\n' } }, kept: { 'run.ts': { program: 'run();\n' } } }],
    ['an edited submodule that it had set and put back before', {
      first: [{ lib: { module: '5' } }, { lib: { module: '1' } }],
      before: { 'x.ts': textWith(...CALLS), lib: { module: '1' } }, change: { 'x.ts': textWith(), lib: { module: '2' } }, kept: { lib: { module: '3' } },
    }],
  ];

  it.skipIf(process.platform === 'win32').each(rows.flatMap(([name, row]) => [
    { name, result: 'held', ...row }, { name, result: 'merged', ...row, kept: {} },
  ]))('with $name, $result', async ({ result, first = [], before, change, kept }) => {
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    write(root, { ...before, 'other.ts': textWith() });
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    /** The leader makes a change and takes it back. The worker merges both and has `mine` of it, and then the leader drops them. */
    const drop = async (changed: Files, mine: Files): Promise<void> => {
      const old = Object.fromEntries(Object.keys(changed).map((path) => [path, path === 'other.ts' ? textWith() : before[path]!]));
      write(root, changed);
      git(cwd, 'merge', '--no-edit', config.leaderBranch);
      write(root, old);
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
      write(cwd, { ...old, ...mine });
      git(root, 'reset', '--hard', base);
      await poll(handle);
    };
    const squash = (): void => {
      git(root, 'reflog', 'expire', '--expire=all', '--all');
      git(cwd, 'reset', '--soft', base);
      git(cwd, 'commit', '--allow-empty', '-m', 'Squash the work');
    };

    for (const files of first) write(cwd, files);
    await drop({ 'other.ts': textWith('enableFast();') }, { 'other.ts': textWith('enableSlow();') });
    squash();
    await poll(handle);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    await drop(change, kept);
    expect(fixture.getBranchSha(config.leaderBranch)).toBe(base);
    write(cwd, { 'other.ts': textWith() });
    squash();
    write(cwd, { 'newer.txt': 'newer work\n' });
    await poll(handle);

    expect(leaderFiles().includes('newer.txt') ? 'merged' : 'held').toBe(result);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(result === 'merged' ? 0 : 1);
  }, 120_000);
});

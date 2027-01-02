// The leader drops commits and renames their file, or a worker has a line of dropped work in a new place by chance.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, mergeLeader, poll, restoredText, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

describe('dropped leader commits', () => {
  useDroppedCommitFixture();

  it.each([
    ['has nothing of it', undefined, false, false, true],
    ['has nothing of it and merged newer leader work', undefined, true, false, true],
    ['edits a line far from it', 'const line11 = 110;', true, false, true],
    ['kept an edited form', 'const line5 = 250;', false, false, false],
    ['kept an edited form and merged the rename', 'const line5 = 250;', false, true, false],
  ] as Array<[string, string | undefined, boolean, boolean, boolean]>)(
    'when the leader renames the file of a dropped change, handles a worker that %s', async (_name, line, early, merge, expected) => {
      const cwd = fixture.workers[0]!.worktreePath;
      commit(config.repoRoot, 'x.ts', restoredText());
      git(cwd, 'reset', '--hard', config.leaderBranch);
      const base = fixture.getBranchSha(config.leaderBranch);
      const handle = await start(base);
      commit(config.repoRoot, 'x.ts', restoredText('const line5 = 100;'));
      commit(config.repoRoot, 'x.ts', restoredText());
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      git(config.repoRoot, 'reset', '--hard', base);
      if (early) {
        commit(config.repoRoot, 'early.txt', 'early\n');
        mergeLeader(cwd);
      }
      git(config.repoRoot, 'mv', 'x.ts', 'y.ts');
      git(config.repoRoot, 'commit', '-m', 'Rename x.ts');
      if (line) commit(cwd, 'x.ts', line.includes('line5') ? restoredText(line) : restoredText().replace('const line11 = 11;', line));
      if (merge) mergeLeader(cwd);
      commit(cwd, 'newer.txt', 'newer work\n');
      await poll(handle);

      expect(leaderFiles().includes('newer.txt')).toBe(expected);
      expect(spawnSync('git', ['grep', '-q', 'line5 = 250', config.leaderBranch], { cwd: config.repoRoot }).status).toBe(1);
      expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    },
  );

  const BLOCK = ['function leaderBlock(items) {', '  const leaderFirst = items[0];', '  const leaderSecond = items[1];', '  return leaderFirst + leaderSecond;', '}'];
  it.each([
    ['kept every second line of it', [BLOCK[0]!, '  const mineA = items.at(0);', BLOCK[2]!, '  return mineA * 2;', '}'], false],
    ['kept one line of it', ['function mine(list) {', '  const mineA = list.at(0);', BLOCK[2]!, '  return mineA * 2;', '}'], false],
    ['took it out', [], true],
    ['took it out and has its own function there', ['function workerOwn() {', '  workerOwnWork();', '}'], true],
  ] as Array<[string, string[], boolean]>)(
    'when the leader drops a block, handles a worker that %s and squashed its work with a rename of the file', async (_name, block, expected) => {
      const cwd = fixture.workers[0]!.worktreePath;
      const lines = Array.from({ length: 40 }, (_, i) => `const line${i} = ${i};`);
      const body = (inside: string[]): string => `${[...lines.slice(0, 20), ...inside, ...lines.slice(20)].join('\n')}\n`;
      commit(config.repoRoot, 'x.ts', body([]));
      git(cwd, 'reset', '--hard', config.leaderBranch);
      const base = fixture.getBranchSha(config.leaderBranch);
      const handle = await start(base);
      commit(config.repoRoot, 'x.ts', body(BLOCK));
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      git(cwd, 'reset', '--soft', base);
      git(cwd, 'mv', 'x.ts', 'y.ts');
      commit(cwd, 'y.ts', body(block));
      git(cwd, 'reset', '--soft', base);
      commit(cwd, 'own.ts', 'own();\n');
      git(config.repoRoot, 'reset', '--hard', base);
      await poll(handle);

      expect(leaderFiles().includes('own.ts')).toBe(expected);
      expect(spawnSync('git', ['grep', '-q', 'leaderSecond = items', config.leaderBranch], { cwd: config.repoRoot }).status).toBe(1);
      expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    },
  );

  it.each([
    ['copied one line of it to a new file', BLOCK[2], undefined, undefined, false],
    ['copied one line of it while it took the removal', undefined, BLOCK[2], undefined, false],
    ['copied one line of it and took it out again', BLOCK[2], undefined, '  return 1;', true],
    ['copied one line of it and edited it while it took the removal', BLOCK[2], '  const leaderSecond = items[2];', undefined, false],
    ['copied one line of it and edited it later', BLOCK[2], undefined, '  const leaderSecond = items[2];', false],
    ['copied one line of it, edited it and renamed the file', BLOCK[2], '  const leaderSecond = items[2];', undefined, false, 'renamed.ts'],
    ['copied one line of it to a file with quotes in its name and edited it', BLOCK[2], '  const leaderSecond = items[2];', undefined, false, undefined, 'my "own".ts'],
    ['copied one line of it to another function in the file', BLOCK[2], undefined, undefined, false, undefined, 'x.ts'],
    ['copied one line of it to another function in the file and edited it later', BLOCK[2], undefined, '  const leaderSecond = items[2];', false, undefined, 'x.ts'],
    ['copied one line of it to another function in the file and took it out again', BLOCK[2], undefined, '  return 1;', true, undefined, 'x.ts'],
    ['wrote the same line itself in the file after it took the removal', undefined, undefined, BLOCK[2], true, undefined, 'x.ts'],
    ['wrote a similar line itself after it took the removal', undefined, undefined, '  const leaderSecond = items[2];', true],
    ['copied only an import of it', "import { leaderTool } from './leader-tool.js';", undefined, undefined, true],
    ['copied only a line with keywords of it', '  return undefined;', undefined, undefined, true],
    ['wrote the same line itself after it took the removal', undefined, undefined, BLOCK[2], true],
    ['renamed its file, copied one line of it', BLOCK[2], undefined, undefined, false, undefined, 'own.ts', 'moved.ts'],
    ['renamed its file, copied one line of it and edited it later', BLOCK[2], undefined, '  const leaderSecond = items[2];', false, undefined, 'own.ts', 'moved.ts'],
    ['renamed its file and wrote a similar line itself after it took the removal', undefined, undefined, '  const leaderSecond = items[2];', true, undefined, 'own.ts', 'moved.ts'],
  ] as Array<[string, string | undefined, string | undefined, string | undefined, boolean, string?, string?, string?]>)(
    'when the leader removes a block that it added, handles a worker that %s', async (_name, copied, merged, later, expected, renamed, file = 'own.ts', source = 'x.ts') => {
      const cwd = fixture.workers[0]!.worktreePath;
      const own = (line: string, rest = restoredText()): string => `export function own(items) {\n${line}\n}\n${file === 'x.ts' ? rest : ''}`;
      commit(config.repoRoot, 'x.ts', restoredText());
      git(cwd, 'reset', '--hard', config.leaderBranch);
      const base = fixture.getBranchSha(config.leaderBranch);
      const handle = await start(base);
      commit(config.repoRoot, 'x.ts', `${restoredText()}import { leaderTool } from './leader-tool.js';\n${BLOCK.join('\n')}\n  return undefined;\n`);
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      commit(config.repoRoot, 'x.ts', restoredText());
      if (source !== 'x.ts') {
        git(cwd, 'mv', 'x.ts', source);
        git(cwd, 'commit', '-m', 'Rename the source');
      }
      commit(cwd, file, own(copied ?? '  return 0;', git(cwd, 'show', `HEAD:${source}`) + '\n'));
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
      if (merged) writeFileSync(join(cwd, file), own(merged));
      git(cwd, 'add', '-A', '.');
      git(cwd, 'commit', '-m', 'Merge the leader');
      if (later) commit(cwd, file, own(later));
      if (renamed) {
        git(cwd, 'mv', file, renamed);
        git(cwd, 'commit', '-m', 'Rename the file');
      }
      commit(cwd, 'newer.txt', 'newer work\n');
      git(config.repoRoot, 'reset', '--hard', base);
      await poll(handle);

      expect(leaderFiles().includes('newer.txt')).toBe(expected);
      expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    },
  );

  it.each([
    ['a new file with the same import', 'other.ts', false, true],
    ['a new function with the same return line in that file', 'tool.ts', false, true],
    ['the dropped line in its place', 'tool.ts', true, false],
  ])('when the leader amends a commit, handles a worker that starts again from it and adds %s', async (_name, path, back, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const tool = (size: number, more = ''): string => (
      `import { join } from 'node:path';\n\nexport function tool() {\n  const size = ${size};\n  return undefined;\n}\n${more}`
    );
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'tool.ts', tool(100));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'tool.ts', tool(200));
    git(config.repoRoot, 'reset', '--soft', base);
    git(config.repoRoot, 'commit', '-m', 'Add the tool');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const own = 'export function other() {\n  return undefined;\n}\n';
    commit(cwd, path, back ? tool(100) : path === 'tool.ts' ? tool(200, own) : `import { join } from 'node:path';\n\n${own}`);
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:tool.ts`)).toContain('size = 200');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });
});

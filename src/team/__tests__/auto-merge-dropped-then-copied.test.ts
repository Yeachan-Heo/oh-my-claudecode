// The leader drops a line and its removal. A worker copied the line in the commit that edited it, or squashed its commits later.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { editedMovesOf } from '../line-history.js';
import { commit, config, fixture, git, leaderFiles, poll, restoredText, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

describe('a dropped line that a worker edited', () => {
  useDroppedCommitFixture();

  const LINE = '  const leaderSecond = items[1];';
  const EDITED = '  const leaderSecond = items[2];';
  const block = (line: string): string => `export function leader(items) {\n${line}\n  return items;\n}\n`;
  const own = (line: string): string => `export function own(items) {\n${line}\n}\n`;

  /** Commits all files, then merges the leader and takes its text of `x.ts`. */
  function commitAll(cwd: string, files: Record<string, string>): void {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(cwd, path), content);
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '-m', `Update ${Object.keys(files).join(', ')}`);
  }

  function takeRemoval(cwd: string, text: string): void {
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker takes the text below.
    }
    commitAll(cwd, { 'x.ts': text });
  }

  it.each([
    ['copied it to another file in the same commit', [{ 'x.ts': restoredText() + block(EDITED), 'own.ts': own(EDITED) }], '', false],
    ['copied it to another place of the file in the same commit', [{ 'x.ts': own(EDITED) + restoredText() + block(EDITED) }], own(EDITED), false],
    ['copied a copy of it in the commit that edited the copy', [
      { 'own.ts': own(LINE) }, { 'own.ts': own(EDITED), 'again.ts': own(EDITED) }, { 'own.ts': own('  return 0;') },
    ], '', false],
    ['moved it to another file and edited it in the same commit', [{ 'x.ts': restoredText(), 'own.ts': own(EDITED) }], '', false],
    ['edited it, then moved it and edited it again in one commit', [
      { 'x.ts': restoredText() + block(EDITED) }, { 'x.ts': restoredText(), 'own.ts': own('  const leaderSecond = items[3];') },
    ], '', false],
    ['moved a copy of it to a third file and edited it in the same commit', [
      { 'own.ts': own(LINE) }, { 'own.ts': own('  return 0;'), 'again.ts': own(EDITED) },
    ], '', false],
    ['took it out and only used the same name in another file in the same commit', [{ 'x.ts': restoredText(), 'own.ts': own('  return items.slice(0);') }], '', true],
    ['moved it, edited it and took the moved line out later', [{ 'x.ts': restoredText(), 'own.ts': own(EDITED) }, { 'own.ts': own('  return 0;') }], '', true],
    ['took it out and wrote another line in another file in the same commit', [{ 'x.ts': restoredText(), 'own.ts': own('  const ownTotal = items.length;') }], '', true],
    ['only edited it in its place and wrote another line elsewhere', [{ 'x.ts': restoredText() + block(EDITED), 'own.ts': own('  return 0;') }], '', true],
  ] as Array<[string, Array<Record<string, string>>, string, boolean]>)('handles a worker that %s and then took the removal', async (_name, edits, before, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', restoredText() + block(LINE));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'x.ts', restoredText());
    for (const files of edits) commitAll(cwd, files);
    takeRemoval(cwd, before + restoredText());
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['- x', '- y', false],
    ['"x",', '"y",', false],
    ['- 7', '- 8', false],
    ['x: 1', 'x: 2', false],
    ['- true', '- x', true],
    ['},', ']', true],
  ])('handles a worker that copied the short line %s to another file, made it %s and then took the removal', async (line, edited, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const list = (entry: string): string => `first part\n  ${entry}\nlast part\n`;
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', `${restoredText()}${line}\n`);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'x.ts', restoredText());
    commit(cwd, 'own.ts', list(line));
    commit(cwd, 'own.ts', list(edited));
    takeRemoval(cwd, restoredText());
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('takes a line with one word for a moved one only where nothing but values differs', () => {
    expect(Array.from(editedMovesOf(['retry(1);'], ['retry(2);', 'retry.all(done);', 'stop(1);']))).toEqual([['retry(2);', 'retry(1);']]);
  });

  it.each([
    ['holds a worker that squashed its commits with the edited line', 'enableSlow();\n', false],
    ['merges a worker that took the line out before it squashed its commits', '', true],
  ])('%s after the leader reflog expired', async (_name, later, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    const merged = commit(cwd, 'worker.txt', 'worker work\n');
    await poll(handle);
    expect(leaderFiles()).toContain('worker.txt');

    commit(config.repoRoot, 'x.ts', `${restoredText()}enableFast();\n`);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', `${restoredText()}enableSlow();\n`);
    commit(config.repoRoot, 'x.ts', restoredText());
    takeRemoval(cwd, `${restoredText()}enableSlow();\n`);
    git(config.repoRoot, 'reset', '--hard', base);
    git(config.repoRoot, 'cherry-pick', merged);
    await poll(handle);
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).not.toContain('enable');

    git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    if (later === '') commit(cwd, 'x.ts', restoredText());
    git(cwd, 'reset', '--soft', merged);
    commit(cwd, 'newer.txt', 'newer work\n');
    expect(git(cwd, 'show', 'HEAD:x.ts').includes('enableSlow')).toBe(later !== '');
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['holds a worker that kept an edited copy of the line in another file through a squash', 'enableFast();', true],
    ['holds a worker that edited the line, copied it and kept the edited copy through a squash', 'enableSlow();', true],
    ['merges a worker that took its edited copy out before the squash', 'enableFast();', false],
  ])('%s', async (_name, copied, kept) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const own = (line: string): string => `export function own() {\n  ${line}\n}\n`;
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    const merged = commit(cwd, 'worker.txt', 'worker work\n');
    await poll(handle);
    expect(leaderFiles()).toContain('worker.txt');

    commit(config.repoRoot, 'x.ts', `${restoredText()}enableFast();\n`);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (copied === 'enableSlow();') commit(cwd, 'x.ts', `${restoredText()}${copied}\n`);
    commit(cwd, 'own.ts', own(copied));
    commit(cwd, 'own.ts', own('enableSlow(1);'));
    commit(config.repoRoot, 'x.ts', restoredText());
    takeRemoval(cwd, restoredText());
    git(config.repoRoot, 'reset', '--hard', base);
    git(config.repoRoot, 'cherry-pick', merged);
    await poll(handle);
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).not.toContain('enable');
    expect(leaderFiles()).not.toContain('own.ts');

    git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    if (!kept) commit(cwd, 'own.ts', own('return 7;'));
    git(cwd, 'reset', '--soft', merged);
    commit(cwd, 'newer.txt', 'newer work\n');
    expect(git(cwd, 'show', 'HEAD:own.ts').includes('enableSlow')).toBe(kept);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(!kept);
    expect(leaderFiles().includes('own.ts')).toBe(!kept);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(kept ? 1 : 0);
  });
});

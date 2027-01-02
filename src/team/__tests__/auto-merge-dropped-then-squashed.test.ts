// A held worker squashes its commits after the leader's reflog expired, and then goes on with its work.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, poll, restoredText, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

describe('a held worker that squashed its commits with an edited line of the leader', () => {
  useDroppedCommitFixture();

  const OTHER = 'export const other = 1;\n';

  /** The leader adds a line and takes it out again. The worker edits the line and keeps that through the removal. Then the leader drops both commits. */
  function keepEdited(cwd: string, path: string, text: string, line: string, edited: string): void {
    const before = fixture.getBranchSha(config.leaderBranch);
    commit(config.repoRoot, path, `${text}${line}\n`);
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    commit(cwd, path, `${text}${edited}\n`);
    commit(config.repoRoot, path, text);
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker keeps its text.
    }
    writeFileSync(join(cwd, path), `${text}${edited}\n`);
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '-m', 'Merge the leader');
    git(config.repoRoot, 'reset', '--hard', before);
  }

  /** A worker that is held for `enableSlow();`, which was `enableFast();` in a dropped commit, and has squashed its commits. */
  async function startSquashed(): Promise<{ cwd: string; handle: Awaited<ReturnType<typeof start>>; squash: () => void }> {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'x.ts', restoredText());
    commit(config.repoRoot, 'y.ts', OTHER);
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    const merged = commit(cwd, 'worker.txt', 'worker work\n');
    await poll(handle);
    expect(leaderFiles()).toContain('worker.txt');
    git(config.repoRoot, 'reset', '--hard', base);
    git(config.repoRoot, 'cherry-pick', merged);
    keepEdited(cwd, 'x.ts', restoredText(), 'enableFast();', 'enableSlow();');
    await poll(handle);
    const squash = (): void => {
      git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
      git(cwd, 'reset', '--soft', merged);
      commit(cwd, 'newer.txt', 'newer work\n');
    };
    squash();
    await poll(handle);
    expect(leaderFiles()).not.toContain('newer.txt');
    return { cwd, handle, squash };
  }

  it.each([
    ['holds it after it edited the line again', ['enableSlower();', 'enableSlowest();'], false],
    ['merges it once it took the line out', ['enableSlower();', ''], true],
  ] as const)('%s', async (_name, lines, expected) => {
    const { cwd, handle, squash } = await startSquashed();
    commit(cwd, 'x.ts', `${restoredText()}${lines[0]}\n`);
    await poll(handle);
    expect(leaderFiles()).not.toContain('newer.txt');
    squash();
    await poll(handle);
    expect(leaderFiles()).not.toContain('newer.txt');
    commit(cwd, 'x.ts', `${restoredText()}${lines[1]}${lines[1] && '\n'}`);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['merges it after it took the line out and then wrote its own call there', [], ['', 'ownBrandNew();'], true],
    ['merges it after a squash with other new work, when it then took the line out and wrote its own call there', ['another.txt'], ['', 'ownBrandNew();'], true],
    ['holds it after it edited the line twice', [], ['enableSlower();', 'ownBrandNew();'], false],
    ['holds it after a squash with other new work, when it then edited the line twice', ['another.txt'], ['enableSlower();', 'ownBrandNew();'], false],
  ] as const)('%s, all since the last check', async (_name, others, lines, expected) => {
    const { cwd, handle, squash } = await startSquashed();
    for (const path of others) commit(cwd, path, 'another work\n'.repeat(3));
    squash();
    for (const line of lines) commit(cwd, 'x.ts', `${restoredText()}${line}${line && '\n'}`);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['merges it after it took the line out and then wrote its own call there', 'another work\n'.repeat(3), ['', 'ownBrandNew();'], true],
    ['merges it after it took the line out and then wrote its own call there, with a binary file', '\0\x01\x02', ['', 'ownBrandNew();'], true],
    ['merges it after it took the line out and then wrote the same one itself', 'another work\n'.repeat(3), ['', 'enableSlow();'], true],
    ['holds it after it edited the line twice', 'another work\n'.repeat(3), ['enableSlower();', 'ownBrandNew();'], false],
  ] as const)('%s, when it also took out another new file of the squash', async (_name, other, lines, expected) => {
    const { cwd, handle, squash } = await startSquashed();
    commit(cwd, 'another.txt', other);
    squash();
    for (const line of lines) commit(cwd, 'x.ts', `${restoredText()}${line}${line && '\n'}`);
    git(cwd, 'rm', '-q', 'another.txt');
    git(cwd, 'commit', '-m', 'Take the other file out');
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('keeps holding a squashed worker after the leader restores the dropped line, the merge conflicts, and the leader drops it again', async () => {
    const { cwd, handle } = await startSquashed();
    const leaderWithoutLine = fixture.getBranchSha(config.leaderBranch);
    commit(config.repoRoot, 'x.ts', `${restoredText()}enableFast();\n`);
    await poll(handle);
    expect(leaderFiles()).not.toContain('newer.txt');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).not.toContain('enableSlow');

    git(config.repoRoot, 'reset', '--hard', leaderWithoutLine);
    git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    commit(cwd, 'another.txt', 'another work\n');
    await poll(handle);

    expect(leaderFiles()).not.toContain('newer.txt');
    expect(leaderFiles()).not.toContain('another.txt');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).not.toContain('enableSlow');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  const evidence = (): string[] => git(config.repoRoot, 'for-each-ref', '--format=%(refname)').split('\n').filter((ref) => /\/(?:carried|carrying)\//.test(ref));

  it('merges it once it took the line out after Git pruned the commits that it was held for', async () => {
    const { cwd, handle } = await startSquashed();
    const refs = git(config.repoRoot, 'for-each-ref', '--format=%(objectname) %(refname)').split('\n').filter((ref) => ref.includes(' refs/omc/')).map((ref) => ref.split(' '));
    const dropped = refs.filter(([, name]) => name!.includes('/carried/')).map(([sha]) => sha!);
    expect(dropped.length).toBeGreaterThan(0);
    for (const [, name] of refs) git(config.repoRoot, 'update-ref', '-d', name!);
    git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    git(config.repoRoot, 'prune', '--expire=now');
    for (const sha of dropped) expect(() => git(config.repoRoot, 'cat-file', '-e', sha)).toThrow();
    commit(cwd, 'x.ts', restoredText());
    await poll(handle);

    expect(leaderFiles()).toContain('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(0);
  });

  it.each([
    ['holds it again after the leader restored the line, the merge conflicted and the leader dropped the line again', 'keep'],
    ['merges it once it took the line out after such a conflict', 'take out'],
  ])('%s', async (_name, then) => {
    const { cwd, handle } = await startSquashed();
    const before = fixture.getBranchSha(config.leaderBranch);
    commit(config.repoRoot, 'x.ts', `${restoredText()}enableFast();\n`);
    await poll(handle);
    expect(leaderFiles()).not.toContain('newer.txt');
    git(config.repoRoot, 'reset', '--hard', before);
    git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
    if (then === 'take out') commit(cwd, 'x.ts', restoredText());
    commit(cwd, 'last.txt', 'last work\n');
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).not.toContain('enable');
    expect(leaderFiles().includes('last.txt')).toBe(then === 'take out');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(then === 'take out' ? 0 : 1);
  });

  it('forgets what it held the worker for once the worker took it out, also when its other work conflicts', async () => {
    const { cwd, handle } = await startSquashed();
    commit(config.repoRoot, 'y.ts', `${OTHER}leaderCall();\n`);
    commit(cwd, 'y.ts', `${OTHER}workerCall();\n`);
    await poll(handle);
    expect(evidence()).not.toHaveLength(0);
    commit(cwd, 'x.ts', restoredText());
    await poll(handle);
    expect(leaderFiles()).not.toContain('newer.txt');
    expect(evidence()).toEqual([]);
  });

  it('forgets what it held the worker for as soon as the merge with the restored line is in the leader', async () => {
    const { cwd, handle } = await startSquashed();
    expect(evidence()).not.toHaveLength(0);
    commit(config.repoRoot, 'x.ts', `${restoredText()}enableFast();\n`);
    await poll(handle);
    expect(evidence()).not.toHaveLength(0);
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // The conflict that the worker settles below.
    }
    commit(cwd, 'x.ts', `${restoredText()}enableFast();\nenableSlow();\n`);
    await handle.pollOnce();
    expect(leaderFiles()).toContain('newer.txt');
    expect(evidence()).toEqual([]);
  });

  it.each([
    ['holds it for a line of a second dropped history after it took out the first one and squashed again', true],
    ['merges it once it took out the lines of both', false],
  ])('%s', async (_name, kept) => {
    const { cwd, handle, squash } = await startSquashed();
    keepEdited(cwd, 'y.ts', OTHER, 'openFast();', 'openSlow();');
    await poll(handle);
    commit(cwd, 'x.ts', restoredText());
    if (!kept) commit(cwd, 'y.ts', OTHER);
    squash();
    expect(git(cwd, 'show', 'HEAD:x.ts')).not.toContain('enable');
    expect(git(cwd, 'show', 'HEAD:y.ts').includes('openSlow')).toBe(kept);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(!kept);
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:y.ts`)).not.toContain('open');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(kept ? 1 : 0);
  });
});

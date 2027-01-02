// The leader drops commits that a worker still has: copies, repeated drops, and what a restart must still know.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, forgetActive, git, leaderFiles, mergeLeader, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

describe('dropped leader commits that a worker still has', () => {
  useDroppedCommitFixture();

  it('releases a worker that copied a file after it took the removal of the dropped line', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (...first: string[]): string => `${[...first, ...lines].join('\n')}\n`;
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', body('const limit = 100;'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'copied.js', body('import { join } from "node:path";'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).toContain('copied.js');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['renamed the file', 'const line3 = 3;', true],
    ['renamed the file and keeps an edited form of the change', 'const line3 = 33;', false],
    ['deleted the file', undefined, true],
  ] as Array<[string, string | undefined, boolean]>)('when the leader drops a change together with its undo, handles a worker that %s', async (_name, line, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (third: string): string => `${Array.from({ length: 12 }, (_, i) => (i === 3 ? third : `const line${i} = ${i};`)).join('\n')}\n`;
    commit(config.repoRoot, 'x.ts', body('const line3 = 3;'));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('const line3 = 30;'));
    commit(config.repoRoot, 'x.ts', body('const line3 = 3;'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (line === undefined) git(cwd, 'rm', '-q', 'x.ts');
    else {
      git(cwd, 'mv', 'x.ts', 'y.ts');
      writeFileSync(join(cwd, 'y.ts'), body(line));
    }
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-m', 'Own work');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('x.ts')).toBe(!expected);
    expect(leaderFiles().includes('y.ts')).toBe(expected && line !== undefined);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['keeps the removal and edits the replaced line', 'merge', false],
    ['keeps the removal of a short line only', 'short', false],
    ['keeps the removal and adds the line to a new file', 'elsewhere', false],
    ['takes the lines back and later removes them itself, which looks the same after a squash', 'own', false],
    ['takes the lines back', 'taken', true],
  ])('when the leader drops a commit that removed and replaced lines together with its undo, handles a worker that %s', async (_name, how, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => (i === 5 ? 'x = 5;' : `const line${i} = ${i};`));
    const body = (without: number[] = [], six = '6'): string => `${lines.map((line, i) => (i === 6 ? `const line6 = ${six};` : line))
      .filter((_, i) => !without.includes(i)).join('\n')}\n`;
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body([4, 5], '60'));
    mergeLeader(cwd);
    commit(cwd, 'newer.txt', 'newer work\n');
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'merge', '--no-edit', '--no-commit', config.leaderBranch);
    const kept = { merge: body([4, 5], '66'), elsewhere: body([4, 5], '66'), short: body([5], '66'), own: body(), taken: body() }[how]!;
    writeFileSync(join(cwd, 'x.ts'), kept);
    if (how === 'elsewhere') writeFileSync(join(cwd, 'y.ts'), 'const line4 = 4;\nx = 5;\n');
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '--no-edit');
    if (how === 'own') commit(cwd, 'x.ts', body([4, 5], '66'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body().trim());
    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  describe.each([false, true])('after the leader added a line and reset, with a restart: %s', (restart) => {
    it.each([
      ['edits the line', 'edit', 'none', false],
      ['edits the line and squashes onto the dropped commit', 'edit', 'squash', false],
      ['edits the line and merges newer leader work', 'edit', 'later', false],
      ['edits the line, deletes the one before it and merges newer leader work', 'edit-before', 'later', false],
      ['edits the line, deletes the one after it and merges newer leader work', 'edit-after', 'later', false],
      ['takes the line out', 'out', 'none', true],
      ['takes the line out and merges newer leader work', 'out', 'later', true],
    ])('handles a worker that %s', async (_name, how, then, expected) => {
      const cwd = fixture.workers[0]!.worktreePath;
      const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
      const body = (added: string[] = [], without?: number): string => (
        `${lines.flatMap((line, i) => [...(i === 5 ? added : []), ...(i === without ? [] : [line])]).join('\n')}\n`
      );
      const mine = how === 'out' ? body() : body(['const limit = 250; // worker'], { 'edit-before': 4, 'edit-after': 5 }[how]);
      commit(config.repoRoot, 'x.ts', body());
      git(cwd, 'reset', '--hard', config.leaderBranch);
      const base = fixture.getBranchSha(config.leaderBranch);
      let handle = await start(base);
      const dropped = commit(config.repoRoot, 'x.ts', body(['const limit = 100;']));
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      commit(cwd, 'newer.txt', 'newer work\n');
      commit(cwd, 'x.ts', mine);
      if (then === 'squash') {
        git(cwd, 'reset', '--soft', dropped);
        git(cwd, 'commit', '-m', 'Squash the work');
      }
      git(config.repoRoot, 'reset', '--hard', base);
      if (then === 'later') {
        commit(config.repoRoot, 'later.txt', 'later\n');
        if (spawnSync('git', ['merge', '--no-edit', config.leaderBranch], { cwd }).status !== 0) {
          writeFileSync(join(cwd, 'x.ts'), mine);
          git(cwd, 'commit', '--no-edit', '-a');
        }
      }
      if (restart) {
        await handle.drainAndStop();
        handle = await start(base);
      }
      await poll(handle);

      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body().trim());
      expect(leaderFiles().includes('newer.txt')).toBe(expected);
      expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    });
  });

  describe.each([false, true])('after the leader added a line, the worker edited it and the leader removed it again, with a restart: %s', (restart) => {
    it.each([
      ['keeps the edited line', false, [], 'const limit = 100;', 'const limit = 250;'],
      ['keeps the edited line, where another function has the same name', false, ['function other() {', '  const limit = 5;', '}'], 'const limit = 100;', 'const limit = 250;'],
      ['takes the line out', true, [], 'const limit = 100;', 'const limit = 250;'],
      ['keeps an edited value-only line whose shared words are a minority', false, [], 'timeout: 100;', 'timeout: 250;'],
    ] as Array<[string, boolean, string[], string, string]>)('handles a worker that %s', async (_name, expected, rest, droppedLine, editedLine) => {
      const cwd = fixture.workers[0]!.worktreePath;
      const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
      const body = (added: string[] = []): string => (
        `${[...lines.flatMap((line, i) => [...(i === 5 ? added : []), line]), ...rest].join('\n')}\n`
      );
      const edited = body([editedLine]);
      commit(config.repoRoot, 'x.ts', body());
      git(cwd, 'reset', '--hard', config.leaderBranch);
      const base = fixture.getBranchSha(config.leaderBranch);
      let handle = await start(base);
      commit(config.repoRoot, 'x.ts', body([droppedLine]));
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      if (!expected) commit(cwd, 'x.ts', edited);
      commit(config.repoRoot, 'x.ts', body());
      if (spawnSync('git', ['merge', '--no-edit', config.leaderBranch], { cwd }).status !== 0) {
        writeFileSync(join(cwd, 'x.ts'), edited);
        git(cwd, 'commit', '--no-edit', '-a');
      }
      commit(cwd, 'worker.txt', 'worker work\n');
      git(config.repoRoot, 'reset', '--hard', base);
      if (restart) {
        await handle.drainAndStop();
        handle = await start(base);
      }
      await poll(handle);

      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body().trim());
      expect(leaderFiles().includes('worker.txt')).toBe(expected);
      expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    });
  });

  it('releases a worker that adds another JSON property where the leader added and removed one', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (property?: string): string => `{\n  "name": "app",${property ? `\n  ${property}` : ''}\n  "enabled": true\n}\n`;
    commit(config.repoRoot, 'config.json', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.json', body('"timeout": 100,'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'config.json', body());
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'config.json', body('"retries": 3,'));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:config.json`)).toBe(body('"retries": 3,').trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['and the amend adds a file', true, false],
    ['and the worker edits the line after it', false, true],
    ['and the amend adds a file and the worker edits the line after it', true, true],
    ['and neither happens', false, false],
  ])('merges a worker with a `}` in its own file when the leader amends a function %s', async (_name, added, near) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (value?: string, edited?: number): string => `${[
      ...(value ? ['function limit() {', `  return ${value};`, '}'] : []),
      ...lines.map((line, i) => (i === edited ? 'const own = true;' : line)),
    ].join('\n')}\n`;
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body('100'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body('100', near ? 0 : 9));
    commit(cwd, 'newer.txt', 'function mine() {\n  ownWork();\n}\n');
    writeFileSync(join(config.repoRoot, 'x.ts'), body('200'));
    if (added) writeFileSync(join(config.repoRoot, 'added.ts'), 'added();\n');
    git(config.repoRoot, 'add', '-A', '.');
    git(config.repoRoot, 'commit', '--amend', '--no-edit');
    expect(spawnSync('git', ['merge', '--no-edit', config.leaderBranch], { cwd }).status).not.toBe(0);
    const mine = body('200', near ? 0 : 9);
    writeFileSync(join(cwd, 'x.ts'), mine);
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '--no-edit');
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(mine.trim());
    expect(leaderFiles()).toContain('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['has a new function where the dropped one was', ['function mine() {', '  work();', '  return null;', '}'], true],
    ['keeps an edited form of the dropped function', ['function draft() {', '  const draftLimit = 6;', '}'], false],
    ['keeps one line of the dropped function', ['  const draftLimit = 5;'], false],
    ['has one line of the dropped function in another file', [], false, 'const draftLimit = 5;\n'],
    ['has a line of its own in another file', [], true, 'return null;\n'],
  ] as Array<[string, string[], boolean, string?]>)('when the leader amends a function away, handles a worker that %s', async (_name, own, expected, moved) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (limit: number, ...tail: string[]): string => (
      [`const limit = ${limit};`, ...Array.from({ length: 9 }, (_, i) => `const line${i} = ${i};`), ...tail, ''].join('\n')
    );
    commit(config.repoRoot, 'common.ts', 'function common() {\n  return null;\n}\n');
    commit(config.repoRoot, 'x.ts', body(1));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const handle = await start(fixture.getBranchSha(config.leaderBranch));
    commit(config.repoRoot, 'x.ts', body(3, 'function draft() {', '  const draftLimit = 5;', '  return null;', '}'));
    mergeLeader(cwd);
    commit(cwd, 'x.ts', body(3, ...own));
    if (moved) commit(cwd, 'moved.ts', moved);
    writeFileSync(join(config.repoRoot, 'x.ts'), body(2));
    git(config.repoRoot, 'commit', '--amend', '--no-edit', '-a');
    expect(() => git(cwd, 'merge', '--no-edit', config.leaderBranch)).toThrow();
    writeFileSync(join(cwd, 'x.ts'), body(2, ...own));
    git(cwd, 'commit', '--no-edit', '-a');
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe((expected ? body(2, ...own) : body(2)).trim());
    expect(leaderFiles().includes('moved.ts')).toBe(expected && moved !== undefined);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    forgetActive();
  });

  describe.each([false, true])('with another dropped commit that the worker reverted: %s', (extra) => {
    it.each([
      ['keeps an edited form of an added line', 'added', false, false],
      ['keeps an edited form of an added line and squashes its work', 'added', true, false],
      ['keeps the removal of a blank line and edits the next line', 'blank', false, false],
      ['keeps an edited form of a replaced line', 'replaced', false, false],
      ['takes the line out and edits a line far from it', 'none', false, true],
      ['takes a replaced line back and edits the next line', 'next', false, true],
      ['has a new function where the dropped one was', 'function', false, true],
      ['keeps only the added line without words and edits the next line', 'signs', false, false],
      ['keeps only one added line and edits the next line', 'notes', false, false],
      ['keeps only the added line of spaces, with more of them, and edits the next line', 'spaces', false, false],
      ['takes the line out and adds one with another name', 'otherName', false, true],
      ['keeps an edited form of an added list entry', 'entry', false, false],
      ['keeps edited forms of two added list entries', 'entries', false, false],
      ['takes the list entry out and keeps its own one beside it', 'ownEntry', false, true],
    ])('when the leader drops a change together with its undo, handles a worker that %s', async (_name, how, squash, expected) => {
      const cwd = fixture.workers[0]!.worktreePath;
      const lines = Array.from({ length: 12 }, (_, i) => (i === 5 ? '' : `const line${i} = ${i};`));
      const body = (edits: Record<number, string[]> = {}): string => `${lines.flatMap((line, i) => edits[i] ?? [line]).join('\n')}\n`;
      const [dropped, mine, earlier] = ({
        added: [body({ 3: ['const limit = 100;', lines[3]!] }), body({ 3: ['const limit = 250;', lines[3]!] })],
        blank: [body({ 5: [] }), body({ 5: [], 6: ['const line6 = 60;'] })],
        replaced: [body({ 3: ['const line3 = 30;'] }), body({ 3: ['const line3 = 33;'] })],
        none: [body({ 3: ['const limit = 100;', lines[3]!] }), body({ 9: ['const line9 = 90;'] })],
        function: [
          body({ 11: [lines[11]!, 'function draft() {', '  const draftLimit = 5;', '  return null;', '}'] }),
          body({ 11: [lines[11]!, 'function mine() {', '  work();', '  return null;', '}'] }),
        ],
        next: [body({ 3: ['const line3 = 30;'] }), body({ 4: ['const line4 = 40;'] })],
        notes: [body({ 3: ['notes', ';;', lines[3]!] }), body({ 3: ['notes', 'const line3 = 33;'] })],
        signs: [body({ 3: ['notes', ';;', lines[3]!] }), body({ 3: [';;', 'const line3 = 33;'] })],
        spaces: [body({ 3: ['notes', '  ', lines[3]!] }), body({ 3: ['    ', 'const line3 = 33;'] })],
        otherName: [body({ 3: ['const limit = 100;', lines[3]!] }), body({ 3: ['const other = 7;', lines[3]!] })],
        entry: [body({ 3: ['- fast', lines[3]!] }), body({ 3: ['- slow', lines[3]!] })],
        entries: [body({ 3: ['- fast', '- cheap', lines[3]!] }), body({ 3: ['- slow', '- costly', lines[3]!] })],
        ownEntry: [
          body({ 3: ['- fast', lines[3]!] }), body({ 3: ['- lint', lines[3]!] }), body({ 3: ['- fast', '- lint', lines[3]!] }),
        ],
      } as Record<string, [string, string, string?]>)[how]!;
      commit(config.repoRoot, 'common.ts', 'function common() {\n  return null;\n}\n');
      commit(config.repoRoot, 'x.ts', body());
      git(cwd, 'reset', '--hard', config.leaderBranch);
      const base = fixture.getBranchSha(config.leaderBranch);
      const handle = await start(base);
      commit(config.repoRoot, 'x.ts', dropped);
      mergeLeader(cwd);
      commit(cwd, 'newer.txt', 'newer work\n');
      commit(config.repoRoot, 'x.ts', body());
      const other = extra ? commit(config.repoRoot, 'extra.txt', 'another dropped commit\n') : undefined;
      if (earlier) {
        commit(cwd, 'x.ts', earlier);
        expect(() => git(cwd, 'merge', '--no-edit', config.leaderBranch)).toThrow(); // Its own entry is right next to the removed one.
      } else git(cwd, 'merge', '--no-edit', '--no-commit', config.leaderBranch);
      writeFileSync(join(cwd, 'x.ts'), mine);
      git(cwd, 'commit', '--no-edit', '-a');
      if (squash) {
        git(cwd, 'reset', '--soft', config.leaderBranch);
        git(cwd, 'commit', '-m', 'Squash the work');
      }
      if (other) git(cwd, 'revert', '--no-edit', other);
      git(config.repoRoot, 'reset', '--hard', base);
      await poll(handle);

      expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe((expected ? mine : body()).trim());
      expect(leaderFiles().includes('newer.txt')).toBe(expected);
      expect(leaderFiles()).not.toContain('extra.txt');
      expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
    });
  });

  it.each([
    ['keeps one line of the block', [1], false, false],
    ['keeps one short line of the block', [2], false, false],
    ['keeps one line of the block and squashes its work', [1], true, false],
    ['keeps no line of the block and edits another line', [], false, true],
    ['keeps no line of the block and adds a function with the same `}`', 'function', false, true],
    ['keeps no line of the block, edits another line and squashes its work', [], true, true],
  ])('when the leader drops a commit that added a block together with its undo, handles a worker that %s', async (_name, kept, squash, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const block = ['function block() {', 'const block1 = 1;', 'y = 2;', '}'];
    const body = (added: string[] = [], last = 'const line11 = 11;'): string => (
      `${[...Array.from({ length: 11 }, (_, i) => (i === 5 ? [`const line${i} = ${i};`, ...added] : [`const line${i} = ${i};`])).flat(), last].join('\n')}\n`
    );
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body(block));
    mergeLeader(cwd);
    commit(cwd, 'newer.txt', 'newer work\n');
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'merge', '--no-edit', '--no-commit', config.leaderBranch);
    const mine = kept === 'function' ? body([], 'function own() {\n  ownWork();\n}')
      : body(block.filter((_, i) => (kept as number[]).includes(i)), 'const line11 = 110;');
    writeFileSync(join(cwd, 'x.ts'), mine);
    git(cwd, 'commit', '--no-edit', '-a');
    if (squash) {
      git(cwd, 'reset', '--soft', config.leaderBranch);
      git(cwd, 'commit', '-m', 'Squash the work');
    }
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe((expected ? mine : body()).trim());
    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([false, true])('releases a never-merged worker that inherited a dropped commit after the leader restores it, with a restart: %s', async (restart) => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'x.ts', 'before\n');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    let handle = await start(base);
    const dropped = commit(config.repoRoot, 'x.ts', 'before\ndropped\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'worker.txt', 'worker work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    if (restart) {
      await handle.drainAndStop();
      handle = await start(base);
      await poll(handle);
    }
    expect(leaderFiles()).not.toContain('worker.txt');
    git(config.repoRoot, 'reset', '--hard', dropped);
    await poll(handle);

    expect(leaderFiles()).toContain('worker.txt');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([false, true])('releases a held worker when the leader has a copy of the dropped commit, with a restart before: %s', async (restart) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    let handle = await start(base);
    const dropped = commit(config.repoRoot, 'dropped.txt', 'dropped\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'own.txt', 'own work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    if (restart) {
      await handle.drainAndStop();
      handle = await start(base);
      await poll(handle);
    }
    expect(leaderFiles()).not.toContain('own.txt');

    commit(config.repoRoot, 'newer.txt', 'newer\n');
    git(config.repoRoot, 'cherry-pick', dropped);
    await poll(handle);
    expect(leaderFiles()).toContain('own.txt');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['reverted the dropped work', false, true, false, false, undefined, true],
    ['reverted the dropped work, after a restart', false, true, false, true, undefined, true],
    ['did not revert the dropped work', false, false, false, false, undefined, false],
    ['reverted the work but not the leader commit', true, true, false, false, undefined, false],
    ['reverted the work and the leader commit', true, true, true, false, undefined, true],
    ['reverted the work but keeps its line in another file', false, true, false, false, 'sender work\n', false],
  ])('with an old leader merge commit, handles a worker that %s', async (_name, leaderOwn, revertWork, revertOwn, restart, moved, expected) => {
    const [sender, receiver] = fixture.workers;
    const cwd = receiver!.worktreePath;
    const first = fixture.getBranchSha(config.leaderBranch);
    let handle = await start(first);
    const base = commit(config.repoRoot, 'leader-base.txt', 'stays\n');
    const work = commit(sender!.worktreePath, 'sender.txt', 'sender work\n');
    await handle.pollOnce();
    expect(git(config.repoRoot, 'rev-list', '--parents', '-n', '1', config.leaderBranch).split(' ')).toHaveLength(3);
    const own = leaderOwn ? commit(config.repoRoot, 'leader-own.txt', 'leader own work\n') : undefined;
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    await handle.pollOnce();
    git(config.repoRoot, 'reset', '--hard', base);
    await handle.pollOnce();
    if (own && revertOwn) git(cwd, 'revert', '--no-edit', own);
    if (revertWork) git(cwd, 'revert', '--no-edit', work);
    if (moved) commit(cwd, 'moved.txt', moved);
    commit(cwd, 'receiver.txt', 'own work\n');
    if (restart) {
      await handle.drainAndStop();
      handle = await start(first);
    }
    await poll(handle);

    expect(leaderFiles().includes('receiver.txt')).toBe(expected);
    expect(leaderFiles()).not.toContain('sender.txt');
    expect(leaderFiles()).not.toContain('leader-own.txt');
    expect(leaderFiles()).not.toContain('moved.txt');
    const { unmerged } = await handle.drainAndStop();
    expect(unmerged.some(({ workerName }) => workerName === receiver!.name)).toBe(!expected);
  });
});

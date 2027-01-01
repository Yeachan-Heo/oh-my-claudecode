// The leader drops a list entry or an empty file, and the history of the worker tells whether it still has an edited form of it.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const list = (...entries: string[]): string => `first line of the file\n${entries.map((entry) => `${entry}\n`).join('')}last line of the file\n`;

const far = Array.from({ length: 24 }, (_, i) => `const value${i} = ${i};`);

describe('dropped leader work in the history of a worker', () => {
  useDroppedCommitFixture();

  /**
   * The leader makes `path` from `before` (no file if undefined) into `dropped`, undoes that, and is reset to where it began. The worker
   * has the change, commits each of `edits`, merges the undo and resolves it to `kept`, and commits each of `later` (undefined deletes the file).
   */
  async function run(path: string, before: string | undefined, dropped: string, edits: string[], kept: string | undefined, later: Array<string | undefined>, squash = false) {
    const cwd = fixture.workers[0]!.worktreePath;
    if (before !== undefined) commit(config.repoRoot, path, before);
    else commit(config.repoRoot, 'other.txt', 'other\n');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, path, dropped);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (before !== undefined) commit(config.repoRoot, path, before);
    else {
      git(config.repoRoot, 'rm', '-q', path);
      git(config.repoRoot, 'commit', '-m', 'Remove it');
    }
    for (const edit of edits) commit(cwd, path, edit);
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker resolves it below.
    }
    if (kept === undefined) git(cwd, 'rm', '-qf', '--ignore-unmatch', '--', path);
    else {
      writeFileSync(join(cwd, path), kept);
      git(cwd, 'add', '-A', '.');
    }
    git(cwd, 'commit', '-m', 'Merge the leader');
    for (const text of later) {
      if (text !== undefined) commit(cwd, path, text);
      else {
        git(cwd, 'rm', '-q', path);
        git(cwd, 'commit', '-m', 'Delete the file');
      }
    }
    if (squash) {
      git(cwd, 'reset', '--soft', config.leaderBranch);
      git(cwd, 'commit', '--allow-empty', '-m', 'Squash the work');
    }
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    return merged ? 'merged' : 'held';
  }

  it.each([
    ['a heading with another word', list(), list('# Fast mode'), [list('# Slow mode')], list('# Slow mode'), []],
    ['a heading that it wrote anew in its place', list(), list('# Fast'), [list('# Slow')], list('# Slow'), []],
    ['a call that it replaced with another one', list(), list('enableFast();'), [list('enableSlow();')], list('enableSlow();'), []],
    ['a call that it replaced with a tagged-template one', list(), list('enableFast();'), [list('enableSlow`slow`;')], list('enableSlow`slow`;'), []],
    ['a call that it replaced with another one twice', list(), list('enableFast();'), [list('setMode(1);'), list('await useSlow("a", 2);')],
      list('await useSlow("a", 2);'), []],
    ['a call that it replaced with one over several lines', list(), list('enableFast();'), [list('enableSlow(', '  250,', ');')],
      list('enableSlow(', '  250,', ');'), []],
    ['a call that it replaced with one before a comment', list(), list('enableFast();'), [list('enableSlow(); // use the slow mode')], list('enableSlow(); // use the slow mode'), []],
    ['a call before a comment that it replaced with another one', list(), list('enableFast(); // now'), [list('enableSlow();')], list('enableSlow();'), []],
    ['a call that it replaced with one after a short condition', list(), list('enableFast();'), [list('ready && enableSlow();')], list('ready && enableSlow();'), []],
    ['a call that it replaced with one that handles its error', list(), list('enableFast();'), [list('enableSlow().catch(() => undefined);')], list('enableSlow().catch(() => undefined);'), []],
    ['a call that it replaced with a returned one over several lines', list(), list('enableFast();'), [list('return enableSlow(', '  250,', ');')],
      list('return enableSlow(', '  250,', ');'), []],
    ['a call that it replaced with one of an optional object', list(), list('enableFast();'), [list('await client?.start<Slow>();')],
      list('await client?.start<Slow>();'), []],
    ['a call over several lines that it replaced with a short one', list(), list('enableFast(', '  100,', ');'), [list('enableSlow();')],
      list('enableSlow();'), []],
    ['a call that it replaced with one under a condition', list(), list('enableFast();'), [list('if (isReady()) void enableSlow();')],
      list('if (isReady()) void enableSlow();'), []],
    ['a call that it replaced with one under a braced condition', list(), list('enableFast();'), [list('if (ready) { enableSlow(); }')],
      list('if (ready) { enableSlow(); }'), []],
    ['a call that it replaced with one under a braced loop', list(), list('enableFast();'), [list('foreach ($modes as $mode) { enableSlow(); }')],
      list('foreach ($modes as $mode) { enableSlow(); }'), []],
    ['a call that it replaced with one whose result it keeps', list(), list('enableFast();'), [list('const handle = enableSlow();')],
      list('const handle = enableSlow();'), []],
    ['a separator that it replaced with another one', list(), list('========'), [list('--------')], list('--------'), []],
    ['an expression with other names', list(), list('fast && ready();'), [list('slow && done();')], list('slow && done();'), []],
    ['a line that it moved and then edited', list('one line of text', 'two lines of text'), list('one line of text', 'leader work here', 'two lines of text'),
      [list('leader work here', 'one line of text', 'two lines of text'), list('one line of text', 'worker work here', 'two lines of text')],
      list('one line of text', 'worker work here', 'two lines of text'), []],
    ['a line that it gave another name', list(), list('const limit = readLimit(100);'), [list('const maximum = readLimit(250);')],
      list('const maximum = readLimit(250);'), []],
    ['a setting that it edited twice', list(), list('mode: fast'), [list('mode: medium'), list('mode: slow')], list('mode: slow'), []],
    ['a setting that it turned into a comment and set again', list(), list('mode: fast'), [list('# mode: fast'), list('mode: slow')], list('mode: slow'), []],
    ['a setting that it edited while it added one above', list(), list('mode: fast'), [list('size: big', 'mode: slow')], list('size: big', 'mode: slow'), []],
    ['a short name that it moved far away and then edited', list(...far), list('fast()', ...far), [list(...far, 'fast()'), list(...far, 'slow()')],
      list(...far, 'slow()'), []],
    ['a heading that it moved far away and then edited', list(...far), list('# Fast mode', ...far), [list(...far, '# Fast mode'), list(...far, '# Slow mode')],
      list(...far, '# Slow mode'), []],
    ['an entry that it moved far away and then edited', list(...far), list('- fast', ...far), [list(...far, '- fast'), list(...far, '- slow')],
      list(...far, '- slow'), []],
    ['a bare entry that it moved far away and then edited', list(...far), list('  fast,', ...far),
      [list(...far, '  fast,'), list(...far, '  slow,')], list(...far, '  slow,'), []],
    ['an entry that it edited twice', list(), list('- fast'), [list('- medium'), list('- slow')], list('- slow'), []],
    ['an entry of a JSON array', list(), list('  "fast",'), [list('  "slow",')], list('  "slow",'), []],
    ['an entry of a JSON array that it replaced with a call', list(), list('  "fast",'), [list('  slowMode(),')], list('  slowMode(),'), []],
    ['an entry of a JSON array that got a comment', list(), list('  "fast",'), [list('  "slow", // rationale')], list('  "slow", // rationale'), []],
    ['an entry with a comment before its comma', list(), list('  "fast" /* a */,'), [list('  "slow" /* b */,')], list('  "slow" /* b */,'), []],
    ['a bare entry that got a comment', list(), list('  fast,'), [list('  slow, # rationale')], list('  slow, # rationale'), []],
    ['a number in a JSON array', list(), list('  100,'), [list('  250,')], list('  250,'), []],
    ['a bare entry of a list', list(), list('  fast,'), [list('  slow,')], list('  slow,'), []],
    ['the last entry, which got a comma for a new one', list('  "a",'), list('  "a",', '  "fast"'), [list('  "a",', '  "slow"')],
      list('  "a",', '  "slow"'), [list('  "a",', '  "slow",', '  "mine"')]],
    ['an entry below own new lines', list(), list('- fast'), [list('- own one', '- own two', '- fast'), list('- own one', '- own two', '- slow')],
      list('- own one', '- own two', '- slow'), []],
    ['an entry that it edited and moved while it replaced another one', list('- keep'), list('- fast', '- keep'),
      [list('- own', '- slow'), list('- slow')], list('- slow'), []],
    ['a heading that it edited and moved while it replaced another one', list('# Keep'), list('# Fast', '# Keep'),
      [list('# Own', '# Slow'), list('# Slow')], list('# Slow'), []],
    ['an entry that it edited while it added one below', list(), list('- fast'), [list('- slow', '- own')], list('- slow', '- own'), []],
    ['an entry that it edited while it added one above', list(), list('- fast'), [list('- own', '- slow')], list('- own', '- slow'), []],
    ['an entry that it edited while it added a comment', list(), list('- fast'), [list('# why', '- slow')], list('# why', '- slow'), []],
    ['a JSON entry that it edited while it added one', list(), list('  "fast",'), [list('  "slow",', '  "own",')], list('  "slow",', '  "own",'), []],
    ['an entry that it edited while it removed the one above', list('- keep'), list('- keep', '- fast'), [list('- slow')], list('- slow'), []],
    ['a dropped entry that it edited with another one and then removed that one', list('- keep'), list('- fast', '- keep'),
      [list('- own', '- slow'), list('- slow')], list('- slow'), []],
    ['a final boolean in a JSON array', list(), list('  true'), [list('  false')], list('  false'), []],
    ['a final null in a JSON array', list(), list('  null'), [list('  "slow"')], list('  "slow"'), []],
    ['a final bare entry of a list', list(), list('  fast'), [list('  slow')], list('  slow'), []],
    ['a last entry that it replaced with an expression below a comment', list(), list('  "fast"'), [list('  // Not the fast one', '  !SLOW_MODE')],
      list('  // Not the fast one', '  !SLOW_MODE'), []],
    ['an entry that it replaced with a last expression below a comment', list(), list('  "fast",'), [list('  // Not the fast one', '  !SLOW_MODE')],
      list('  // Not the fast one', '  !SLOW_MODE'), []],
    ['an array in a JSON array', list(), list('  [1, 2],'), [list('  [3, 4],')], list('  [3, 4],'), []],
    ['an object in a JSON array', list(), list('  { "a": 1 },'), [list('  { "b": 2 },')], list('  { "b": 2 },'), []],
    ['an empty file that it filled', undefined, '', ['own text\n'], 'own text\n', []],
    ['a nonempty file that it emptied', undefined, 'some content\n', [''], '', []],
  ] as Array<[string, string | undefined, string, string[], string | undefined, string[]]>)(
    'holds a worker that still has %s', async (_name, ...args) => {
      expect(await run('data.txt', ...args)).toBe('held');
    },
  );

  it.each([
    ['edited an equal entry elsewhere, and wrote its own entry after the undo', list('- keep', '- fast'), list('- fast', '- keep', '- fast'),
      [], list('- keep', '- fast'), [list('- keep', '- slow'), list('- slow', '- keep', '- slow')]],
    ['replaced a line with its own one that uses the name', list('one', 'two', 'three', 'const limit = 5;'),
      list('const limit = 100;', 'one', 'two', 'three', 'const limit = 5;'), [list('const size = limit;', 'one', 'two', 'three', 'const limit = 5;')],
      list('const size = limit;', 'one', 'two', 'three', 'const limit = 5;'), []],
    ['wrote another call itself after the undo', list(), list('enableFast();'), [], list(), [list('enableSlow();')]],
    ['wrote a call over several lines itself after the undo', list(), list('enableFast();'), [], list(), [list('enableSlow(', '  250,', ');')]],
    ['replaced a call with its own method', list(), list('enableFast();'), [list('stop(code) {', '  this.code = code;', '}')],
      list('stop(code) {', '  this.code = code;', '}'), []],
    ['replaced a call with a comment that names one', list(), list('enableFast();'), [list('// see stop(code)')], list('// see stop(code)'), []],
    ['replaced a call with a text in brackets', list(), list('enableFast();'), [list('The other mode (see below).')],
      list('The other mode (see below).'), []],
    ['wrote a call with a comment itself after the undo', list(), list('enableFast();'), [], list(), [list('enableSlow(); // mine')]],
    ['replaced a function with its own one', list(), list('function runFast() { return 100; }'), [list('function stop() { return 7; }')],
      list('function stop() { return 7; }'), []],
    ['set the same name to another number after the undo', list(), list('timeout: 100'), [], list(), [list('timeout: 250')]],
    ['wrote a similar line itself after the undo', list(), list('const limit = 100;'), [], list(), [list('const limit = 250; // mine')]],
    ['wrote a similar heading itself after the undo', list(), list('# Fast mode'), [], list(), [list('# Slow mode')]],
    ['moved a heading far away, and wrote a similar one there after the undo', list(...far), list('# Fast mode', ...far), [list(...far, '# Fast mode')],
      list(...far), [list(...far, '# Slow mode')]],
    ['moved an entry far away, and wrote a similar one there after the undo', list(...far), list('- fast', ...far), [list(...far, '- fast')],
      list(...far), [list(...far, '- slow')]],
    ['set the same name itself after the undo', list(), list('mode: fast'), [], list(), [list('mode: slow')]],
    ['wrote another separator itself after the undo', list(), list('========'), [], list(), [list('--------')]],
    ['deleted the file after the undo and made it again with the same name set', list(), list('mode: fast'), [], list(),
      [undefined, list('mode: slow')]],
    ['replaced a last entry with two comments', list(), list('  "fast"'), [list('  // none', '  // yet')], list('  // none', '  // yet'), []],
    ['wrote its own JSON entry after the undo', list(), list('  "fast",'), [], list(), [list('  "slow",')]],
    ['replaced the entry with a comment, and wrote two of its own later', list(), list('- fast'), [list('# note')], list('# note'),
      [list('# note', '- slow', '- own')]],
    ['wrote its own JSON entry with a comment after the undo', list(), list('  "fast",'), [], list(), [list('  "slow", // mine')]],
    ['wrote two entries of its own after the undo', list(), list('- fast'), [], list(), [list('- slow', '- own')]],
    ['wrote its own final boolean after the undo', list(), list('  true'), [], list(), [list('  false')]],
    ['made its own file after the undo of an empty one', undefined, '', ['own text\n'], undefined, ['own text\n']],
    ['deleted a nonempty file and made it empty itself after the undo', undefined, 'some content\n', [], undefined, ['']],
  ] as Array<[string, string | undefined, string, string[], string | undefined, Array<string | undefined>]>)(
    'merges a worker that %s', async (_name, ...args) => {
      expect(await run('data.txt', ...args)).toBe('merged');
    },
  );

  it.each([
    ['holds a worker that edited a setting', 'mode: fast', ['mode: slow'], 'mode: slow', [], 'held'],
    ['holds a worker that edited an entry', '- fast', ['- slow'], '- slow', [], 'held'],
    ['holds a worker that edited a heading', '# Fast mode', ['# Slow mode'], '# Slow mode', [], 'held'],
    ['merges a worker that set the name itself after the undo', 'mode: fast', [], undefined, ['mode: slow'], 'merged'],
    ['merges a worker that set a number itself after the undo', 'timeout: 100', [], undefined, ['timeout: 250'], 'merged'],
  ] as Array<[string, string, string[], string | undefined, string[], string]>)(
    'after a squash, %s', async (_name, dropped, edits, kept, later, expected) => {
      const text = (line?: string): string => (line === undefined ? list() : list(line));
      expect(await run('data.txt', list(), list(dropped), edits.map(text), text(kept), later.map(text), true)).toBe(expected);
    },
  );

  it.each([
    ['holds a worker that has it only as a renamed copy', true],
    ['merges a worker that made the copied file itself', false],
  ])('after the leader dropped an empty file, %s', async (_name, inherited) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'data.txt', '');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(config.repoRoot, 'rm', '-q', 'data.txt');
    git(config.repoRoot, 'commit', '-m', 'Remove it');
    if (!inherited) {
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      commit(cwd, 'other.txt', 'other work\n');
    }
    commit(cwd, 'data.txt', 'own text\n');
    commit(cwd, 'copy.txt', 'own text\n');
    git(cwd, 'rm', '-q', 'data.txt');
    git(cwd, 'commit', '-m', 'Keep the copy');
    git(cwd, 'mv', 'copy.txt', 'renamed.txt');
    git(cwd, 'commit', '-m', 'Rename the copy');
    if (inherited) git(cwd, 'merge', '--no-edit', config.leaderBranch);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    expect(leaderFiles().includes('renamed.txt')).toBe(!inherited);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(inherited ? 1 : 0);
  });

  it.each([
    ['holds a worker that still has it in a renamed file', true, '', ['edited', 'second']],
    ['holds a worker that still has it, with spaces, in a renamed file', true, '  ', ['first', 'edited']],
    ['merges a worker that took it out and renamed the file', false, '', ['edited', 'second']],
  ])('after the leader dropped a blank line of a YAML text, %s', async (_name, keeps, blankLine, edited) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const text = (blank: boolean, [first, second]: string[] = ['first', 'second']): string => [
      'text: |', `  ${first}`, ...(blank ? [blankLine] : []), `  ${second}`, ...Array.from({ length: 12 }, (_, i) => `key${i}: ${i}`), '',
    ].join('\n');
    commit(config.repoRoot, 'x.yaml', text(false));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.yaml', text(true));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'x.yaml', text(false));
    git(cwd, 'mv', 'x.yaml', 'renamed.yaml');
    commit(cwd, 'renamed.yaml', text(keeps, edited));
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker resolves it below.
    }
    writeFileSync(join(cwd, 'renamed.yaml'), text(keeps, edited));
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '-m', 'Merge the leader');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    expect(leaderFiles().includes('renamed.yaml')).toBe(!keeps);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(keeps ? 1 : 0);
  });
});

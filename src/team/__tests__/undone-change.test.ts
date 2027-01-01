import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dropsLinesOf, editsPlaceOf, keepsLinesOf, movesLinesOf, remerge } from '../undone-change.js';

const LINES = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
const text = (edits: Record<number, string> = {}): string => (
  LINES.map((line, index) => edits[index + 1] ?? line).join('\n') + '\n'
);

describe('remerge', () => {
  let repo: string;
  let base: string;

  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: 'pipe' }).trim();
  const commit = (files: Record<string, string | Buffer>): string => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  /** The worker's commit, then the leader with a copy of it. */
  const copied = (change: () => string): string => {
    git('checkout', '-q', '-b', 'worker', base);
    const work = change();
    git('checkout', '-q', 'lead');
    commit({ 'leader.txt': 'leader\n' });
    git('cherry-pick', work);
    return work;
  };
  const revert = () => git('revert', '--no-edit', 'HEAD');
  const move = (from: string, to: string) => {
    git('mv', from, to);
    git('commit', '-q', '-m', 'move');
  };
  /** Compares the answer with a real merge, which must succeed. */
  const undone = (work: string): boolean => {
    const leader = git('rev-parse', 'lead');
    const answer = remerge(repo, base, work, leader) === 'altered';
    git('checkout', '-q', '--detach', leader);
    git('merge', '-q', '--no-edit', work);
    expect(git('diff', '--name-only', leader, 'HEAD') !== '').toBe(answer);
    git('checkout', '-q', 'lead');
    return answer;
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'omc-undone-test-'));
    git('init', '-q', '-b', 'lead');
    git('config', 'user.name', 't');
    git('config', 'user.email', 't@t');
    git('config', 'commit.gpgsign', 'false');
    base = commit({ 'src/a.txt': text(), 'src/other.txt': 'other\n' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(repo, { recursive: true, force: true });
  });

  it('finds an undone change behind a file the leader renamed', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    revert();
    move('src/a.txt', 'src/b.txt');
    expect(undone(work)).toBe(true);
  });

  it('finds an undone change behind a directory the leader renamed', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    revert();
    move('src', 'lib');
    expect(undone(work)).toBe(true);
  });

  it('finds an undone rename of the worker in a file the leader edited', () => {
    const work = copied(() => {
      move('src/a.txt', 'src/b.txt');
      return git('rev-parse', 'HEAD');
    });
    revert();
    commit({ 'src/a.txt': text({ 2: 'LEADER' }) });
    expect(undone(work)).toBe(true);
  });

  it('accepts a copy that the leader kept and then renamed or edited elsewhere', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    move('src/a.txt', 'src/b.txt');
    expect(undone(work)).toBe(false);
    commit({ 'src/b.txt': text({ 2: 'LEADER', 14: 'WORKER' }) });
    expect(undone(work)).toBe(false);
  });

  it('does not count a conflict, but counts another file that comes back next to it', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    revert();
    commit({ 'src/a.txt': text({ 14: 'LEADER' }) });
    expect(remerge(repo, base, work, git('rev-parse', 'lead'))).toBe('conflict');

    git('checkout', '-q', 'worker');
    const more = commit({ 'src/new.txt': 'new\n' });
    expect(remerge(repo, base, more, git('rev-parse', 'lead'))).toBe('altered');
  });

  it('reports undone binary content and accepts a binary conflict', () => {
    const work = copied(() => commit({ 'src/image': Buffer.from([0, 1, 2]) }));
    expect(undone(work)).toBe(false);
    commit({ 'src/image': Buffer.from([0, 9, 9]) });
    expect(remerge(repo, base, work, git('rev-parse', 'lead'))).toBe('conflict');
    git('rm', '-q', 'src/image');
    git('commit', '-q', '-m', 'remove');
    expect(undone(work)).toBe(true);
  });

  it('answers when Git refuses bare repositories it was not told about', () => {
    const home = join(repo, '.git', 'home');
    mkdirSync(home);
    writeFileSync(join(home, '.gitconfig'), '[safe]\n\tbareRepository = explicit\n');
    for (const name of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(name, home);
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    expect(undone(work)).toBe(false);
    revert();
    expect(undone(work)).toBe(true);
  });

  /** The leader reverts its copy and edits the same line, so only a merge driver can settle the merge. */
  const sameLine = (setUp: () => void, path = 'src/a.txt'): string => {
    setUp();
    base = commit({});
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    revert();
    if (path !== 'src/a.txt') move('src/a.txt', path);
    commit({ [path]: text({ 14: 'LEADER' }) });
    return work;
  };

  it.each<[string, () => void]>([
    ['the tree', () => writeFileSync(join(repo, '.gitattributes'), 'a.txt merge=union\n')],
    ['info/attributes', () => {
      mkdirSync(join(repo, '.git', 'info'), { recursive: true });
      writeFileSync(join(repo, '.git', 'info', 'attributes'), 'a.txt merge=union\n');
    }],
    ['core.attributesFile', () => {
      writeFileSync(join(repo, '.git', 'user-attributes'), 'a.txt merge=union\n');
      git('config', 'core.attributesFile', join(repo, '.git', 'user-attributes'));
    }],
    ['merge.default', () => git('config', 'merge.default', 'union')],
  ])('counts work that a union merge from %s brings back', (_name, setUp) => {
    expect(undone(sameLine(setUp))).toBe(true);
  });

  it('counts work that a custom merge driver can bring back', () => {
    expect(undone(sameLine(() => {
      writeFileSync(join(repo, '.gitattributes'), 'a.txt merge=theirs\n');
      git('config', 'merge.theirs.driver', 'cat %B > %A');
    }))).toBe(true);
  });

  it('uses the attributes of the name the leader gave the file', () => {
    expect(undone(sameLine(() => writeFileSync(join(repo, '.gitattributes'), 'b.txt merge=union\n'), 'src/b.txt'))).toBe(true);
  });

  it('accepts a kept copy in a file with a union merge', () => {
    writeFileSync(join(repo, '.gitattributes'), 'a.txt merge=union\n');
    base = commit({});
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    commit({ 'src/a.txt': text({ 2: 'LEADER', 14: 'WORKER' }) });
    expect(undone(work)).toBe(false);
  });

  it('does not let a default merge driver of the user hide a conflict', () => {
    const home = join(repo, '.git', 'home');
    mkdirSync(home);
    writeFileSync(join(home, '.gitconfig'), '[merge]\n\tdefault = keep\n[merge "keep"]\n\tdriver = true\n');
    for (const name of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(name, home);
    const work = commit({ 'src/a.txt': text({ 14: 'WORKER' }) });
    const partly = commit({ 'src/a.txt': text({ 14: 'WORKER 2' }) });
    expect(remerge(repo, work, base, partly)).not.toBe('same');
  });

  it('ignores merge drivers of the checkout and writes nothing to the repository', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    revert();
    commit({ '.gitattributes': '*.txt merge=keep\n', 'src/a.txt': text({ 2: 'LEADER' }) });
    git('config', 'merge.keep.driver', 'true');
    const objects = git('count-objects', '-v');
    expect(remerge(repo, base, work, git('rev-parse', 'lead'))).toBe('altered');
    expect(git('count-objects', '-v')).toBe(objects);
  });

  it('counts a blank line the worker kept removed', () => {
    base = commit({ 'src/a.txt': 'a\n\nb\n' });
    git('checkout', '-q', '-b', 'worker', base);
    const worker = commit({ 'src/a.txt': 'a\nB\n' });
    git('checkout', '-q', 'lead');
    const removed = commit({ 'src/a.txt': 'a\nb\n' });
    const restored = commit({ 'src/a.txt': 'a\n\nb\n' });
    expect(dropsLinesOf(repo, removed, base, restored, worker, new Set())).toBe(true);
  });

  it.each([
    ['another place in the file', [4], false],
    ['the same place in the file', [1, 4], true],
  ])('matches retained removals by occurrence when the worker removes %s', (_name, without, expected) => {
    const body = (missing: number[] = []): string => [
      'function one() {', '  return;', '}', 'function two() {', '  return;', '}',
    ].filter((_, index) => !missing.includes(index)).join('\n') + '\n';
    base = commit({ 'src/a.txt': body() });
    git('checkout', '-q', '-b', 'worker', base);
    const worker = commit({ 'src/a.txt': body(without) });
    git('checkout', '-q', 'lead');
    const removed = commit({ 'src/a.txt': body([1]) });
    const restored = commit({ 'src/a.txt': body() });
    expect(dropsLinesOf(repo, removed, base, restored, worker, new Set())).toBe(expected);
  });

  it('does not match the same removed text in another file', () => {
    base = commit({ 'one.txt': 'return;\nkeep\n', 'two.txt': 'return;\nother\n' });
    git('checkout', '-q', '-b', 'worker', base);
    const worker = commit({ 'two.txt': 'other\n' });
    git('checkout', '-q', 'lead');
    const removed = commit({ 'one.txt': 'keep\n' });
    const restored = commit({ 'one.txt': 'return;\nkeep\n' });
    expect(dropsLinesOf(repo, removed, base, restored, worker, new Set())).toBe(false);
  });

  it.each([
    ['recognizes an edited dropped addition whose identifiers are already', 'const limit = 100;', 'const limit = 250;', true],
    ['recognizes an edited dropped addition whose only shared word is its name', 'timeout: 100;', 'timeout: 250;', true],
    ['recognizes an edited dropped addition with another numeric sign', 'timeout: 100;', 'timeout: -250;', true],
    ['does not take a new line for an edit of a dropped addition whose shared words are already', 'const a = 5;', 'const b = 5;', false],
  ])('%s elsewhere in the leader file', (_name, addition, own, expected) => {
    const body = (addition?: string): string => {
      const lines = text().trimEnd().split('\n');
      if (addition !== undefined) lines.splice(14, 0, addition);
      return `${lines.join('\n')}\nfunction other() {\n  const limit = 1;\n  return limit;\n}\n`;
    };
    base = commit({ 'src/a.txt': body() });
    const dropped = commit({ 'src/a.txt': body(addition) });
    commit({ 'src/a.txt': body() });
    git('checkout', '-q', '-b', 'worker', base);
    const tip = commit({ 'src/a.txt': body(own) });
    expect(editsPlaceOf(repo, dropped, git('rev-parse', 'lead'), base, tip)).toBe(expected);
  });

  it.each([
    ['next to it', '    ', 'line2', true],
    ['away from it', '    ', 'line3', true],
    ['with its whitespace unchanged', '  ', 'line2', false],
    ['taken out', undefined, 'line2', false],
  ])('judges a dropped whitespace-only line the worker changed %s', (_name, blank, edited, expected) => {
    const yaml = (line?: string, edit?: string): string => {
      const lines = ['  line1', ...(line !== undefined ? [line] : []), '  line2', '  line3'];
      if (edit === 'line2') lines.splice(lines.indexOf('  line2'), 1, '  line2 edited');
      if (edit === 'line3') lines.splice(lines.indexOf('  line3'), 1, '  line3 edited');
      return ['key: |', ...lines].join('\n') + '\n';
    };
    base = commit({ 'config.yaml': yaml() });
    const dropped = commit({ 'config.yaml': yaml('  ') });
    const removed = commit({ 'config.yaml': yaml() });
    git('checkout', '-q', '-b', 'worker', base);
    const tip = commit({ 'config.yaml': yaml(blank, edited) });
    expect(editsPlaceOf(repo, dropped, removed, base, tip)).toBe(expected);
  });

  it('scopes inherited blank-line provenance to the file of the dropped commit', () => {
    base = commit({ 'x.txt': 'alpha\nbeta\n', 'y.txt': 'gamma\ndelta\n' });
    const dropped = commit({ 'x.txt': 'alpha\n\nbeta\n', 'y.txt': 'gamma\n\ndelta\n' });
    const cleared = commit({ 'x.txt': 'alpha\nbeta\n' });
    git('checkout', '-q', '-b', 'worker', cleared);
    const tip = commit({ 'x.txt': 'alpha\n\nbeta edited\n' });
    git('checkout', '-q', 'lead');
    git('reset', '-q', '--hard', base);
    const leader = commit({ 'y.txt': 'gamma\n\ndelta\n' });
    expect(keepsLinesOf(repo, dropped, base, leader, tip)).toBe(false);
  });

  it('follows a renamed file when checking inherited blank additions', () => {
    const yaml = (line?: string, edit = false): string => {
      const lines = ['  line1', ...(line !== undefined ? [line] : []), '  line2', '  line3'];
      if (edit) lines.splice(lines.indexOf('  line2'), 1, '  line2 edited');
      return ['key: |', ...lines].join('\n') + '\n';
    };
    base = commit({ 'config.yaml': yaml() });
    const dropped = commit({ 'config.yaml': yaml('  ') });
    git('checkout', '-q', '-b', 'worker', dropped);
    git('mv', 'config.yaml', 'renamed.yaml');
    git('commit', '-q', '-m', 'rename');
    const tip = commit({ 'renamed.yaml': yaml('  ', true) });
    git('checkout', '-q', 'lead');
    commit({ 'config.yaml': yaml() });
    git('reset', '-q', '--hard', base);
    expect(keepsLinesOf(repo, dropped, base, base, tip)).toBe(true);
  });

  it.each([
    ['restores', '1'.repeat(40), false],
    ['keeps', '2'.repeat(40), true],
  ])('judges a dropped submodule update the worker renamed and %s', (_name, pointer, expected) => {
    const point = (sha: string): void => {
      git('update-index', '--add', '--cacheinfo', `160000,${sha},module`);
      git('commit', '-q', '-m', 'point');
    };
    point('1'.repeat(40));
    base = git('rev-parse', 'HEAD');
    point('2'.repeat(40));
    const dropped = git('rev-parse', 'HEAD');
    point('1'.repeat(40));
    const restored = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'worker', restored);
    git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},module2`);
    git('update-index', '--force-remove', 'module');
    git('commit', '-q', '-m', 'rename');
    if (pointer !== '1'.repeat(40)) {
      git('update-index', '--add', '--cacheinfo', `160000,${pointer},module2`);
      git('commit', '-q', '-m', 'keep');
    }
    const tip = git('rev-parse', 'HEAD');
    expect(editsPlaceOf(repo, dropped, restored, base, tip)).toBe(expected);
  });

  it.each([
    ['edited the target', 'lib/v2', true],
    ['kept the same target', 'lib/v1', false],
  ])('judges a dropped symlink addition the worker %s', (_name, target, expected) => {
    const blob = (content: string): string => execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: repo, input: content, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    git('update-index', '--add', '--cacheinfo', `120000,${blob('lib/v1')},current`);
    git('commit', '-q', '-m', 'add link');
    const dropped = git('rev-parse', 'HEAD');
    git('update-index', '--force-remove', 'current');
    git('commit', '-q', '-m', 'remove link');
    const restored = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'worker', restored);
    git('update-index', '--add', '--cacheinfo', `120000,${blob(target)},current`);
    git('commit', '-q', '-m', 'keep link');
    const tip = git('rev-parse', 'HEAD');
    expect(editsPlaceOf(repo, dropped, restored, base, tip)).toBe(expected);
  });

  it('accepts a worker that copies the restored symlink of a dropped target change', () => {
    const blob = (content: string): string => execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: repo, input: content, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    const point = (content: string): string => {
      git('update-index', '--add', '--cacheinfo', `120000,${blob(content)},current`);
      git('commit', '-q', '-m', 'point the link');
      return git('rev-parse', 'HEAD');
    };
    const leader = point('lib/v1');
    const dropped = point('lib/v2');
    const restored = point('lib/v1');
    git('update-index', '--add', '--cacheinfo', `120000,${blob('lib/v1')},copy`);
    git('commit', '-q', '-m', 'copy the link');
    const tip = git('rev-parse', 'HEAD');
    expect(editsPlaceOf(repo, dropped, restored, leader, tip)).toBe(false);
  });

  it.each([
    ['holds another value of a property', '  "timeout": 100,', '  "timeout": 250,', true],
    ['holds another value of a property with a sign', '  "timeout": 100,', '  "timeout": -250,', true],
    ['holds another value of a setting with a sign', 'timeout: 100', 'timeout: -250', true],
    ['holds another value of a setting with a signed exponent', 'epsilon: 1e5', 'epsilon: 1e-5', true],
    ['holds another value of a setting with a leading point', 'ratio: 5', 'ratio: .25', true],
    ['holds another value of a property in one line', '{ "timeout": 100, "unit": "ms" }', '{ "timeout": 250, "unit": "ms" }', true],
    ['holds another text in a choice', "mode = fast ? 'a' : 'b';", "mode = fast ? 'c' : 'b';", true],
    ['holds another switch', 'timeout: true', 'timeout: false', true],
    ['holds another switch before a comment', 'timeout = on # ms', 'timeout = off # ms', true],
    ['accepts another switch of another setting', 'timeout: true', 'retries: false', false],
    ['accepts another returned switch', 'return true;', 'return false;', false],
    ['holds another text with escaped double quotes', '  message: "\\"hello\\"",', '  message: "\\"bye\\"",', true],
    ['holds another text with escaped single quotes', "  message: '\\'hello\\'',", "  message: '\\'bye\\'',", true],
    ['holds another text that ends with a backslash', "path = 'one\\'", "path = 'two\\'", true],
    ['holds another plain value', 'mode: fast', 'mode: slow', true],
    ['holds another plain text of several words', 'title: a fast build', 'title: one that takes longer', true],
    ['holds another plain value in a list', '- mode: fast', '- mode: slow', true],
    ['holds another plain value after an equals sign', 'MODE=fast', 'MODE=slow', true],
    ['accepts another setting with the same plain value', 'mode: fast', 'level: fast', false],
    ['accepts another setting with another plain value', 'mode: fast', 'level: slow', false],
    ['accepts another comparison', 'mode == fast', 'mode == slow', false],
    ['holds another value with a comment', 'const limit = 100;', 'const limit = 250; // worker', true],
    ['holds another value after a block comment', 'const limit = 100;', 'const limit = /* worker */ 250;', true],
    ['holds another value with a type', 'const limit = 100;', 'const limit: number = 250;', true],
    ['holds another value that is exported', 'const limit = 100;', 'export const limit = 250;', true],
    ['holds another expression', 'const limit = 100;', 'const limit = 250 * first;', true],
    ['holds another kind of declaration', 'const limit = 100;', 'let limit = 250;', true],
    ['accepts a new line that uses the name', 'const limit = 100;', 'const size = limit;', false],
    ['accepts a new line with another name', 'const limit = 100;', 'const size = 7;', false],
    ['accepts another property', '  "timeout": 100,', '  "retries": 3,', false],
    ['accepts another property with the same value', '  "timeout": 3,', '  "retries": 3,', false],
    ['accepts another property in one line', '{ "timeout": 3 }', '{ "retries": 3 }', false],
    ['accepts another case', "case 'timeout':", "case 'retries':", false],
    ['accepts another list entry', '  "timeout",', '  "retries",', false],
  ])('%s where a dropped line was', (_name, addition, own, expected) => {
    const body = (line?: string): string => `first\n${line === undefined ? '' : `${line}\n`}last case ms unit mode fast a b c timeout const limit\n`;
    base = commit({ 'src/config.txt': body() });
    const dropped = commit({ 'src/config.txt': body(addition) });
    const removed = commit({ 'src/config.txt': body() });
    git('checkout', '-q', '-b', 'worker', base);
    const tip = commit({ 'src/config.txt': body(own) });
    expect(editsPlaceOf(repo, dropped, removed, base, tip)).toBe(expected);
  });

  it.each(['folder', 'link'])('compares the other files of a commit where the worker has a %s in place of a file', (kind) => {
    base = commit({ 'src/a.txt': 'a\nb\n', 'src/conf': 'old\n' });
    const dropped = commit({ 'src/a.txt': 'a\n\nb\n', 'src/conf': 'new\n' });
    const restored = commit({ 'src/a.txt': 'a\nb\n', 'src/conf': 'old\n' });
    git('checkout', '-q', '-b', 'worker', dropped);
    git('rm', '-q', 'src/conf');
    if (kind === 'folder') commit({ 'src/conf/own.txt': 'own\n' });
    else {
      const target = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'a.txt', encoding: 'utf-8', stdio: 'pipe' }).trim();
      git('update-index', '--add', '--cacheinfo', `120000,${target},src/conf`);
      git('commit', '-q', '-m', 'link');
    }
    const kept = git('rev-parse', 'HEAD');
    expect(keepsLinesOf(repo, dropped, base, base, kept)).toBe(true);
    git('checkout', '-q', '-f', 'HEAD');
    const own = commit({ 'src/a.txt': 'a\nb\nreturn;\n' });
    expect(keepsLinesOf(repo, dropped, base, base, own)).toBe(false);
    expect(editsPlaceOf(repo, dropped, restored, base, own)).toBe(false);
  });

  describe('movesLinesOf', () => {
    const block = ['const first = 1;', 'const second = 2;', 'const third = 3;'];
    /** Whether a worker that adds these lines to src/b.txt, each after a line number, moved lines that a commit added. */
    const moved = (added: string[], places: Record<number, string>, known = 'other\n'): boolean => {
      base = commit({ 'src/b.txt': text(), 'src/other.txt': known });
      const work = commit({ 'src/a.txt': `${text()}${added.join('\n')}\n` });
      git('checkout', '-q', '--detach', base);
      const content = LINES.map((line, index) => (places[index + 1] ? `${line}\n${places[index + 1]}` : line)).join('\n');
      return movesLinesOf(repo, work, base, commit({ 'src/b.txt': `${content}\n` }));
    };

    it.each([
      ['next to each other', { 5: block.join('\n') }, true],
      ['far from each other', { 5: block[0]!, 15: block[1]!, 25: block[2]! }, false],
      ['around lines the file had before', { 5: block[0]!, 6: block[1]!, 8: block[2]! }, true],
    ])('compares lines added %s', (_name, places, expected) => {
      expect(moved(block, places)).toBe(expected);
    });

    it.each([
      ['the same line', 'maxRetries: 1', '  maxRetries: 1  \n', false],
      ['a longer line', 'maxRetries: 1', 'maxRetries: 10\n', true],
      ['a line with another numeric sign', 'maxRetries: 1', 'maxRetries: -10\n', true],
      ['the same line with a NUL byte', 'maxRetries: 1\0', 'maxRetries: 1\0\n', false],
      ['a line that lacks the NUL byte', 'maxRetries: 1\0', 'maxRetries: 1\n', true],
      ['nothing of a line with only NUL bytes', '\0'.repeat(9), 'other\n', true],
      ['the same very long line', 'x'.repeat(300_000), `${'x'.repeat(300_000)}\n`, false],
      ['a longer very long line', 'x'.repeat(300_000), `${'x'.repeat(300_001)}\n`, true],
    ])('looks for a single line in a repository that had %s', (_name, line, known, expected) => {
      git('config', 'grep.lineNumber', 'true');
      git('config', 'color.grep', 'always');
      expect(moved([line], { 5: line }, known)).toBe(expected);
    });
  });
});

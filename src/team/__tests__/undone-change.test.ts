import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { movesLinesOf, remerge } from '../undone-change.js';

/**
 * The git calls the module makes. With `oldGit`, merge-tree fails the way Git older than 2.38 does; with `noFavor`, only the
 * merge that favors our side fails the way Git older than 2.43 does.
 */
const calls = vi.hoisted(() => ({ list: [] as string[][], oldGit: false, noFavor: false }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFileSync = (file: string, args: readonly string[], options: ExecFileSyncOptions) => {
    calls.list.push([...args]);
    if (calls.oldGit && args.includes('merge-tree')) throw Object.assign(new Error('usage'), { status: 129 });
    if (calls.noFavor && args.includes('merge-tree') && args.includes('-X')) {
      throw Object.assign(new Error('usage'), { status: 129 });
    }
    return actual.execFileSync(file, args, options);
  };
  return { ...actual, execFileSync };
});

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
    calls.list.length = 0;
    calls.oldGit = false;
    calls.noFavor = false;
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

  it('counts a clean part of the change that comes back beside a conflict in the same file', () => {
    git('checkout', '-q', '-b', 'worker', base);
    const work = commit({ 'src/a.txt': text({ 14: 'WORKER', 25: 'WORKER 25' }) });
    git('checkout', '-q', 'lead');
    commit({ 'src/a.txt': text({ 14: 'LEADER' }) });
    expect(remerge(repo, base, work, git('rev-parse', 'lead'))).toBe('altered');
  });

  it('does not count a conflict that a merge=ours attribute keeps on the leader side', () => {
    const work = sameLine(() => writeFileSync(join(repo, '.gitattributes'), 'a.txt merge=ours\n'));
    expect(remerge(repo, base, work, git('rev-parse', 'lead'))).toBe('conflict');
  });

  it('answers a repeated question about the same change without asking Git again', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    const leader = git('rev-parse', 'lead');
    expect(remerge(repo, base, work, leader)).toBe('same');
    calls.list.length = 0;
    expect(remerge(repo, base, work, leader)).toBe('same');
    expect(calls.list).toEqual([]);
  });

  it('forgets the answers when the leader head changes', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    const before = git('rev-parse', 'lead');
    expect(remerge(repo, base, work, before)).toBe('same');
    revert();
    const after = git('rev-parse', 'lead');
    expect(remerge(repo, base, work, after)).toBe('altered');
    calls.list.length = 0;
    expect(remerge(repo, base, work, before)).toBe('same');
    expect(calls.list.length).toBeGreaterThan(0);
  });

  it('gives no object format to a SHA-1 merge repository', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    const leader = git('rev-parse', 'lead');
    calls.list.length = 0;
    remerge(repo, base, work, leader);
    const init = calls.list.find((args) => args.includes('init'));
    expect(init?.some((arg) => arg.startsWith('--object-format='))).toBe(false);
  });

  it('merges a change into a SHA-256 leader', () => {
    const sha256 = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-undone-sha256-')));
    try {
      const sha = (...args: string[]): string => execFileSync('git', args, { cwd: sha256, encoding: 'utf-8', stdio: 'pipe' }).trim();
      sha('init', '-q', '--object-format=sha256', '-b', 'lead');
      sha('config', 'user.name', 't');
      sha('config', 'user.email', 't@t');
      sha('config', 'commit.gpgsign', 'false');
      writeFileSync(join(sha256, 'a.txt'), 'a\n');
      sha('add', '-A');
      sha('commit', '-q', '-m', 'base');
      const shaBase = sha('rev-parse', 'HEAD');
      sha('checkout', '-q', '-b', 'worker');
      writeFileSync(join(sha256, 'new.txt'), 'new\n');
      sha('add', '-A');
      sha('commit', '-q', '-m', 'work');
      const shaWork = sha('rev-parse', 'HEAD');
      sha('checkout', '-q', 'lead');
      writeFileSync(join(sha256, 'b.txt'), 'b\n');
      sha('add', '-A');
      sha('commit', '-q', '-m', 'leader');
      const leader = sha('rev-parse', 'HEAD');
      expect(leader).toHaveLength(64);
      calls.list.length = 0;
      expect(remerge(sha256, shaBase, shaWork, leader)).toBe('altered');
      expect(calls.list.find((args) => args.includes('init'))).toContain('--object-format=sha256');
    } finally {
      rmSync(sha256, { recursive: true, force: true });
    }
  });

  it('does not follow a rename when Git cannot merge trees', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    revert();
    move('src/a.txt', 'src/b.txt');
    const leader = git('rev-parse', 'lead');
    calls.oldGit = true;
    try {
      expect(remerge(repo, base, work, leader)).not.toBe('altered');
    } finally {
      calls.oldGit = false;
    }
  });

  it.each<[string, Record<string, string>, string]>([
    ['a conflict alone', {}, 'conflict'],
    ['a conflict beside a clean addition', { 'src/new.txt': 'new\n' }, 'altered'],
  ])('answers %s on Git older than 2.43, which cannot favor our side', (_name, extra, expected) => {
    git('checkout', '-q', '-b', 'worker', base);
    const work = commit({ 'src/a.txt': text({ 14: 'WORKER' }), ...extra });
    git('checkout', '-q', 'lead');
    commit({ 'src/a.txt': text({ 14: 'LEADER' }) });
    calls.noFavor = true;
    try {
      expect(remerge(repo, base, work, git('rev-parse', 'lead'))).toBe(expected);
    } finally {
      calls.noFavor = false;
    }
  });

  it('explains a partial clone that lacks objects of the change', () => {
    const work = copied(() => commit({ 'src/a.txt': text({ 14: 'WORKER' }) }));
    const leader = commit({ 'src/a.txt': text({ 2: 'LEADER', 14: 'WORKER' }) });
    git('config', 'uploadpack.allowFilter', 'true');
    const clone = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-undone-clone-')));
    try {
      execFileSync('git', ['clone', '-q', '--no-local', '--no-checkout', '--filter=blob:none', pathToFileURL(repo).href, clone], { stdio: 'pipe' });
      execFileSync('git', ['-C', clone, 'config', '--unset', 'remote.origin.promisor'], { stdio: 'pipe' });
      expect(() => remerge(clone, base, work, leader)).toThrow(/partial clone/);
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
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

    it('counts the lines of a binary file', () => {
      base = commit({ 'src/b.txt': text(), 'src/other.txt': 'other\n' });
      const work = commit({ 'src/bin.dat': Buffer.from(`\0\n${block.join('\n')}\n`) });
      git('checkout', '-q', '--detach', base);
      const tip = commit({ 'src/b.txt': text({ 5: block.join('\n') }) });
      expect(movesLinesOf(repo, work, base, tip)).toBe(true);
    });

    it('counts the lines of a file with the -diff attribute', () => {
      base = commit({ '.gitattributes': '*.lock -diff\n', 'src/b.txt': text(), 'src/other.txt': 'other\n' });
      const work = commit({ 'src/deps.lock': `${block.join('\n')}\n` });
      git('checkout', '-q', '--detach', base);
      const tip = commit({ 'src/b.txt': text({ 5: block.join('\n') }) });
      expect(movesLinesOf(repo, work, base, tip)).toBe(true);
    });

    it('asks Git once for the lines that a commit has', () => {
      calls.list.length = 0;
      expect(moved(block.slice(0, 2), { 5: block.slice(0, 2).join('\n') }, 'const first = 1;\n')).toBe(true);
      expect(calls.list.filter((args) => args.includes('grep')).length).toBeLessThanOrEqual(1);
    });

    const four = [...block, 'const fourth = 4;'];
    it.each([
      [2, 'const first = 1;\n', true],
      [2, 'const first = 1;\nconst second = 2;\n', false],
      [3, 'const first = 1;\nconst second = 2;\nconst third = 3;\n', true],
      [4, `${four.join('\n')}\n`, true],
    ])('judges a block of %i added lines by the lines the repository had', (size, known, expected) => {
      const added = four.slice(0, size);
      expect(moved(added, { 5: added.join('\n') }, known)).toBe(expected);
    });

    it('compares lines that end in CRLF', () => {
      const added = block.slice(0, 2).map((line) => `${line}\r`);
      expect(moved(added, { 5: added.join('\n') }, 'const first = 1;\r\n')).toBe(true);
    });

    it('compares lines whose bytes are not UTF-8', () => {
      const added = Buffer.from('const label = "caf\u00e9";\nconst second = 2;\nconst third = 3;\n', 'latin1');
      base = commit({ 'src/b.txt': text(), 'src/other.txt': 'other\n' });
      const work = commit({ 'src/a.txt': Buffer.concat([Buffer.from(text()), added]) });
      git('checkout', '-q', '--detach', base);
      const tip = commit({ 'src/b.txt': Buffer.from(text({ 5: added.toString('latin1').trimEnd() }), 'latin1') });
      expect(movesLinesOf(repo, work, base, tip)).toBe(true);
    });

    it('finds a line whose bytes are not UTF-8 in the repository before the commit', () => {
      const lines = 'const label = "caf\u00e9";\nconst second = 2;\n';
      base = commit({ 'src/b.txt': text(), 'src/other.txt': Buffer.from(lines, 'latin1') });
      const work = commit({ 'src/a.txt': Buffer.concat([Buffer.from(text()), Buffer.from(lines, 'latin1')]) });
      git('checkout', '-q', '--detach', base);
      const tip = commit({ 'src/b.txt': Buffer.from(text({ 5: lines.trimEnd() }), 'latin1') });
      expect(movesLinesOf(repo, work, base, tip)).toBe(false);
    });

    it('finds a line that a commit has many times', () => {
      const known = `${'const first = 1;\n'.repeat(20_000)}const second = 2;\n`;
      expect(moved(block.slice(0, 2), { 5: block.slice(0, 2).join('\n') }, known)).toBe(false);
    });
  });
});

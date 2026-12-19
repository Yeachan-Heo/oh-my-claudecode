import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyWebchatBlocks, parseWebchatBlocks } from '../patch.js';

const FENCE = '```';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'webchat-patch-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('parseWebchatBlocks', () => {
  it('reads a full-file block: the path line, then a fenced block with the whole content', () => {
    const blocks = parseWebchatBlocks(`src/a.ts\n${FENCE}ts\nexport const a = 1;\n${FENCE}\n`);

    expect(blocks).toEqual([{ kind: 'file', path: 'src/a.ts', content: 'export const a = 1;\n' }]);
  });

  it('reads SEARCH/REPLACE sections inside a fence and bare, several per file', () => {
    const text = [
      'a.txt',
      FENCE,
      '<<<<<<< SEARCH',
      'one',
      '=======',
      'ONE',
      '>>>>>>> REPLACE',
      '<<<<<<< SEARCH',
      'two',
      'more',
      '=======',
      'TWO',
      '>>>>>>> REPLACE',
      FENCE,
      '',
      'b.txt',
      '<<<<<<< SEARCH',
      'x',
      '=======',
      '>>>>>>> REPLACE',
      '',
    ].join('\n');

    expect(parseWebchatBlocks(text)).toEqual([
      {
        kind: 'edit',
        path: 'a.txt',
        edits: [
          { search: 'one\n', replace: 'ONE\n' },
          { search: 'two\nmore\n', replace: 'TWO\n' },
        ],
      },
      { kind: 'edit', path: 'b.txt', edits: [{ search: 'x\n', replace: '' }] },
    ]);
  });

  it('ignores prose and fences that have no path line directly before them', () => {
    const text = `Here is the change:\n${FENCE}\nconst x = 1;\n${FENCE}\n`;

    expect(parseWebchatBlocks(text)).toEqual([]);
  });

  it('refuses a fence that is never closed, so a cut-off reply changes nothing', () => {
    expect(() => parseWebchatBlocks(`a.txt\n${FENCE}\nlines\n`)).toThrow(/not closed/);
  });

  it('refuses a SEARCH section without the REPLACE marker', () => {
    expect(() => parseWebchatBlocks('a.txt\n<<<<<<< SEARCH\none\n=======\nONE\n')).toThrow(/REPLACE/);
  });
});

describe('applyWebchatBlocks', () => {
  it('refuses a SEARCH that occurs twice and writes nothing', () => {
    writeFileSync(join(root, 'a.txt'), 'dup\ndup\n');
    const blocks = parseWebchatBlocks('a.txt\n<<<<<<< SEARCH\ndup\n=======\nDUP\n>>>>>>> REPLACE\n');

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/exactly once/);
    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('dup\ndup\n');
  });

  it('refuses an edit of a file that does not exist', () => {
    const blocks = parseWebchatBlocks('missing.txt\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\n');

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/does not exist/);
    expect(existsSync(join(root, 'missing.txt'))).toBe(false);
  });

  it('applies the sections of one file in order, each against the text left by the previous one', () => {
    writeFileSync(join(root, 'a.txt'), 'alpha\nbeta\n');
    const blocks = parseWebchatBlocks(
      'a.txt\n<<<<<<< SEARCH\nalpha\n=======\nfirst\n>>>>>>> REPLACE\n<<<<<<< SEARCH\nfirst\n=======\nsecond\n>>>>>>> REPLACE\n',
    );

    applyWebchatBlocks(root, blocks, { dryRun: false });

    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('second\nbeta\n');
  });

  it('refuses a whole-file answer over a file that holds a secret the package showed masked, and writes nothing', () => {
    const original = 'API_KEY = "abcdefghijklmnop1234"\nDEBUG = 1\n';
    writeFileSync(join(root, 'settings.py'), original);
    const withPlaceholder = parseWebchatBlocks(`settings.py\n${FENCE}\n[REDACTED]\nDEBUG = 2\n${FENCE}\n`);
    const withoutTheLine = parseWebchatBlocks(`settings.py\n${FENCE}\nDEBUG = 2\n${FENCE}\n`);

    expect(() => applyWebchatBlocks(root, withPlaceholder, { dryRun: true })).toThrow(/masked/);
    expect(() => applyWebchatBlocks(root, withPlaceholder, { dryRun: false })).toThrow(/masked/);
    expect(() => applyWebchatBlocks(root, withoutTheLine, { dryRun: false })).toThrow(/masked/);
    expect(readFileSync(join(root, 'settings.py'), 'utf-8')).toBe(original);
  });

  it('refuses the placeholder written into a file that holds no secret, and writes nothing', () => {
    writeFileSync(join(root, 'a.txt'), 'one\n');
    const blocks = parseWebchatBlocks('a.txt\n<<<<<<< SEARCH\none\n=======\n[REDACTED]\n>>>>>>> REPLACE\n');

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/placeholder/);
    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('one\n');
  });

  it('applies an edit that does not touch a masked line, and the secret stays in the file', () => {
    writeFileSync(join(root, 'settings.py'), 'API_KEY = "abcdefghijklmnop1234"\nDEBUG = 1\n');
    const blocks = parseWebchatBlocks('settings.py\n<<<<<<< SEARCH\nDEBUG = 1\n=======\nDEBUG = 2\n>>>>>>> REPLACE\n');

    applyWebchatBlocks(root, blocks, { dryRun: false });

    expect(readFileSync(join(root, 'settings.py'), 'utf-8')).toBe('API_KEY = "abcdefghijklmnop1234"\nDEBUG = 2\n');
  });

  it('keeps the CRLF line endings of the file for SEARCH text, REPLACE text and a whole-file answer', () => {
    writeFileSync(join(root, 'a.txt'), 'alpha\r\nbeta\r\n');
    writeFileSync(join(root, 'b.txt'), 'old\r\n');
    const blocks = [
      ...parseWebchatBlocks('a.txt\n<<<<<<< SEARCH\nalpha\nbeta\n=======\none\ntwo\n>>>>>>> REPLACE\n'),
      ...parseWebchatBlocks(`b.txt\n${FENCE}\nnew\nlines\n${FENCE}\n`),
    ];

    applyWebchatBlocks(root, blocks, { dryRun: false });

    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('one\r\ntwo\r\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf-8')).toBe('new\r\nlines\r\n');
  });

  it('matches a SEARCH that ends a file with no final newline, and keeps the file without one', () => {
    writeFileSync(join(root, 'a.txt'), 'alpha\nbeta');
    const blocks = parseWebchatBlocks('a.txt\n<<<<<<< SEARCH\nbeta\n=======\ngamma\n>>>>>>> REPLACE\n');

    applyWebchatBlocks(root, blocks, { dryRun: false });

    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('alpha\ngamma');
  });

  it('restores the files already written when a later write fails, and writes nothing else', () => {
    if (process.getuid?.() === 0) return; // root writes into a read-only directory, so the failure cannot be made here
    mkdirSync(join(root, 'locked'));
    writeFileSync(join(root, 'a.txt'), 'one\n');
    writeFileSync(join(root, 'locked', 'b.txt'), 'two\n');
    const blocks = [
      ...parseWebchatBlocks('a.txt\n<<<<<<< SEARCH\none\n=======\nONE\n>>>>>>> REPLACE\n'),
      ...parseWebchatBlocks('locked/b.txt\n<<<<<<< SEARCH\ntwo\n=======\nTWO\n>>>>>>> REPLACE\n'),
    ];
    chmodSync(join(root, 'locked'), 0o555);
    try {
      expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/nothing was left applied/);
    } finally {
      chmodSync(join(root, 'locked'), 0o755);
    }
    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('one\n');
    expect(readFileSync(join(root, 'locked', 'b.txt'), 'utf-8')).toBe('two\n');
  });

  it('reads a whole-file block opened with more backticks than the fence inside it', () => {
    const outer = '````';
    const text = `a.md\n${outer}md\n# T\n${FENCE}sh\nls\n${FENCE}\n${outer}\n`;

    expect(parseWebchatBlocks(text)).toEqual([{ kind: 'file', path: 'a.md', content: `# T\n${FENCE}sh\nls\n${FENCE}\n` }]);
  });

  it('refuses a whole-file block cut at an inner fence, and writes nothing', () => {
    const text = `README.md\n${FENCE}\n# T\n${FENCE}sh\nls\n${FENCE}\n${FENCE}\n`;

    expect(() => parseWebchatBlocks(text)).toThrow(/unclosed code fence/);
  });

  it.each([
    '.env',
    '.env.production',
    'keys/server.pem',
    'id_rsa',
    '.git/hooks/pre-commit',
    '.GIT/hooks/pre-commit',
    '.Claude/settings.json',
  ])('refuses to write %s, as the copy path does, and writes nothing', (path) => {
    writeFileSync(join(root, '.env'), 'SECRET=1\n');
    const existedBefore = existsSync(join(root, path));
    const blocks = parseWebchatBlocks(`${path}\n${FENCE}\nCHANGED=1\n${FENCE}\n`);

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/refused/);
    expect(readFileSync(join(root, '.env'), 'utf-8')).toBe('SECRET=1\n');
    expect(existsSync(join(root, path))).toBe(existedBefore);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WEBCHAT_HEADER } from '../pack.js';
import { applyWebchatBlocks, parseWebchatBlocks } from '../patch.js';

const FENCE = '```';
const isRoot = process.getuid?.() === 0;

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

  it('does not take a bold heading above a fence for a file path', () => {
    expect(parseWebchatBlocks(`**Usage**\n\`\`\`bash\nnpm test\n\`\`\`\n`)).toEqual([]);
  });

  it('does not take a prose line that ends with a period, or an ellipsis, for a file path', () => {
    expect(parseWebchatBlocks(`Example.\n${FENCE}bash\nnpm test\n${FENCE}\n`)).toEqual([]);
    expect(parseWebchatBlocks(`...\n${FENCE}bash\nnpm test\n${FENCE}\n`)).toEqual([]);
  });

  it('takes a bare name as a path only when that file exists in the repository', () => {
    const text = `Makefile\n${FENCE}\nall:\n${FENCE}\n`;

    expect(parseWebchatBlocks(text, { root })).toEqual([]);
    writeFileSync(join(root, 'Makefile'), 'all:\n');
    expect(parseWebchatBlocks(text, { root })).toEqual([{ kind: 'file', path: 'Makefile', content: 'all:\n' }]);
  });

  it('refuses a whole-file block that closes at a bare inner fence when another fence follows it without a path line', () => {
    const text = `README.md\n${FENCE}\n# T\n${FENCE}\nls\n${FENCE}\n${FENCE}\n`;

    expect(() => parseWebchatBlocks(text)).toThrow(/ambiguous/);
  });

  it('recognizes path lines with valid filename characters: route brackets, parentheses and spaces', () => {
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'my notes.md'), 'x\n');
    const text = [
      'app/[slug]/page.tsx',
      FENCE,
      'one',
      FENCE,
      '',
      'app/(auth)/page.tsx',
      FENCE,
      'two',
      FENCE,
      '',
      'docs/my notes.md',
      FENCE,
      'three',
      FENCE,
    ].join('\n');

    expect(parseWebchatBlocks(text, { root }).map((block) => block.path)).toEqual([
      'app/[slug]/page.tsx',
      'app/(auth)/page.tsx',
      'docs/my notes.md',
    ]);
  });

  it('refuses two whole-file blocks with consecutive path lines: the second path runs straight from the first close', () => {
    const text = `a.ts\n${FENCE}\nx\n${FENCE}\nb.ts\n${FENCE}\ny\n${FENCE}\n`;

    expect(() => parseWebchatBlocks(text)).toThrow(/ambiguous/);
  });

  it('keeps two whole-file blocks when a blank line sits directly above the second path line', () => {
    const text = `a.ts\n${FENCE}\nx\n${FENCE}\n\nb.ts\n${FENCE}\ny\n${FENCE}\n`;

    expect(parseWebchatBlocks(text).map((block) => block.path)).toEqual(['a.ts', 'b.ts']);
  });

  it('refuses the README case of the review: a bare inner fence, then a path line that runs straight from the close', () => {
    const text = `README.md\n${FENCE}\n# T\n${FENCE}\n./install.sh\n${FENCE}\n## Next\n${FENCE}\n`;

    expect(() => parseWebchatBlocks(text)).toThrow(/ambiguous/);
  });

  it('refuses a Markdown file closed by three backticks when a bare fence follows, even after a blank line and a path line', () => {
    const text = `README.md\n${FENCE}\n# T\n${FENCE}\nnpm i\n\n./install.sh\n${FENCE}\n## Next\n${FENCE}\n`;

    expect(() => parseWebchatBlocks(text)).toThrow(/ambiguous.*four-backtick fence/);
  });

  it('keeps a Markdown file with a three-backtick fence when the fences after it carry a language', () => {
    const text = `README.md\n${FENCE}md\n# T\n${FENCE}\n\nRun it:\n${FENCE}bash\nnpm test\n${FENCE}\n\nsrc/a.ts\n${FENCE}ts\nexport const a = 1;\n${FENCE}\n`;

    expect(parseWebchatBlocks(text).map((block) => block.path)).toEqual(['README.md', 'src/a.ts']);
  });

  it('refuses a bold numbered or bulleted file name above a fence, so no file of the answer is skipped', () => {
    expect(() => parseWebchatBlocks(`src/a.ts\n${FENCE}\nx\n${FENCE}\n\n**1. package.json**\n${FENCE}json\n{}\n${FENCE}\n`)).toThrow(/not a bare path line/);
    expect(() => parseWebchatBlocks(`**- tsconfig.json**\n${FENCE}json\n{}\n${FENCE}\n`)).toThrow(/not a bare path line/);
  });

  it('keeps two whole-file blocks with a sentence between them when blank lines set it off', () => {
    const text = `src/a.ts\n${FENCE}\nx\n${FENCE}\n\nNow the second file:\n\nsrc/b.ts\n${FENCE}\ny\n${FENCE}\n`;

    expect(parseWebchatBlocks(text).map((block) => block.path)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('keeps four-backtick blocks with a sentence between them when blank lines set it off, and refuses the same without the blank line', () => {
    const outer = '````';
    const apart = `src/a.ts\n${outer}\nx\n${outer}\n\nNow the second file:\n\nsrc/b.ts\n${outer}\ny\n${outer}\n`;
    const together = `src/a.ts\n${outer}\nx\n${outer}\n\nNow the second file:\nsrc/b.ts\n${outer}\ny\n${outer}\n`;

    expect(parseWebchatBlocks(apart).map((block) => block.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(() => parseWebchatBlocks(together)).toThrow(/ambiguous/);
  });

  it('refuses the whole answer when a bare inner fence follows text after the close (the README case that cut two files)', () => {
    const text = `README.md\n${FENCE}\n# T\n\n${FENCE}\nnpm i\n./install.sh\n${FENCE}\n\n## Next\n${FENCE}\n`;

    expect(() => parseWebchatBlocks(text)).toThrow(/ambiguous/);
  });

  it('refuses a tree whose last line reads as a path, the same way', () => {
    const text = `README.md\n${FENCE}\n# T\n\n${FENCE}\nsrc/\n  index.ts\n${FENCE}\n\n## Next\n${FENCE}\n`;

    expect(() => parseWebchatBlocks(text)).toThrow(/ambiguous/);
  });

  it('reads a block opened with four backticks that holds a three-backtick block, and a bare three-backtick example after prose', () => {
    const outer = '````';
    const text = ['README.md', outer, '# T', FENCE, 'npm i', FENCE, outer, '', 'Then run:', '', FENCE, 'npm test', FENCE, ''].join('\n');

    expect(parseWebchatBlocks(text)).toEqual([{ kind: 'file', path: 'README.md', content: `# T\n${FENCE}\nnpm i\n${FENCE}\n` }]);
  });

  it.each(['### src/b.ts', '1. src/b.ts', '- src/b.ts', 'docs/My Notes.md', 'src/b.ts (new file)', '**src/b.ts** (updated)', 'src/b.ts (new):'])(
    'refuses the whole answer when the line above a later block is %s, and does not skip that block as prose',
    (line) => {
      const text = `src/a.ts\n${FENCE}ts\nx\n${FENCE}\n\n${line}\n${FENCE}ts\ny\n${FENCE}\n`;

      expect(() => parseWebchatBlocks(text, { root })).toThrow(/reads as a file path/);
    },
  );
});

describe('parseWebchatBlocks: every form of a name on the line above a fence', () => {
  // The outcome is the path that is taken, or 'refused': the line reads as a path and the answer is refused. A null (a silent skip) fails the test.
  it.each([
    ['package.json', 'package.json'],
    ['config/package.json', 'config/package.json'],
    ['`package.json`', 'package.json'],
    ['**package.json**', 'package.json'],
    ['- package.json', 'refused'],
    ['* package.json', 'refused'],
    ['+ package.json', 'refused'],
    ['* `package.json`', 'refused'],
    ['1. package.json', 'refused'],
    ['1) package.json', 'refused'],
    ['**1.** package.json', 'refused'],
    ['> package.json', 'refused'],
    ['> * package.json', 'refused'],
    ['package.json (new)', 'refused'],
    ['package.json:', 'refused'],
    ['Makefile', 'Makefile'],
    ['* Makefile', 'refused'],
  ])('takes or refuses the line %s above a fence', (line, expected) => {
    writeFileSync(join(root, 'package.json'), '{}\n');
    writeFileSync(join(root, 'Makefile'), 'all:\n');
    const text = `src/a.ts\n${FENCE}ts\nx\n${FENCE}\n\n${line}\n${FENCE}ts\ny\n${FENCE}\n`;

    if (expected === 'refused') {
      expect(() => parseWebchatBlocks(text, { root })).toThrow(/reads as a file path/);
    } else {
      expect(parseWebchatBlocks(text, { root })).toEqual([
        { kind: 'file', path: 'src/a.ts', content: 'x\n' },
        { kind: 'file', path: expected, content: 'y\n' },
      ]);
    }
  });
});

describe('applyWebchatBlocks', () => {
  it('applies whole-file answers to paths with route brackets, parentheses and spaces', () => {
    mkdirSync(join(root, 'app', '[slug]'), { recursive: true });
    mkdirSync(join(root, 'app', '(auth)'), { recursive: true });
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'app', '[slug]', 'page.tsx'), 'old slug\n');
    writeFileSync(join(root, 'app', '(auth)', 'page.tsx'), 'old auth\n');
    writeFileSync(join(root, 'docs', 'my notes.md'), 'old notes\n');
    const text = [
      'app/[slug]/page.tsx',
      FENCE,
      'new slug',
      FENCE,
      '',
      'app/(auth)/page.tsx',
      FENCE,
      'new auth',
      FENCE,
      '',
      'docs/my notes.md',
      FENCE,
      'new notes',
      FENCE,
    ].join('\n');

    applyWebchatBlocks(root, parseWebchatBlocks(text, { root }), { dryRun: false });

    expect(readFileSync(join(root, 'app', '[slug]', 'page.tsx'), 'utf8')).toBe('new slug\n');
    expect(readFileSync(join(root, 'app', '(auth)', 'page.tsx'), 'utf8')).toBe('new auth\n');
    expect(readFileSync(join(root, 'docs', 'my notes.md'), 'utf8')).toBe('new notes\n');
  });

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

  // Root writes into a read-only directory, so the failure cannot be made under root: the test is skipped there, and shown as skipped.
  it.skipIf(isRoot)('restores the files already written when a later write fails, and writes nothing else', () => {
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
    '.git./hooks/pre-commit',
    '.claude./settings.json',
    '.omc./state.json',
    'id_rsa',
  ])('refuses to write %s, as the copy path does, and writes nothing', (path) => {
    writeFileSync(join(root, '.env'), 'SECRET=1\n');
    // A bare name is a path only when that file exists (the answer's path line is read against the repository).
    if (!path.includes('.')) writeFileSync(join(root, path), 'key\n');
    const existedBefore = existsSync(join(root, path));
    const blocks = parseWebchatBlocks(`${path}\n${FENCE}\nCHANGED=1\n${FENCE}\n`, { root });

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/refused/);
    expect(readFileSync(join(root, '.env'), 'utf-8')).toBe('SECRET=1\n');
    expect(existsSync(join(root, path))).toBe(existedBefore);
  });

  it.skipIf(isRoot)('restores the mode of a file that the rollback writes back', () => {
    writeFileSync(join(root, 'a.txt'), 'one\n');
    chmodSync(join(root, 'a.txt'), 0o755);
    mkdirSync(join(root, 'locked'));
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
    expect(statSync(join(root, 'a.txt')).mode & 0o777).toBe(0o755);
  });

  it('creates a new file with the mode the umask gives, not a private one', () => {
    applyWebchatBlocks(root, parseWebchatBlocks(`new.txt\n${FENCE}\nx\n${FENCE}\n`), { dryRun: false });

    const umask = process.umask();
    expect(statSync(join(root, 'new.txt')).mode & 0o777).toBe(0o666 & ~umask);
  });

  it('refuses to edit a file that is not valid UTF-8, and writes nothing', () => {
    const legacy = Buffer.from([0x61, 0xe9, 0x0a]); // "a" and e-acute in Latin-1
    writeFileSync(join(root, 'legacy.txt'), legacy);
    const blocks = parseWebchatBlocks('legacy.txt\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n');

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/not valid UTF-8/);
    expect(readFileSync(join(root, 'legacy.txt'))).toEqual(legacy);
  });

  it('refuses to edit a file with a NUL byte, and writes nothing', () => {
    const binary = Buffer.from([0x61, 0x00, 0x0a]);
    writeFileSync(join(root, 'data.bin'), binary);
    const blocks = parseWebchatBlocks('data.bin\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n');

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/binary/);
    expect(readFileSync(join(root, 'data.bin'))).toEqual(binary);
  });

  it('refuses a whole-file block cut at a bare fence, even when a blank line precedes it', () => {
    const text = `README.md\n${FENCE}\n# T\n\n${FENCE}\nnpm i\n\nnpm test\n${FENCE}\n\nmore\n${FENCE}\n`;

    expect(() => parseWebchatBlocks(text)).toThrow(/ambiguous/);
  });

  it('refuses the same cut with install.sh as the target, which reaches the check of the line above the bare fence (no path there)', () => {
    const text = `install.sh\n${FENCE}\n# T\n\n${FENCE}\nnpm i\n\nnpm test\n${FENCE}\n\nmore\n${FENCE}\n`;

    expect(() => parseWebchatBlocks(text)).toThrow(/ambiguous/);
  });

  it('does not take a sentence above a fence for a file name, and refuses a heading that names one', () => {
    expect(parseWebchatBlocks(`Usage (macOS/Linux)\n${FENCE}bash\nnpm i\n${FENCE}\n`)).toEqual([]);
    expect(() => parseWebchatBlocks(`### src/a.ts\n${FENCE}\nx\n${FENCE}\n`)).toThrow(/reads as a file path/);
  });

  it('refuses a sentence that names a file above a fence, and the message points to that line and how to fix it', () => {
    expect(() => parseWebchatBlocks(`Add this to src/config.ts:\n${FENCE}ts\nx\n${FENCE}\n`)).toThrow(
      /line 1 \("Add this to src\/config\.ts:"\) reads as a file path.*put only the path/,
    );
  });

  it('refuses a SEARCH section with more than one ======= line between SEARCH and REPLACE', () => {
    const text = 'a.txt\n<<<<<<< SEARCH\nIntro\n=======\nold\n=======\nnew\n>>>>>>> REPLACE\n';

    expect(() => parseWebchatBlocks(text)).toThrow(/more than one/);
  });

  it('matches a SEARCH text only as whole lines', () => {
    writeFileSync(join(root, 'a.txt'), 'const max = 1;\n');
    const blocks = parseWebchatBlocks('a.txt\n<<<<<<< SEARCH\nx = 1;\n=======\ny = 2;\n>>>>>>> REPLACE\n');

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: true })).toThrow(/as whole lines/);
    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toBe('const max = 1;\n');
  });

  it('refuses a new file that holds the masked placeholder', () => {
    const blocks = parseWebchatBlocks(`keys.ts\n${FENCE}\nconst k = "[REDACTED]";\n${FENCE}\n`);

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: true })).toThrow(/placeholder/);
    expect(existsSync(join(root, 'keys.ts'))).toBe(false);
  });

  it('refuses a whole-file answer over a file that holds a token of a known shape', () => {
    writeFileSync(join(root, 'a.txt'), `const t = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';\n`);
    const blocks = parseWebchatBlocks(`a.txt\n${FENCE}\nnew\n${FENCE}\n`);

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/secret/);
    expect(readFileSync(join(root, 'a.txt'), 'utf-8')).toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('does not offer a path with a control or direction character', () => {
    expect(parseWebchatBlocks(`docs/\u202Ehs.md\n${FENCE}\nx\n${FENCE}\n`)).toEqual([]);
  });

  it('refuses a short name (8.3) that does not exist, since it cannot be checked', () => {
    const blocks = parseWebchatBlocks(`GIT~1/hooks/pre-commit\n${FENCE}\nx\n${FENCE}\n`);

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: true })).toThrow(/8\.3/);
  });

  it('does not read the context package itself as an answer', () => {
    expect(() => parseWebchatBlocks(`${WEBCHAT_HEADER}\na.txt\n${FENCE}\nx\n${FENCE}\n`)).toThrow(/context package/);
  });

  it('keeps the byte order mark of a file that a whole-file answer replaces', () => {
    writeFileSync(join(root, 'a.txt'), Buffer.from('\uFEFFold\n', 'utf8'));

    applyWebchatBlocks(root, parseWebchatBlocks(`a.txt\n${FENCE}\nnew\n${FENCE}\n`), { dryRun: false });

    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('\uFEFFnew\n');
  });

  it('applies a SEARCH that starts on the first line of a file with a byte order mark', () => {
    writeFileSync(join(root, 'a.cs'), Buffer.from('\uFEFFusing System;\nclass A {}\n', 'utf8'));
    const blocks = parseWebchatBlocks('a.cs\n<<<<<<< SEARCH\nusing System;\n=======\nusing System.Linq;\n>>>>>>> REPLACE\n');

    applyWebchatBlocks(root, blocks, { dryRun: false });

    expect(readFileSync(join(root, 'a.cs'), 'utf8')).toBe('\uFEFFusing System.Linq;\nclass A {}\n');
  });
});

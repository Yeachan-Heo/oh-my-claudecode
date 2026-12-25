// Tests of the line map of the advisor input (scripts/provider/lib/advisor-input.cjs, shownFromPrompt()): the file names
// read from the prompt are the keys of the map, so a file named like an Object property (constructor, __proto__) gets its
// own list of shown lines, and an ordinary file gives the list it always gave. Works on prompt text only: no worktree,
// git or network is used.
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const requireCjs = createRequire(import.meta.url);
const { shownFromPrompt } = requireCjs(join(REPO, 'scripts', 'provider', 'lib', 'advisor-input.cjs')) as {
  shownFromPrompt: (prompt: string, files?: string[]) => Record<string, number[]>;
};

const { maskSecrets } = requireCjs(join(REPO, 'scripts', 'provider', 'lib', 'advisor-input.cjs')) as {
  maskSecrets: (text: string) => string;
};

describe('advisor input: a credential value ends in a sentence dot', () => {
  it('masks the value and keeps the sentence dot after it', () => {
    expect(maskSecrets('api_key: abcdefghijk1.')).toBe('api_key: [REDACTED].');
  });

  it('leaves a value with no digit and a sentence dot as it is', () => {
    expect(maskSecrets('api_key: abcdefghijkl.')).toBe('api_key: abcdefghijkl.');
  });
});

const { maskFileSecrets } = requireCjs(join(REPO, 'scripts', 'provider', 'lib', 'advisor-input.cjs')) as {
  maskFileSecrets: (text: string, file: string) => string;
};

describe('advisor input: file masks of PGP keys, Basic auth and key names', () => {
  it('masks a PGP private key block through its END line', () => {
    expect(
      maskFileSecrets('-----BEGIN PGP PRIVATE KEY BLOCK-----\nAAAA1111\n-----END PGP PRIVATE KEY BLOCK-----\nafter', 'key.txt'),
    ).toBe('[REDACTED]\nafter');
  });

  it('keeps the text after a BEGIN line that has no END line, such as a string in source code', () => {
    const code = "const begin = '-----BEGIN PRIVATE KEY-----';\nexport const rest = 1;";
    expect(maskFileSecrets(code, 'key.txt')).toBe(code);
  });

  it('scans a text of many unclosed key blocks in one pass', () => {
    expect(maskFileSecrets('-----BEGIN PRIVATE KEY-----\n'.repeat(50000), 'key.txt')).toContain('-----BEGIN');
  }, 5000);

  it('masks a Basic authorization header in a configuration file', () => {
    expect(maskFileSecrets('authorization: Basic dXNlcjpwYXNzd29yZHh4eXo=', 'app.conf')).toBe('authorization: Basic [REDACTED]');
    expect(maskFileSecrets('Authorization=Basic dXNlcjpwYXNzd29yZHh4eXo=', 'app.conf')).toBe('Authorization=Basic [REDACTED]');
  });

  it('masks the values of key, api_key, apiKey and private-key', () => {
    expect(maskFileSecrets('key: qwerty123456', 'app.conf')).toBe('key: [REDACTED]');
    expect(maskFileSecrets('api_key: sk-abcdef123456', 'app.conf')).toBe('api_key: [REDACTED]');
    expect(maskFileSecrets('apiKey: sk-zzz999aaa', 'app.conf')).toBe('apiKey: [REDACTED]');
    expect(maskFileSecrets('accesskey: qwerty123456', 'app.conf')).toBe('accesskey: [REDACTED]');
    expect(maskFileSecrets('private-key: pk-qqq777bbb', 'app.conf')).toBe('private-key: [REDACTED]');
  });

  it('masks a secret key whose name only ends like an ordinary word', () => {
    for (const name of ['commonKey', 'daemonKey', 'screenshotKey', 'addon_key']) {
      expect(maskFileSecrets(`${name}: qwerty123456`, 'app.conf')).toBe(`${name}: [REDACTED]`);
    }
  });

  it('leaves the monkey and turkey keys as they are, in any letter case', () => {
    expect(maskFileSecrets('monkey: banana', 'app.conf')).toBe('monkey: banana');
    expect(maskFileSecrets('turkey: roast', 'app.conf')).toBe('turkey: roast');
    expect(maskFileSecrets('MONKEY: banana', 'app.conf')).toBe('MONKEY: banana');
  });
});

describe('advisor input: shown lines are keyed by file name', () => {
  it('a file named constructor or __proto__ gets its own list of shown lines', () => {
    const prompt = [
      '=== file src/a.js (2 lines) ===',
      '1\tconst a = 1;',
      '2\tconst b = 2;',
      '=== file constructor (1 line) ===',
      '1\tx',
      '=== diff file __proto__ ===',
      '3\t+y',
      '4\t+z',
    ].join('\n');
    const shown = shownFromPrompt(prompt);
    expect(Object.entries(shown)).toEqual([['src/a.js', [1, 2]], ['constructor', [1]], ['__proto__', [3, 4]]]);
  });

  it('a file named toString is kept, and an ordinary file gives the same list as before', () => {
    const shown = shownFromPrompt('=== file toString ===\n5\tq\n=== file notes.md ===\n1\tn\n2\tm\n');
    expect(JSON.stringify(shown)).toBe('{"toString":[5],"notes.md":[1,2]}');
  });

  it('a diff file whose name ends in a parenthetical keeps the whole name as its key', () => {
    const shown = shownFromPrompt('=== diff file notes (draft) ===\n1\t+hello\n=== diff file foo (1) ===\n2\t+bye\n');
    expect(JSON.stringify(shown)).toBe('{"notes (draft)":[1],"foo (1)":[2]}');
  });

  it('the builder suffixes (N lines), (untracked, N lines), (deleted) and (trimmed to the input budget) are stripped; a name ending in another parenthetical is not', () => {
    const prompt = [
      '=== file a.md (2 lines) ===', '1\tx', '2\ty',
      '=== file b.md (untracked, 1 line) ===', '1\tz',
      '=== diff file d.md (trimmed to the input budget) ===', '4\t+new',
      '=== diff file notes (2 lines) ===', '7\t+q',
    ].join('\n');
    expect(Object.keys(shownFromPrompt(prompt))).toEqual(['a.md', 'b.md', 'd.md', 'notes (2 lines)']);
  });

  it('with the names of the input, a name that ends like a suffix is kept whole, and two names that fit one header give no key', () => {
    const prompt = ['=== diff file notes (deleted) ===', '1\t+a', '=== diff file x (deleted) ===', '2\t-b'].join('\n');
    expect(JSON.stringify(shownFromPrompt(prompt, ['notes (deleted)', 'x']))).toBe('{"notes (deleted)":[1],"x":[2]}');
    expect(JSON.stringify(shownFromPrompt('=== diff file notes (deleted) ===\n1\t+a', ['notes', 'notes (deleted)']))).toBe('{}');
  });
});

import { describe, expect, it } from 'vitest';

import { parseRuleFrontmatter } from './parser.js';

// An unquoted condition that is a YAML flow array or a block scalar is not a regex: it is marked invalid, so the rule is skipped.
describe('parseRuleFrontmatter condition values', () => {
  it('marks an unquoted flow array as an invalid field', () => {
    expect(parseRuleFrontmatter('---\ncondition: ["git push --force", "rm -rf"]\n---\nbody').metadata.invalidFields).toEqual(['condition']);
  });

  it('marks a block scalar indicator (| > |- >-) as an invalid field', () => {
    for (const indicator of ['|', '>', '|-', '>-']) {
      expect(parseRuleFrontmatter(`---\ncondition: ${indicator}\n  git push\n---\nbody`).metadata.invalidFields).toEqual(['condition']);
    }
  });

  it('takes a quoted pattern that starts with [ or | literally, with no invalid field', () => {
    expect(parseRuleFrontmatter('---\ncondition: "[ab]"\n---\nbody').metadata).toEqual({ condition: '[ab]' });
    expect(parseRuleFrontmatter("---\ncondition: '|'\n---\nbody").metadata).toEqual({ condition: '|' });
  });
});

// Rule files authored on Windows use CRLF line endings. The frontmatter
// delimiter regex tolerates `\r`, but the multi-line array branch matches
// items with `/^\s+-\s*(.*)$/`, and JS `.`/`$` do not span a trailing `\r`.
// Without normalising line endings, a `\r`-terminated `  - pattern` item
// fails to match and the whole array collapses (globs -> ''), so the rule
// silently applies to nothing.
describe('parseRuleFrontmatter line endings', () => {
  it('parses a multi-line globs array with CRLF line endings', () => {
    const content = [
      '---',
      'globs:',
      '  - "**/*.py"',
      '  - "src/**/*.ts"',
      'alwaysApply: false',
      '---',
      'body',
    ].join('\r\n');

    const { metadata } = parseRuleFrontmatter(content);

    expect(metadata.globs).toEqual(['**/*.py', 'src/**/*.ts']);
  });

  it('matches the LF result for the same multi-line array', () => {
    const lines = [
      '---',
      'globs:',
      '  - "**/*.py"',
      '  - "src/**/*.ts"',
      '---',
      'body',
    ];

    const lf = parseRuleFrontmatter(lines.join('\n'));
    const crlf = parseRuleFrontmatter(lines.join('\r\n'));

    expect(crlf.metadata).toEqual(lf.metadata);
  });

  it('parses a multi-line paths alias array with CRLF line endings', () => {
    const content = [
      '---',
      'paths:',
      '  - "*.md"',
      '---',
      'body',
    ].join('\r\n');

    const { metadata } = parseRuleFrontmatter(content);

    expect(metadata.globs).toEqual(['*.md']);
  });
});

describe('parseRuleFrontmatter brace globs', () => {
  const parseGlobs = (line: string) => parseRuleFrontmatter(`---\n${line}\n---\nbody`).metadata.globs;

  it('keeps commas inside braces in a bare string value', () => {
    expect(parseGlobs('paths: src/**/*.{ts,tsx}')).toEqual(['src/**/*.{ts,tsx}']);
    expect(parseGlobs('paths: src/*.{ts,tsx,}')).toEqual(['src/*.{ts,tsx,}']);
  });

  it('still splits comma-separated patterns outside braces', () => {
    expect(parseGlobs('globs: a/*.{ts,tsx}, b/*.md')).toEqual(['a/*.{ts,tsx}', 'b/*.md']);
    expect(parseGlobs('globs: **/*.ts,**/*.tsx')).toEqual(['**/*.ts', '**/*.tsx']);
    expect(parseGlobs("globs: \"docs/what's-new.md, src/*.ts\"")).toEqual([
      "docs/what's-new.md",
      'src/*.ts',
    ]);
    expect(parseGlobs("globs: docs/what's-new.md, src/*.ts")).toEqual([
      "docs/what's-new.md",
      'src/*.ts',
    ]);
    expect(parseGlobs('globs: a{b.ts, docs/*.md')).toEqual(['a{b.ts', 'docs/*.md']);
    expect(parseGlobs('paths: [a{b.ts, docs/*.md]')).toEqual(['a{b.ts', 'docs/*.md']);
  });

  it('keeps commas inside braces in an unquoted inline array item', () => {
    expect(parseGlobs('paths: [src/*.{ts,tsx}, docs/*.md]')).toEqual(['src/*.{ts,tsx}', 'docs/*.md']);
    expect(parseGlobs('paths: [src/*.{ts,tsx,}, docs/*.md]')).toEqual(['src/*.{ts,tsx,}', 'docs/*.md']);
    expect(parseGlobs("paths: [docs/what's-new.md, src/*.ts]")).toEqual(["docs/what's-new.md", 'src/*.ts']);
    expect(parseGlobs('paths: ["src/*.{ts,tsx}", "docs/*.md"]')).toEqual(['src/*.{ts,tsx}', 'docs/*.md']);
    expect(parseGlobs(String.raw`globs: ['fixtures/\{a,b\}.json']`)).toEqual([
      String.raw`fixtures/\{a,b\}.json`,
    ]);
  });

  it('preserves escaped literal brace globs in a block array', () => {
    const literalGlob = String.raw`fixtures/\{a,b\}.json`;
    const { metadata } = parseRuleFrontmatter(`---\nglobs:\n  - '${literalGlob}'\n---\nbody`);

    expect(metadata.globs).toEqual([literalGlob]);
  });

  it('merges paths and globs without splitting brace alternatives', () => {
    const { metadata } = parseRuleFrontmatter([
      '---',
      'paths: src/**/*.{ts,tsx}',
      'globs: "**/*.md"',
      '---',
      'body',
    ].join('\n'));

    expect(metadata.globs).toEqual(['src/**/*.{ts,tsx}', '**/*.md']);
  });
});

describe('parseRuleFrontmatter UTF-8 BOM', () => {
  it('parses a rule file that starts with a BOM', () => {
    const { metadata, body } = parseRuleFrontmatter('\uFEFF---\nglobs: "src/**/*.ts"\nalwaysApply: false\n---\nrule\uFEFF body');

    expect(metadata.globs).toBe('src/**/*.ts');
    expect(body).toBe('rule\uFEFF body');
  });
});

describe('parseRuleFrontmatter unindented block sequences', () => {
  const parseGlobs = (yaml: string) => parseRuleFrontmatter(`---\n${yaml}\n---\nbody`).metadata.globs;

  it('reads list items written at the same indentation as their key', () => {
    expect(parseGlobs('paths:\n- src/**/*.ts\n- "lib/**"')).toEqual(['src/**/*.ts', 'lib/**']);
    expect(parseGlobs('globs:\n- "**/*.py"')).toEqual(['**/*.py']);
  });

  it('stops at the next key after an unindented list', () => {
    const { metadata } = parseRuleFrontmatter('---\npaths:\n- src/**\nalwaysApply: true\n---\nbody');

    expect(metadata.globs).toEqual(['src/**']);
    expect(metadata.alwaysApply).toBe(true);
  });

  it('still reads indented lists and CRLF lists', () => {
    expect(parseGlobs('paths:\n  - src/**')).toEqual(['src/**']);
    expect(parseRuleFrontmatter('---\r\npaths:\r\n- src/**\r\n---\r\nbody').metadata.globs).toEqual(['src/**']);
  });
});

describe('parseRuleFrontmatter trailing comments', () => {
  const parse = (yaml: string) => parseRuleFrontmatter(`---\n${yaml}\n---\nbody`).metadata;

  it('ignores a comment after alwaysApply', () => {
    expect(parse('alwaysApply: true # applies everywhere').alwaysApply).toBe(true);
  });

  it('ignores a comment after a scalar glob', () => {
    expect(parse('globs: "src/**/*.ts" # typescript only').globs).toBe('src/**/*.ts');
    expect(parse('paths: src/**/*.ts   # typescript only').globs).toBe('src/**/*.ts');
  });

  it('ignores comments after list items and after the key', () => {
    expect(parse('paths: # rule targets\n  - "src/**" # code\n  - lib/**')).toEqual({
      globs: ['src/**', 'lib/**'],
    });
  });

  it('ignores a comment after an inline array', () => {
    expect(parse('globs: ["a/**", "b/**"] # both').globs).toEqual(['a/**', 'b/**']);
  });

  it('keeps # inside quotes and glued to non-space text', () => {
    expect(parse('globs: "docs/ #notes/**"').globs).toBe('docs/ #notes/**');
    expect(parse('globs: docs/#notes/**').globs).toBe('docs/#notes/**');
    expect(parse('globs: docs/#notes/** # rule target').globs).toBe('docs/#notes/**');
    expect(parse('globs: ["docs/ #notes/**", "src/**"] # both').globs).toEqual([
      'docs/ #notes/**',
      'src/**',
    ]);
    expect(parse('globs:\n  - "docs/ #notes/**" # docs').globs).toEqual([
      'docs/ #notes/**',
    ]);
  });
});

describe('parseRuleFrontmatter content conditions', () => {
  const parse = (yaml: string) => parseRuleFrontmatter(`---\n${yaml}\n---\nbody`).metadata;

  it('takes an unquoted or single-quoted condition literally', () => {
    expect(parse("condition: 'rm\\s+-rf'").condition).toBe('rm\\s+-rf');
    expect(parse('condition: rm\\s+-rf').condition).toBe('rm\\s+-rf');
  });

  it('unescapes only backslash and quote in a double-quoted condition', () => {
    expect(parse('condition: "rm\\\\s+-rf"').condition).toBe('rm\\s+-rf');
    expect(parse('condition: "say \\"hi\\""').condition).toBe('say "hi"');
  });

  it('does not split a condition on commas', () => {
    expect(parse('condition: "a{1,3}, b"').condition).toBe('a{1,3}, b');
  });

  it('keeps a " #" inside quotes and drops it outside them', () => {
    expect(parse('condition: "foo #bar"').condition).toBe('foo #bar');
    expect(parse('condition: foo #note').condition).toBe('foo');
  });

  it('reads a list of patterns written as dash lines', () => {
    expect(parse('condition:\n  - "git push"\n  - rm\\s+-rf').condition).toEqual(['git push', 'rm\\s+-rf']);
  });

  it('parses on, action, repeat, tools and conditionFlags', () => {
    const metadata = parse('on: tool-output\naction: deny\nrepeat: always\ntools: [Bash, Write]\nconditionFlags: ms');
    expect(metadata).toMatchObject({ on: 'tool-output', action: 'deny', repeat: 'always', tools: ['Bash', 'Write'], conditionFlags: 'ms' });
  });

  it('marks an enum or flag value that is not allowed as invalid, and keeps no value for it', () => {
    const metadata = parse('on: sometimes\naction: block\nconditionFlags: g');
    expect(metadata.invalidFields).toEqual(['on', 'action', 'conditionFlags']);
    expect(metadata.on).toBeUndefined();
    expect(metadata.action).toBeUndefined();
    expect(metadata.conditionFlags).toBeUndefined();
  });

  it('keeps the other keys of a rule whose flow value is nested too deep', () => {
    const deep = `${'['.repeat(10_000)}${']'.repeat(10_000)}`;
    expect(parse(`alwaysApply: true\nwhen: ${deep}`).alwaysApply).toBe(true);
  });

  it('leaves the metadata of a path rule without content keys unchanged', () => {
    expect(parse('globs: "*.ts"\nalwaysApply: false')).toEqual({ globs: '*.ts', alwaysApply: false });
  });
});

// A YAML comment line inside a multi-line list must not end the list: the items after it are still read.
describe('parseRuleFrontmatter comment lines inside lists', () => {
  it('keeps condition items after a comment line', () => {
    const { metadata } = parseRuleFrontmatter(
      '---\ncondition:\n  - "git push --force"\n  # block destructive resets too\n  - "git reset --hard"\naction: deny\n---\nbody',
    );

    expect(metadata.condition).toEqual(['git push --force', 'git reset --hard']);
    expect(metadata.action).toBe('deny');
  });

  it('keeps glob items after a comment line, including one right under the key', () => {
    expect(parseRuleFrontmatter('---\nglobs:\n  # TypeScript files\n  - "src/**/*.ts"\n---\nbody').metadata.globs).toEqual([
      'src/**/*.ts',
    ]);
    expect(parseRuleFrontmatter('---\nglobs:\n  - "src/**/*.ts"\n  # tests\n  - "test/**/*.ts"\n---\nbody').metadata.globs).toEqual([
      'src/**/*.ts',
      'test/**/*.ts',
    ]);
  });

  it('keeps tool items after a comment line', () => {
    expect(parseRuleFrontmatter('---\ntools:\n  # shell tools\n  - Bash\n  - Read\n---\nbody').metadata.tools).toEqual([
      'Bash',
      'Read',
    ]);
  });
});

// A comma-separated list of quoted items splits on the commas outside the quotes, then unquotes each item.
describe('parseRuleFrontmatter quoted comma-separated lists', () => {
  it('splits double-quoted items', () => {
    expect(parseRuleFrontmatter('---\nglobs: "src/**/*.ts", "lib/**/*.ts"\n---\nbody').metadata.globs).toEqual([
      'src/**/*.ts',
      'lib/**/*.ts',
    ]);
  });

  it('splits single-quoted items', () => {
    expect(parseRuleFrontmatter("---\npaths: 'a/*.py', 'b/*.py'\n---\nbody").metadata.globs).toEqual(['a/*.py', 'b/*.py']);
  });

  it('keeps an apostrophe inside a single quoted string as part of the value', () => {
    expect(parseRuleFrontmatter("---\nglobs: 'docs/what's-new.md, src/*.ts'\n---\nbody").metadata.globs).toEqual([
      "docs/what's-new.md",
      'src/*.ts',
    ]);
  });

  it('keeps an apostrophe inside a quoted list item', () => {
    expect(parseRuleFrontmatter("---\nglobs: 'docs/what's', 'src/*.ts'\n---\nbody").metadata.globs).toEqual([
      "docs/what's",
      'src/*.ts',
    ]);
  });

  it('keeps braces inside a quoted list item', () => {
    expect(parseRuleFrontmatter('---\nglobs: "src/**/*.{ts,tsx}", "lib/*.ts"\n---\nbody').metadata.globs).toEqual([
      'src/**/*.{ts,tsx}',
      'lib/*.ts',
    ]);
  });

  it('splits a list that mixes quoted and unquoted items', () => {
    expect(parseRuleFrontmatter('---\nglobs: "src/*.ts", lib/*.ts\n---\nbody').metadata.globs).toEqual([
      'src/*.ts',
      'lib/*.ts',
    ]);
  });
});

import { afterEach, describe, expect, it } from 'vitest';

import { matchContentRules, shouldApplyRule } from './matcher.js';
import type { ContentRule, RuleMetadata } from './types.js';

const ROOT = '/repo';

function applies(globs: string | string[], relPath: string): boolean {
  return shouldApplyRule({ globs }, `${ROOT}/${relPath}`, ROOT).applies;
}

describe('shouldApplyRule glob matching', () => {
  // `**/` means zero or more directories, so the documented `**/*.py` and
  // `src/**/*.ts` forms must also match files at the root of that path.
  it('matches `**/*.py` at the project root and in subdirectories', () => {
    expect(applies('**/*.py', 'main.py')).toBe(true);
    expect(applies('**/*.py', 'pkg/a.py')).toBe(true);
    expect(applies('**/*.py', 'pkg/sub/a.py')).toBe(true);
    expect(applies('**/*.py', 'main.ts')).toBe(false);
  });

  it('matches `src/**/*.ts` directly inside src and deeper', () => {
    expect(applies('src/**/*.ts', 'src/index.ts')).toBe(true);
    expect(applies('src/**/*.ts', 'src/lib/util.ts')).toBe(true);
    expect(applies('src/**/*.ts', 'lib/index.ts')).toBe(false);
    expect(applies('src/**/*.ts', 'srcx/index.ts')).toBe(false);
  });

  it('keeps `**/` anchored to a path segment', () => {
    expect(applies('**/test.py', 'test.py')).toBe(true);
    expect(applies('**/test.py', 'pkg/test.py')).toBe(true);
    expect(applies('**/test.py', 'mytest.py')).toBe(false);
    expect(applies('**/test.py', 'pkg/mytest.py')).toBe(false);
  });

  it('keeps `*` within one path segment', () => {
    expect(applies('*.ts', 'index.ts')).toBe(true);
    expect(applies('*.ts', 'src/index.ts')).toBe(false);
    expect(applies('src/*.ts', 'src/lib/util.ts')).toBe(false);
  });

  it('keeps a trailing `**` matching everything below a directory', () => {
    expect(applies('docs/**', 'docs/a.md')).toBe(true);
    expect(applies('docs/**', 'docs/x/y/a.md')).toBe(true);
    expect(applies('docs/**', 'src/a.md')).toBe(false);
  });

  // Regex metacharacters in a glob are literal path characters (Next.js route
  // groups, C++ sources). They must neither change the match nor throw.
  it('treats regex metacharacters as literal characters', () => {
    expect(applies('app/(auth)/**', 'app/(auth)/page.tsx')).toBe(true);
    expect(applies('app/(auth)/**', 'app/auth/page.tsx')).toBe(false);
  });

  it('does not throw on a glob that is not a valid regex', () => {
    expect(applies('**/*.c++', 'src/main.c++')).toBe(true);
    expect(applies('**/*.c++', 'src/main.cc')).toBe(false);
    expect(() => applies('src/[broken', 'src/broken')).not.toThrow();
  });

  it('treats a backslash-escaped character as literal', () => {
    expect(applies('app/\\(auth\\)/**', 'app/(auth)/page.tsx')).toBe(true);
    expect(applies('a\\*b.ts', 'a*b.ts')).toBe(true);
    expect(applies('a\\*b.ts', 'axb.ts')).toBe(false);
  });

  it('keeps `[...]` as a character class', () => {
    expect(applies('lib/[ab].ts', 'lib/a.ts')).toBe(true);
    expect(applies('lib/[ab].ts', 'lib/c.ts')).toBe(false);
    expect(applies('lib/[^ab].ts', 'lib/c.ts')).toBe(true);
    expect(applies('lib/[^ab].ts', 'lib/a.ts')).toBe(false);
    expect(applies('lib/[*].ts', 'lib/*.ts')).toBe(true);
  });

  it('expands `{a,b}` brace alternation', () => {
    expect(applies('**/*.{ts,tsx}', 'src/a/b.tsx')).toBe(true);
    expect(applies('**/*.{ts,tsx}', 'main.ts')).toBe(true);
    expect(applies('**/*.{ts,tsx}', 'src/a/b.js')).toBe(false);
    expect(applies('{src,lib}/**/*.py', 'lib/x/y.py')).toBe(true);
    expect(applies('{src,lib}/**/*.py', 'test/x/y.py')).toBe(false);
  });

  it('supports nested and multiple brace groups', () => {
    expect(applies('src/*.{ts,{js,mjs}}', 'src/a.mjs')).toBe(true);
    expect(applies('{a,b}/{x,y}.ts', 'b/x.ts')).toBe(true);
    expect(applies('{a,b}/{x,y}.ts', 'c/x.ts')).toBe(false);
  });

  it('supports empty brace alternatives', () => {
    expect(applies('src/file{,.ts}', 'src/file')).toBe(true);
    expect(applies('src/file{,.ts}', 'src/file.ts')).toBe(true);
    expect(applies('src/*.{ts,tsx,}', 'src/index.')).toBe(true);
    expect(applies('src/*.{ts,tsx,}', 'src/index.js')).toBe(false);
  });

  it('keeps regex anchors literal inside brace alternatives', () => {
    expect(applies('{^README.md,other.md}', 'README.md')).toBe(false);
    expect(applies('{^README.md,other.md}', '^README.md')).toBe(true);
  });

  it('bounds expansion depth for pathological numbers of brace groups', () => {
    const pattern = '{a,b}'.repeat(10_000);
    expect(() => applies(pattern, 'a'.repeat(10_000))).not.toThrow();
    expect(applies(pattern, 'a'.repeat(10_000))).toBe(false);

    const nestedPattern = `${'{'.repeat(10_000)}a,b${'}'.repeat(10_000)}`;
    expect(() => applies(nestedPattern, 'a')).not.toThrow();
    expect(applies(nestedPattern, 'a')).toBe(false);
  });

  it('keeps a brace group without a comma or closing brace literal', () => {
    expect(applies('app/{id}/page.tsx', 'app/{id}/page.tsx')).toBe(true);
    expect(applies('app/{id}/page.tsx', 'app/id/page.tsx')).toBe(false);
    expect(applies('a{b.ts', 'a{b.ts')).toBe(true);
  });

  it('keeps a backslash-escaped brace literal', () => {
    expect(applies('a\\{b,c}.ts', 'a{b,c}.ts')).toBe(true);
    expect(applies('a\\{b,c}.ts', 'ab.ts')).toBe(false);
    expect(applies(String.raw`fixtures/\{a,b\}.json`, 'fixtures/{a,b}.json')).toBe(true);
    expect(applies(String.raw`fixtures/\{a,b\}.json`, 'fixtures/a.json')).toBe(false);
  });
});

function contentRule(metadata: RuleMetadata, relativePath = 'rules/x.md'): ContentRule {
  return { path: `${ROOT}/.omc/${relativePath}`, relativePath, content: 'body', contentHash: relativePath, metadata, projectRoot: ROOT, userLevel: false };
}

describe('content conditions in path matching', () => {
  const savedSwitch = process.env.OMC_CONTENT_RULES;
  afterEach(() => {
    if (savedSwitch === undefined) delete process.env.OMC_CONTENT_RULES;
    else process.env.OMC_CONTENT_RULES = savedSwitch;
  });

  it('with OMC_CONTENT_RULES=1 a rule with a condition never applies to a path, even with globs or alwaysApply', () => {
    process.env.OMC_CONTENT_RULES = '1';
    expect(shouldApplyRule({ condition: 'rm', globs: '*.ts' }, `${ROOT}/a.ts`, ROOT).applies).toBe(false);
    expect(shouldApplyRule({ condition: 'rm', alwaysApply: true }, `${ROOT}/a.ts`, ROOT).applies).toBe(false);
  });

  it('with the switch unset a rule with a condition is a path rule, as before the content rules', () => {
    delete process.env.OMC_CONTENT_RULES;
    expect(shouldApplyRule({ condition: 'rm', globs: '*.ts' }, `${ROOT}/a.ts`, ROOT).applies).toBe(true);
    expect(shouldApplyRule({ condition: 'rm', alwaysApply: true }, `${ROOT}/a.ts`, ROOT)).toEqual({ applies: true, reason: 'alwaysApply' });
  });
});

describe('matchContentRules', () => {
  const bash = { condition: 'git\\s+push\\s+.*--force', on: 'tool-input' as const, tools: ['Bash'], action: 'deny' as const };

  it('matches a condition against the text, case-insensitively by default', () => {
    const rules = [contentRule(bash)];
    expect(matchContentRules(rules, { on: 'tool-input', toolName: 'Bash', text: 'git push --force origin main' }).matches).toHaveLength(1);
    expect(matchContentRules(rules, { on: 'tool-input', toolName: 'Bash', text: 'GIT PUSH --FORCE' }).matches).toHaveLength(1);
    expect(matchContentRules(rules, { on: 'tool-input', toolName: 'Bash', text: 'git push origin main' }).matches).toHaveLength(0);
  });

  it('applies the tools list: a Bash rule does not match Write', () => {
    const text = 'git push --force';
    expect(matchContentRules([contentRule(bash)], { on: 'tool-input', toolName: 'Write', text }).matches).toHaveLength(0);
  });

  it('reads only the rules of the event given', () => {
    const rule = contentRule({ condition: 'DeprecationWarning', on: 'tool-output' });
    expect(matchContentRules([rule], { on: 'tool-input', toolName: 'Bash', text: 'DeprecationWarning' }).matches).toHaveLength(0);
    expect(matchContentRules([rule], { on: 'tool-output', toolName: 'Bash', text: 'DeprecationWarning' }).matches).toHaveLength(1);
  });

  it('a call that names a file matches a rule with globs only when the path matches them', () => {
    const rule = contentRule({ condition: 'TODO', globs: 'src/**/*.ts' });
    expect(matchContentRules([rule], { on: 'tool-input', toolName: 'Write', text: 'TODO', filePath: `${ROOT}/src/a/b.ts` }).matches).toHaveLength(1);
    expect(matchContentRules([rule], { on: 'tool-input', toolName: 'Write', text: 'TODO', filePath: `${ROOT}/docs/a.md` }).matches).toHaveLength(0);
  });

  it('a call without a file path (Bash, final-text) is not filtered by globs, applyTo or an empty globs key', () => {
    const scoped = contentRule({ condition: 'git\\s+push.*--force', globs: '**/*.ts' });
    expect(matchContentRules([scoped], { on: 'tool-input', toolName: 'Bash', text: 'git push --force' }).matches).toHaveLength(1);
    const copilot = contentRule({ condition: 'git\\s+push.*--force', globs: ['**'], action: 'deny' });
    expect(matchContentRules([copilot], { on: 'tool-input', toolName: 'Bash', text: 'git push --force' }).matches).toHaveLength(1);
    const empty = contentRule({ condition: 'TODO', globs: '' });
    expect(matchContentRules([empty], { on: 'tool-input', toolName: 'Bash', text: 'TODO' }).matches).toHaveLength(1);
  });

  it('a list of conditions matches when any one matches', () => {
    const rule = contentRule({ condition: ['alpha', 'beta'] });
    expect(matchContentRules([rule], { on: 'tool-input', toolName: 'Bash', text: 'beta here' }).matches).toHaveLength(1);
  });

  it('an invalid pattern does not throw and does not match', () => {
    const rule = contentRule({ condition: '(' });
    expect(matchContentRules([rule], { on: 'tool-input', toolName: 'Bash', text: '(' }).matches).toHaveLength(0);
  });

  it('a condition that takes too long is timed out in well under a second and reported', () => {
    const rule = contentRule({ condition: '(a+)+$' });
    const started = Date.now();
    const result = matchContentRules([rule], { on: 'tool-input', toolName: 'Bash', text: `${'a'.repeat(40)}!` });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.matches).toHaveLength(0);
    expect(result.timedOut).toEqual([rule]);
  });

  it('cuts the text to 65536 characters before matching', () => {
    const rule = contentRule({ condition: 'needle' });
    const text = `needle${'x'.repeat(70000)}`;
    expect(matchContentRules([rule], { on: 'tool-input', toolName: 'Bash', text: `${'x'.repeat(65536)}needle` }).matches).toHaveLength(0);
    expect(matchContentRules([rule], { on: 'tool-input', toolName: 'Bash', text }).matches).toHaveLength(1);
  });

  it('reports a cut text as truncated, and a rule that does not match the cut text as skipped, not as a clean no-match', () => {
    const rule = contentRule({ condition: 'needle' });
    const result = matchContentRules([rule], { on: 'tool-input', toolName: 'Bash', text: `${'x'.repeat(70000)}needle` });
    expect(result.truncated).toBe(true);
    expect(result.matches).toHaveLength(0);
    expect(result.skipped).toEqual([rule]);
    expect(result.timedOut).toEqual([]);
  });

  it('a text within the limit is not truncated and a rule that does not match is not skipped', () => {
    const rule = contentRule({ condition: 'needle' });
    const result = matchContentRules([rule], { on: 'tool-input', toolName: 'Bash', text: 'nothing here' });
    expect(result.truncated).toBe(false);
    expect(result.skipped).toEqual([]);
  });

  it('the rules after the call budget ran out are skipped: not matched, not timed out, so not disabled', () => {
    const rules = Array.from({ length: 6 }, (_, index) => contentRule({ condition: '^(a|aa)+$' }, `rules/slow-${index}.md`));
    const started = Date.now();
    const result = matchContentRules(rules, { on: 'tool-input', toolName: 'Bash', text: `${'a'.repeat(50)}!` });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.matches).toEqual([]);
    expect(result.timedOut.length).toBeLessThanOrEqual(5);
    expect(result.skipped).toContain(rules[5]);
    expect(result.timedOut.length + result.skipped.length).toBe(6);
  });
});

describe('globs against a rule with a project root', () => {
  const subRoot = `${ROOT}/packages/web`;

  it('does not apply a rule to a file outside its project root, even when the glob would match its path', () => {
    expect(shouldApplyRule({ globs: '**/*.ts' }, `${ROOT}/packages/api/server.ts`, subRoot).applies).toBe(false);
    expect(shouldApplyRule({ globs: '**/*.ts' }, `${ROOT}/other.ts`, subRoot).applies).toBe(false);
  });

  it('still applies a rule to a file inside its project root, and to a name that only starts with two dots', () => {
    expect(shouldApplyRule({ globs: '**/*.ts' }, `${subRoot}/src/a.ts`, subRoot).applies).toBe(true);
    expect(shouldApplyRule({ globs: '**/*.ts' }, `${subRoot}/..cache/a.ts`, subRoot).applies).toBe(true);
  });

  it('does not let a content rule with globs fire on a call that names a file outside its project root', () => {
    const rule = { ...contentRule({ condition: 'TODO', globs: '**/*.ts', on: 'tool-input', action: 'deny' }), projectRoot: subRoot };
    const result = matchContentRules([rule], { on: 'tool-input', toolName: 'Write', filePath: `${ROOT}/packages/api/server.ts`, text: 'TODO fix' });
    expect(result.matches).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it('still applies a user-level content rule with globs to a file outside the project root of the working directory', () => {
    const rule = { ...contentRule({ condition: 'KEY=', globs: '**/.env', on: 'tool-input', action: 'deny' }), projectRoot: subRoot, userLevel: true };
    const result = matchContentRules([rule], { on: 'tool-input', toolName: 'Write', filePath: `${ROOT}/other/.env`, text: 'KEY=1' });
    expect(result.matches).toEqual([rule]);
  });
});

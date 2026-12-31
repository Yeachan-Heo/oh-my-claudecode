import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_API_KEY, OPENAI_PROJECT_KEY, ORDINARY_SENTENCES } from '../../../__tests__/helpers/credential-shapes.js';
import { collectRules, renderRuleLines } from '../rules.js';
import { directiveFixture, memoryFixture, noteFixture } from './helpers.js';

const NOW = 10_000;

describe('collectRules', () => {
  // The switch masks more, also in ordinary text.
  beforeEach(() => {
    vi.stubEnv('OMC_REDACT_KEY_SHAPES', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps active high-priority explicit directives and manual notes, with stable ids', () => {
    const memory = memoryFixture(
      '/project',
      [
        directiveFixture('Use pnpm', 'dir-1a2b3c4d'),
        { ...directiveFixture('Low priority hint', 'dir-bbbbbbbb'), priority: 'normal' },
        { ...directiveFixture('Inferred thing', 'dir-cccccccc'), source: 'inferred' },
        { ...directiveFixture('Expired one', 'dir-dddddddd'), expiresAt: 5_000 },
        directiveFixture('Run tests', 'dir-aaaaaaaa'),
      ],
      [noteFixture('Prefer small functions'), noteFixture('Learned hint', 'learned')],
    );

    const rules = collectRules(memory, NOW);

    expect(rules.map((rule) => rule.text)).toEqual(['Use pnpm', 'Run tests', 'Prefer small functions']);
    expect(rules[0].id).toBe('dir-1a2b3c4d');
    expect(rules[1].id).toBe('dir-aaaaaaaa');
    expect(rules[2].id).toMatch(/^note-[0-9a-f]{8}$/);
  });

  it('returns no rules without memory', () => {
    expect(collectRules(null, NOW)).toEqual([]);
  });

  it('masks tokens and keeps each rule on one line', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const memory = memoryFixture('/project', [
      directiveFixture(`Use ${token} only`, 'dir-1a2b3c4d'),
      directiveFixture('Line one\n<!-- omc:evil -->\nline two', 'dir-aaaaaaaa'),
    ]);

    const [masked, multiline] = collectRules(memory, NOW);

    expect(masked.text).toBe('Use ghp_**** only');
    expect(multiline.text).toBe('Line one omc:evil line two');
    expect(multiline.text).not.toContain('<!--');
  });

  it.each([OPENAI_PROJECT_KEY, GOOGLE_API_KEY])('masks the shape of a $name in directives and notes', ({ prefix, value }) => {
    const memory = memoryFixture('/project', [directiveFixture(`Use ${value} only`, 'dir-1a2b3c4d')], [noteFixture(`Call it with ${value}`)]);

    expect(collectRules(memory, NOW).map((rule) => rule.text)).toEqual([
      `Use ${prefix}[REDACTED] only`,
      `Call it with ${prefix}[REDACTED]`,
    ]);
  });

  it.each([...ORDINARY_SENTENCES, 'Local tests use PASSWORD=short', 'Return 401 if access_token===undefined', 'if (valid&&access_token===undefined) retry'])('keeps text without a known key shape: %s', (sentence) => {
    const memory = memoryFixture('/project', [], [noteFixture(sentence)]);

    expect(collectRules(memory, NOW).map((rule) => rule.text)).toEqual([sentence]);
  });

  const textsOf = (texts: string[]): string[] =>
    collectRules(memoryFixture('/project', texts.map((text, i) => directiveFixture(text, `dir-0000000${i}`))), NOW).map((rule) => rule.text);

  it('masks a GitHub token to its end, also past an underscore and the dots of a JWT', () => {
    const jwt = ['eyJ' + 'a'.repeat(20), 'b'.repeat(30), 'c'.repeat(30)].join('.');
    const tokens = ['ghs_abc_defghijklmnopq', `ghs_123456_${jwt}`, 'ghp_abc-defghijklmnopq', 'github_pat_abc-defghijklmnopq'];
    const masked = ['ghs_', 'ghs_', 'ghp_', 'github_pat_'].map((prefix) => `Never print ${prefix}**** here`);
    expect(textsOf(tokens.map((token) => `Never print ${token} here`))).toEqual(masked);
  });

  it('masks a token parameter of a URL that starts with an equals sign, and a key that a token is compared with', () => {
    expect(textsOf(['Call https://service.example/?token==demo1234&x=1', `Fail if access_token===${GOOGLE_API_KEY.value}`])).toEqual([
      'Call https://service.example/?token=[REDACTED]&x=1',
      'Fail if access_token===AIza[REDACTED]',
    ]);
  });

  it('masks a token parameter and keeps the Markdown around it', () => {
    expect(textsOf(['Use [it](https://example.com?token=examplevalue) first', 'Set `my_token=examplevalue` or <https://example.com?a=1&access_token=examplevalue&b=2>'])).toEqual([
      'Use [it](https://example.com?token=[REDACTED]) first',
      'Set `my_token=[REDACTED]` or <https://example.com?a=1&access_token=[REDACTED]&b=2>',
    ]);
  });

  it('masks a known key shape also with OMC_REDACT_KEY_SHAPES=1', () => {
    vi.stubEnv('OMC_REDACT_KEY_SHAPES', '1');
    const memory = memoryFixture('/project', [], [noteFixture(`Use ${GOOGLE_API_KEY.value} only`)]);

    expect(collectRules(memory, NOW)[0].text).not.toContain(GOOGLE_API_KEY.value);
  });

  it('keeps the header of a private key block, so the check of the file refuses the rule', () => {
    const header = `-----BEGIN ${'PRIVATE'} KEY-----`;
    const memory = memoryFixture('/project', [], [noteFixture(`SIGNING_TOKEN=${header} ${'a'.repeat(64)}`)]);

    expect(collectRules(memory, NOW)[0].text).toContain(header);
  });

  it('keeps ordinary words after Bot and Bearer, and still masks a token-shaped value', () => {
    const memory = memoryFixture('/project', [
      directiveFixture('The Bot account must not push', 'dir-1a2b3c4d'),
      directiveFixture('Bearer authentication is required', 'dir-aaaaaaaa'),
      directiveFixture(`Send Bearer ${'b'.repeat(24)} to the API`, 'dir-bbbbbbbb'),
    ]);

    const [bot, bearer, token] = collectRules(memory, NOW);

    expect(bot.text).toBe('The Bot account must not push');
    expect(bearer.text).toBe('Bearer authentication is required');
    expect(token.text).toBe('Send Bearer **** to the API');
  });

  it('strips nested comment delimiters so no marker survives in the rule text', () => {
    const memory = memoryFixture('/project', [
      directiveFixture('Keep strict mode <!<!---->-- omc:spoofed --<!---->>', 'dir-real'),
    ], [noteFixture('Note <!<!---->-- hides trailing text')]);

    const [directive, note] = collectRules(memory, NOW);

    expect(directive.text).toBe('Keep strict mode omc:spoofed');
    expect(renderRuleLines([directive])).toEqual(['- Keep strict mode omc:spoofed <!-- omc:dir-real -->']);
    expect(note.text).toBe('Note hides trailing text');
    expect(note.text).not.toMatch(/<!--|-->/);
  });
});

describe('renderRuleLines', () => {
  it('renders one bullet per rule with its marker', () => {
    expect(renderRuleLines([{ id: 'dir-1a2b3c4d', text: 'Use pnpm' }])).toEqual([
      '- Use pnpm <!-- omc:dir-1a2b3c4d -->',
    ]);
  });
});

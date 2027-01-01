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

  it.each([...ORDINARY_SENTENCES, 'Local tests use PASSWORD=short', 'if (valid&&access_token===undefined) retry', 'Use [it](https://example.com?token=example) first', 'Send { "token": "string" }'])('keeps text without a known key shape: %s', (sentence) => {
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

  it.each(['', '1'])('masks the signature of an emphasized GitHub JWT that holds a key shape (OMC_REDACT_KEY_SHAPES=%s)', (keyShapes) => {
    vi.stubEnv('OMC_REDACT_KEY_SHAPES', keyShapes);
    const jwt = ['ghs_eyJ' + 'a'.repeat(20), 'b'.repeat(10) + '-sk-' + 'c'.repeat(12) + 'd'.repeat(10), 'e'.repeat(30)].join('.');

    const masked = textsOf([`Use _${jwt}_ here`, `Use __${jwt}__ here`]);

    for (const text of masked) {
      expect(text).toMatch(/^Use _+ghs_\*+_* here$/);
      expect(text).not.toContain('bbbbbbbbbb');
      expect(text).not.toContain('cccccccccccc');
      expect(text).not.toContain('eeeeeeeeee');
    }
  });

  it('masks a key that a token is compared with, and masks nothing more in a masked rule', () => {
    const [masked] = textsOf([`Fail if access_token===${GOOGLE_API_KEY.value} or ghs_abc_defghijklmnopq`]);
    expect(masked).toBe('Fail if access_token===AIza[REDACTED] or ghs_****');
    expect(textsOf([masked])).toEqual([masked]);
  });

  const hexKey = `${'0a'.repeat(12)}.${'b'.repeat(14)}`;
  const jwtToken = ['ghs_eyJ' + 'x'.repeat(20), 'y'.repeat(30), 'z'.repeat(30)].join('.');

  it.each([
    [OPENAI_PROJECT_KEY.value, 'sk-proj-[REDACTED]'], [GOOGLE_API_KEY.value, 'AIza[REDACTED]'], [hexKey, '[REDACTED]'],
    [`ghp_${'a'.repeat(36)}`, 'ghp_****'], [jwtToken, 'ghs_****'], [jwtToken.replace('ghs_', 'ghs_123456_'), 'ghs_****'],
    [['xoxb', '123456', '123456', 'abc_somemore'].join('-'), 'xoxb-****'], [`xapp-1-${'A1'.repeat(10)}`, 'xapp-****'],
    [`glrt-${'a'.repeat(20)}`, 'glrt-****'], [`123456789:${'A'.repeat(35)}`, '123456789:****'],
  ])('masks %s in Markdown, at the end of a sentence and after a name', (key, masked) => {
    const around = [['__', '__'], ['_', '_.'], ['**', '**'], ['`', '`'], ['', '.'], ['', '...'], ['api_key=', '']];
    const texts = around.map(([before, after]) => `Use ${before}${key}${after}`);
    expect(texts.flatMap((text) => textsOf([text]))).toEqual(around.map(([before, after]) => `Use ${before}${masked}${after}`));
  });

  it.each(['', '1'])('keeps the emphasis around a phrase that ends with a key (OMC_REDACT_KEY_SHAPES=%s)', (keyShapes) => {
    vi.stubEnv('OMC_REDACT_KEY_SHAPES', keyShapes);
    expect(textsOf([`_Never use ghp_${'a'.repeat(36)}_.`, `__Never use ${hexKey}__`, `__Never use ${jwtToken}__`])).toEqual(['_Never use ghp_****_.', '__Never use [REDACTED]__', '__Never use ghs_****__']);
    expect(textsOf(['Validate ghp_token.credentials.accessToken'])).toEqual(['Validate ghp_****.credentials.accessToken']);
  });

  it('masks an emphasized key that starts with an underscore after its prefix, and a long JWT', () => {
    expect(textsOf([`__sk-proj-_${'a'.repeat(40)}__`])).toEqual(['__sk-proj-[REDACTED]__']);
    expect(textsOf([`Use ghs_123456_eyJ${'a'.repeat(20)}.${'b'.repeat(5000)}.${'c'.repeat(40)} here`])).toEqual(['Use ghs_**** here']);
  });

  it('masks an emphasized Bearer or Bot value inside emphasized text, and keeps emphasized prose', () => {
    const value = 'a1B2'.repeat(8);
    for (const word of ['Bearer', 'bearer', 'Bot']) {
      expect(textsOf([`_${word} _${value}_`, `__Send ${word} _${value}___`, `Use __${word} _${value}___ here`])).toEqual([`_${word} ****_`, `__Send ${word} ****`, `Use __${word} ****___ here`]);
    }
    const prose = ['_Bearer of bad news_', '_Bot _accounts_ must not push_', `my_bearer ${value}`];
    expect(textsOf(prose)).toEqual(prose);
  });

  it('masks the value of a name that starts like a GitHub token with OMC_REDACT_KEY_SHAPES=1', () => {
    vi.stubEnv('OMC_REDACT_KEY_SHAPES', '1');
    const value = 'canary-value';
    for (const text of textsOf([`ghs_eyJ_TOKEN=${value}`, `ghs_eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}_TOKEN=${value}`])) {
      expect(text).toMatch(/^ghs_\*{4}/);
      expect(text).not.toContain(value);
      expect(text).not.toContain('bbb');
    }
  });

  it('masks a GitHub token with a JWT behind a name, and one with a part that looks like another key', () => {
    expect(textsOf([`prefix_${jwtToken}`, `Use my_prefix_${jwtToken}.`])).toEqual(['prefix_ghs_****', 'Use my_prefix_ghs_****.']);
    const value = 'a1B2'.repeat(6);
    expect(textsOf([`_Bearer ${value}_ghs_eyJabcde.def.ghi_`, `Bearer ${value}._ghs_bbbbbbbbbb.${'c'.repeat(30)}`])).toEqual(['_Bearer ****_', 'Bearer ****']);
    const keyShaped = `ghs_eyJ${'x'.repeat(20)}.eyJ${'y'.repeat(20)}-sk-${'y'.repeat(20)}.${'z'.repeat(30)}`;
    expect(textsOf([`Use __${keyShaped}__ here`, `Use _${keyShaped}_.`])).toEqual(['Use __ghs_****__ here', 'Use _ghs_****_.']);
    const liveKey = ['sk', 'live', 'a'.repeat(16)].join('_');
    const texts = [`prefix_${keyShaped}`, `Use prefix_ghs_eyJabc.def-${liveKey}.signature here`, `Use _ghs_eyJabc-${liveKey}.def.signature_`];
    expect(textsOf(texts)).toEqual(['prefix_ghs_****', 'Use prefix_ghs_**** here', 'Use _ghs_****_']);
  });

  it('masks a key with an underscore at an edge of its parts', () => {
    const hex = '0a'.repeat(12);
    const texts = [`Use _${hex}.abcdefg__ only`, `See ...__${hex}.abcdefgh__`, `Use ${hex}.abcdefg_.`, `Use ${hex}.abcdefg_ only`, `Use api_key=${hex}.abcdefg_ only`, `Use api_key=${hex}._${'b'.repeat(14)} only`];
    for (const [i, text] of textsOf(texts).entries()) expect(text, texts[i]).not.toContain(hex);
    expect(textsOf([`Send Bearer eyJ${'a'.repeat(20)}.${'b'.repeat(20)}._${'c'.repeat(20)} here`])).toEqual(['Send Bearer **** here']);
  });

  it('builds no marker from a delimiter that holds a NUL, and still finds a key after one', () => {
    expect(textsOf(['Note <!\0-- omc:other --\0>', `TOKEN\0ghp_${'a'.repeat(36)}`])).toEqual(['Note <! -- omc:other -- >', 'TOKEN ghp_****']);
  });

  it('keeps underscores, dots and equals signs of ordinary text', () => {
    const texts = ['Call __init__ and _private_name_.', 'Open https://xapp.example-company.com/ghp_ first', 'Set A_B=0a and a.b.c...', `See ${'_'.repeat(20_000)}a`];
    expect(textsOf(texts)).toEqual(texts);
  });

  it('masks a known key shape also with OMC_REDACT_KEY_SHAPES=1', () => {
    vi.stubEnv('OMC_REDACT_KEY_SHAPES', '1');
    expect(textsOf([`Use ${hexKey} only`])).toEqual(['Use [REDACTED] only']);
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

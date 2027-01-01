/* global process */
// Redaction of secrets in provider messages: six
// credential shapes, JSON fields, labels kept, plain texts unchanged, provider key shapes).
import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { GITHUB_TOKENS, OTHER_TOKENS } from '../helpers/credential-shapes.js';

const require = createRequire(import.meta.url);
const { mask, maskSpecific } = require('../../../scripts/provider/lib/redact.cjs');
const { redactPatterns, secretsInText, maskSecrets, maskFileSecrets } = require('../../../scripts/provider/lib/advisor-input.cjs');

describe.skipIf(process.platform === 'win32')('mask (secret redaction)', () => {
  it('(17) masks the six credential shapes, JSON fields and provider keys; labels stay; plain texts are unchanged', () => {
    const bearer = mask('Authorization: Bearer abc.123_XYZ-456defgh7890');
    expect(bearer).toMatch(/\bBearer\s+\[REDACTED\]/);
    expect(bearer).not.toContain('abc.123_XYZ');

    const sk = mask('bad key sk-abc123def456ghi789');
    expect(sk).toMatch(/sk-\[REDACTED\]/);
    expect(sk).not.toContain('abc123def456ghi789');

    const ghp = mask(`ghp_${'a1'.repeat(18)}`);
    expect(ghp).toMatch(/ghp_\[REDACTED\]/);
    expect(ghp).not.toContain('a1'.repeat(18));

    const aiza = mask(`AIza${'Ab1-_'.repeat(7)}`);
    expect(aiza).toMatch(/AIza\[REDACTED\]/);
    expect(aiza).not.toContain('Ab1-_Ab1-_');

    const token = mask('https://callback.example/cb?token=fixture-1234-value&x=1');
    expect(token).toMatch(/token=\[REDACTED\]&x=1/);
    expect(token).not.toContain('fixture-1234-value');

    const accessToken = mask('access_token=long-fixture-1234567890');
    expect(accessToken).toMatch(/access_token=\[REDACTED\]/);
    expect(accessToken).not.toContain('long-fixture-1234567890');

    const blob = mask('x A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v z');
    expect(blob).toContain('[REDACTED]');
    expect(blob).not.toContain('A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v');

    const json = mask('{"msg":"bad key","api_key":"fixture-value","token":"second-fixture-value"}');
    expect(json).toContain('"api_key":"[REDACTED]"');
    expect(json).toContain('"token":"[REDACTED]"');
    expect(json).toContain('bad key');
  });

  it('leaves fixed messages, paths and endpoints without changes', () => {
    const stale = [
      'no usable provider API key (file missing, empty, or with whitespace inside); start aborted, claude was not launched',
      'OMC_PROVIDER_BASE_URL and OMC_PROVIDER_API_KEY_FILE must be set together',
      '/home/user/.omc/state/provider/acme/worker-settings/worker-team-a-1731686400000-ab12cd34.json',
      'https://llm.acme.example/anthropic',
    ];
    for (const text of stale) {
      expect(mask(text), text).toBe(text);
    }
  });

  it('masks a provider key in every context: bare, after "key:", in JSON, after api_key=, in a URL', () => {
    const key = '6789012345abcdef6789012345abcdef.AbCdEfGhIjKlMnOp';
    const contexts = [
      ['bare', `key ${key} in the text`],
      ['after key:', `key: ${key}`],
      ['in JSON', `{"error":{"message":"bad key ${key}"}}`],
      ['after api_key=', `api_key=${key}`],
      ['in URL', `https://host.example/cb?api_key=${key}`],
    ];
    for (const [name, text] of contexts) {
      const out = mask(text);
      expect(out, name).toContain('[REDACTED]');
      expect(out, name).not.toContain('AbCdEfGhIjKlMnOp');
      expect(out, name).not.toContain('6789012345abcdef');
    }
  });

  it('masks Groq, xAI and AWS access keys and keeps names that only start like them', () => {
    const twenty = 'AbCdEfGhIj0123456789';
    expect(mask(`bad key gsk_${twenty} and xai-${twenty}`)).toBe('bad key gsk_[REDACTED] and xai-[REDACTED]');
    expect(mask('ids AKIAIOSFODNN7EXAMPLE, ASIAIOSFODNN7EXAMPLE')).toBe('ids AKIA[REDACTED], ASIA[REDACTED]');
    const kept = 'gsk_renderer_new_for_surface in xai-compatible-provider-config for ASIAPACIFIC';
    expect(mask(kept)).toBe(kept);
  });

  it('masks Stripe-style sk_live_, sk_test_, rk_live_ and rk_test_ keys', () => {
    expect(
      mask('keys sk_live_abcdEFGH1234ijkl, sk_test_abcdEFGH1234ijkl, rk_live_abcdEFGH1234ijkl and rk_test_abcdEFGH1234ijkl'),
    ).toBe('keys sk_live_[REDACTED], sk_test_[REDACTED], rk_live_[REDACTED] and rk_test_[REDACTED]');
  });

  it('is idempotent on its own output', () => {
    const once = mask('sk-abc123def456ghi789 and token=fixture-1234');
    expect(mask(once)).toBe(once);
  });
});

describe('the secret scan of the advisor input', () => {
  const twenty = 'AbCdEfGhIj0123456789';

  it('finds and redacts Groq, xAI and temporary AWS keys', () => {
    const keys = [`gsk_${twenty}`, `xai-${twenty}_tail`, 'ASIAIOSFODNN7EXAMPLE'];
    const text = `a ${keys.join(' b ')} c`;
    expect(secretsInText(text).sort()).toEqual([...keys].sort());
    expect(redactPatterns(text)).toBe('a [REDACTED] b [REDACTED] b [REDACTED] c');
  });

  it.each([...GITHUB_TOKENS, ...OTHER_TOKENS])('finds and redacts a whole $name', ({ value }) => {
    const text = `a ${value} b`;
    expect(secretsInText(text)).toEqual([value]);
    expect(redactPatterns(text)).toBe('a [REDACTED] b');
  });

  it('redacts a whole Slack cookie whose slashes JSON has escaped, and a Google key that holds the start of another key', () => {
    const cookie = 'xoxd-' + ['a1'.repeat(4), 'b'.repeat(20), 'c'.repeat(8)].join('\\/');
    expect(redactPatterns(`{"d":"${cookie.replace('\\/', '\\u002B').replace('\\/', '\\u002f')}"}`)).toBe('{"d":"[REDACTED]"}');
    const json = `{"d":"${cookie}"}`;
    expect(redactPatterns(json)).toBe('{"d":"[REDACTED]"}');
    expect(redactPatterns(JSON.stringify({ stdin: json }))).toBe(JSON.stringify({ stdin: '{"d":"[REDACTED]"}' }));
    expect(redactPatterns(`x AIza${'A'.repeat(12)}sk-${'b'.repeat(20)} y`)).toBe('x [REDACTED] y');
    expect(redactPatterns(`x sk-proj-${'b'.repeat(20)}AIza${'A'.repeat(40)} y`)).toBe('x [REDACTED] y');
  });

  it('redacts a whole Google key behind a cut-off one', () => {
    for (const cut of [10, 30]) expect(redactPatterns(`x AIza${'x'.repeat(cut)}_AIza${'B'.repeat(35)} y`)).toBe('x [REDACTED] y');
  });

  it('finds nothing in a short placeholder of GitLab, Slack or Google', () => {
    expect(secretsInText('glpat-xxxxxxxxxx xoxb-your-token xoxp-xxxxxxxxxx AIzaXXXXXXXXXX /usr/share/doc/xapp-gtk3-module/changelog.gz tests/xoxb-test/fixtures/incoming-event.json tests/xoxd-test/fixtures/incoming-event.json tests/xoxo-microformat-roundtrip.test.ts')).toEqual([]);
  });

  it.each([...GITHUB_TOKENS, ...OTHER_TOKENS])('finds the $name after an underscore and after an escaped character', ({ value }) => {
    expect(secretsInText(`_${value} is the token`)).toEqual([value]);
    expect(secretsInText(JSON.stringify({ stdin: `octocat\n${value}\n` }))).toEqual([value]);
    for (const escape of ['%2F', '\\u003d', '\\t']) expect(redactPatterns(`a${escape}${value} b`)).toBe(`a${escape}[REDACTED] b`);
  });

  it('masks all parts of a GitHub installation token in the text of a webchat package', () => {
    const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const jwt = [part({ alg: 'RS256', typ: 'JWT' }), part({ iss: '12345', exp: 1800000000 }), 'Sg1_-x'.repeat(50)].join('.');
    for (const token of [`ghs_${jwt}`, `ghs_12345_${jwt}`]) {
      expect(maskSecrets(`x ${token} y`)).toBe('x [REDACTED] y');
      expect(maskSecrets(`x\\n${token}-${token} y`)).toMatch(/^x\\n(?:\[REDACTED\]){1,2} y$/);
    }
  });

  describe('a GitHub installation token with a JWT in messages and files', () => {
    const payload = `eyJpYXQ${'b'.repeat(40)}`;
    const jwt = (signature = 'Sg1_-x'.repeat(50), id = '123456_') => `ghs_${id}eyJ${'a'.repeat(33)}.${payload}.${signature}`;
    const masks = [mask, maskSpecific, maskSecrets, (text) => maskFileSecrets(text, 'notes.txt'), (text) => maskFileSecrets(text, 'client.ts')];

    it('leaves no part of it visible', () => {
      for (const masked of masks) {
        for (const id of ['', '123456_']) expect(masked(`Use ${jwt(undefined, id)}. Then`)).toMatch(/^Use (?:ghs_)?\[REDACTED\](?:\.\[REDACTED\]){0,2}\. Then$/);
      }
    });

    it('finds it after an escape, an underscore and another token', () => {
      for (const masked of masks) {
        for (const before of ['\\n', '%2F', '\\u003d', '_', 'prefix_', `ghp_${'d'.repeat(36)}`, `${jwt()}-`, jwt()]) {
          const text = masked(`x${before}${jwt()} y`);
          for (const part of ['eyJ', 'Sg1_', 'aaa', 'bbb']) expect(text, before).not.toContain(part);
          expect(text).toMatch(/ y$/);
        }
      }
    });

    it('masks the payload when the signature looks like another key', () => {
      for (const signature of [`sk-${'c'.repeat(40)}`, `AIza${'c'.repeat(35)}`, `ghs_${'c'.repeat(40)}`, `${'c'.repeat(20)}-sk-${'c'.repeat(20)}`, `${'c'.repeat(40)}-ghp_${'d'.repeat(36)}`]) {
        for (const masked of masks) expect(masked(`Use ${jwt(signature)} here`)).not.toMatch(/bbb|ccc/);
      }
    });

    it('masks the payload when the text ends inside the token', () => {
      const whole = jwt('c'.repeat(40));
      for (const masked of masks) {
        for (const cut of [20, 39, 40, 41, 48]) expect(masked(`${whole.slice(0, -cut)}\n[${cut} bytes cut]`), `${cut}`).not.toContain('bbb');
      }
    });

    it('reads a long text without a limit on its runs', () => {
      const long = 'x'.repeat(8 * 1024 * 1024);
      expect(maskSpecific(`${jwt()}\n${long}`).endsWith(`\n${long}`)).toBe(true);
      expect(maskSpecific(jwt(long))).not.toContain('xxx');
    });

    it('keeps the Markdown emphasis around it', () => {
      for (const masked of [maskSpecific, masks[3], masks[4]]) {
        for (const edge of ['_', '__']) expect(masked(`Use ${edge}${jwt()}${edge} here`)).toMatch(new RegExp(`^Use ${edge}ghs_\\[REDACTED\\]\\.\\[REDACTED\\]\\.\\[REDACTED\\]${edge} here$`));
      }
    });

    it('still masks a named value right behind it', () => {
      for (const masked of [mask, maskSpecific, masks[3]]) {
        for (const name of ['_token', '&token', '-api_key']) expect(masked(`${jwt()}${name}=unrelated1234`), name).not.toContain('unrelated1234');
      }
    });

    it('keeps what follows a token that is no JWT', () => {
      for (const host of ['example.github.com', 'enterprise.githubinternal.com']) expect(maskSpecific(`https://ghs_${'a'.repeat(36)}.${host}/path`)).toBe(`https://ghs_[REDACTED].${host}/path`);
    });
  });

  it('redacts the value of a name that starts with a key', () => {
    expect(redactPatterns(`ghp_${'a'.repeat(36)}_TOKEN="hunter2hunter2:Bearer ${twenty}"`)).toBe('[REDACTED]');
  });

  it('redacts a whole GitHub token that holds the start of another key', () => {
    const token = ['ghs_123456_eyJ' + 'a'.repeat(17), 'b'.repeat(30), 'sk-' + 'c'.repeat(40)].join('.');
    const joined = `ghp_${'a'.repeat(36)}`.repeat(2);
    const outer = `sk-proj-ghp_${'a'.repeat(36)}-bcd`;
    expect(secretsInText(`x ${outer} y`)[0]).toBe(outer);
    const pat = `github_pat_${'a'.repeat(19)}ghp_${'b'.repeat(59)}`;
    const mixed = `ghp_${'a'.repeat(36)}${token}`;
    const partial = `ghp_${'a'.repeat(36)}sk-${'b'.repeat(32)}`;
    expect(secretsInText(`x ${partial} y`)[0]).toBe(partial);
    // The AI comment watcher replaces each hit wherever it stands, also where no pattern finds the key.
    expect(secretsInText(`Bearer gsk_${twenty} "\\ngsk_${twenty}"`)).toEqual([`Bearer gsk_${twenty}`, `gsk_${twenty}`]);
    expect(secretsInText(`AKIA${'A'.repeat(16)}gsk_${twenty}`)).toContain(`gsk_${twenty}`);
    const many = Array.from({ length: 60 }, (_, i) => `Bearer ${i}${'b'.repeat(40)}`).join('\n');
    expect(secretsInText(`${many}\nBearer gsk_${twenty}`)).toContain(`gsk_${twenty}`);
    const short = 'sk-' + 'd'.repeat(20);
    expect(secretsInText(`${short} ${short}${'e'.repeat(9)}`)).toEqual([`${short}${'e'.repeat(9)}`, short]);
    const aws = 'AKIA' + 'A'.repeat(16);
    for (const value of [`${aws}gsk_${twenty}`, `ghp_${'a'.repeat(36)}${aws}gsk_${twenty}`]) expect(redactPatterns(`x ${value} y`)).toBe('x [REDACTED] y');
    expect(redactPatterns(`${aws}-based ${aws}Bearer ${twenty}`)).toBe('[REDACTED]-based [REDACTED][REDACTED]');
    expect(redactPatterns(`x Bearer ${aws}_Bearer ${twenty}_Bearer ${twenty} y`)).toBe('x [REDACTED] y');
    expect(redactPatterns(`ghp_${'a'.repeat(36)}_TOKEN=another${'S'.repeat(9)}`)).toBe('[REDACTED]');
    for (const value of [joined, outer, mixed, partial, token, token.replace('123456_', ''), pat]) expect(redactPatterns(`x ${value} y`)).toBe('x [REDACTED] y');
    for (const between of ['', '_', '-']) {
      for (const jwt of [token, token.replace('123456_', '')]) expect(redactPatterns(`x ${jwt}${between}${jwt} y`)).toMatch(/^x (?:\[REDACTED\]){1,2} y$/);
    }
  });

  it('finds nothing in a short GitHub placeholder or a name that holds the prefix', () => {
    expect(secretsInText('ghp_xxxxxxxxxx github_pat_xxxxxxxxxx ghs_1_eyJx ghs_123456_eyJxxx.yyy.zzz highs_and_lows_of_the_users_and_their_open_pull_requests test_github_pat_authentication_falls_back_to_anonymous_access')).toEqual([]);
  });

  it('finds nothing in names that only start like them', () => {
    expect(secretsInText('gsk_renderer_new_for_surface xai-compatible-provider-config ASIAPACIFIC EURASIAIOSFODNN7EXAMPLE')).toEqual([]);
  });
});

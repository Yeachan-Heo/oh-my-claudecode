/* global performance */
/**
 * maskHighConfidenceSecrets (scripts/lib/jev-mask.mjs): the narrow profile. Each credential shape it covers is masked, and
 * the ordinary text that the wide profile (maskSecrets) would damage is returned byte for byte.
 */

import { describe, expect, it } from 'vitest';

import { maskHighConfidenceSecrets } from '../../scripts/lib/jev-mask.mjs';
import { maskStoredSecretsWith } from '../../scripts/lib/secret-literals.mjs';

const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const GITHUB_TOKEN = `ghp_${'0123456789abcdefghijklmnopqrstuvwxyz'}`;

describe('maskHighConfidenceSecrets: a password in quotes', () => {
  it('masks a quoted password with spaces up to the closing quote, escaped quotes included', () => {
    expect(maskHighConfidenceSecrets('echo DB_PASSWORD="Zlote Haslo 2026!"')).toBe('echo DB_PASSWORD="***"');
    expect(maskHighConfidenceSecrets('echo DB_PASSWORD="say \\"hi\\" 2026x!" tail')).toBe('echo DB_PASSWORD="***" tail');
    expect(maskHighConfidenceSecrets("echo DB_PASSWD='two words 7'")).toBe("echo DB_PASSWD='***'");
  });

  it('keeps a quoted password that is a type name or has no digit and no special character', () => {
    expect(maskHighConfidenceSecrets('password: "string"')).toBe('password: "string"');
    expect(maskHighConfidenceSecrets('password: "abcdefgh"')).toBe('password: "abcdefgh"');
  });
});

describe('maskHighConfidenceSecrets: shapes it masks', () => {
  it('masks the AWS key ids ABIA and ACCA and the Google key AIza', () => {
    for (const key of ['ABIAIOSFODNN7EXAMPLE', 'ACCAIOSFODNN7EXAMPLE', `AIza${'Ab1-_'.repeat(7)}`]) {
      const masked = maskHighConfidenceSecrets(`key ${key} end`);
      expect(masked).not.toContain(key);
      expect(masked).toContain(' end');
    }
  });

  it('masks the value of an environment assignment whose name ends in KEY', () => {
    expect(AWS_SECRET).toHaveLength(40);
    const masked = maskHighConfidenceSecrets(`AWS_SECRET_ACCESS_KEY=${AWS_SECRET}\nok`);
    expect(masked).not.toContain(AWS_SECRET);
    expect(masked).toBe('AWS_SECRET_ACCESS_KEY=***\nok');
  });

  it('masks a GitHub token of 36 characters after its prefix', () => {
    expect(GITHUB_TOKEN).toHaveLength(40);
    const masked = maskHighConfidenceSecrets(`token found: ${GITHUB_TOKEN}`);
    expect(masked).not.toContain(GITHUB_TOKEN);
    expect(masked).toContain('ghp_***');
  });

  it('masks the password of a URL with credentials', () => {
    expect(maskHighConfidenceSecrets('clone https://deploy:hunter2zz@example.com/repo.git')).toBe('clone https://deploy:***@example.com/repo.git');
  });

  it('masks the password of a URL whose user name is empty', () => {
    expect(maskHighConfidenceSecrets('redis://:hunter2zz@127.0.0.1:6379/0')).toBe('redis://:***@127.0.0.1:6379/0');
  });

  it('masks the password of a URL longer than 1024 characters', () => {
    expect(maskHighConfidenceSecrets(`clone https://deploy:${'x'.repeat(1100)}@example.com/repo.git`)).toBe('clone https://deploy:***@example.com/repo.git');
  });

  it('masks a password of 10 million characters with no slash', () => {
    expect(maskHighConfidenceSecrets(`https://ada:${'p'.repeat(10_000_000)}@example.com`)).toBe('https://ada:***@example.com');
  }, 120_000);

  it('does not overflow the stack on a BEGIN line with 5 million words', () => {
    expect(() => maskHighConfidenceSecrets('-----BEGIN ' + 'A '.repeat(5_000_000))).not.toThrow();
  }, 300_000);

  it('masks a password of 40 million characters with slashes', () => {
    expect(maskHighConfidenceSecrets(`https://ada:${'p/'.repeat(20_000_000)}@example.com`)).toBe('https://ada:***@example.com');
  }, 300_000);

  it('masks a token prefix that follows an underscore', () => {
    expect(maskHighConfidenceSecrets('env_sk-abcdefghijklmnopqrstuvwx')).toBe('env_sk-***');
    expect(maskHighConfidenceSecrets(`x_${GITHUB_TOKEN}`)).toBe('x_ghp_***');
    expect(maskHighConfidenceSecrets('_AKIAIOSFODNN7EXAMPLE')).toBe('_AKIA***');
  });

  it('masks the hf, npm, live key, gsk and xai shapes that follow an underscore', () => {
    expect(maskHighConfidenceSecrets('x_hf_0123456789abcdef')).toBe('x_hf_***');
    expect(maskHighConfidenceSecrets('x_npm_0123456789abcdef')).toBe('x_npm_***');
    expect(maskHighConfidenceSecrets('a_sk_live_0123456789abcdef')).toBe('a_sk_live_***');
    expect(maskHighConfidenceSecrets('a_gsk_abcdefghijklmnopqrst')).toBe('a_gsk_***');
    expect(maskHighConfidenceSecrets('a_xai-abcdefghijklmnopqrst')).toBe('a_xai-***');
  });

  it('masks Authorization and Cookie header values and bearer tokens', () => {
    expect(maskHighConfidenceSecrets('Authorization: Bearer abcdefghijklmnop')).toBe('Authorization: Bearer ***');
    expect(maskHighConfidenceSecrets('Authorization: Bot NTA1MjM4NTkz.mfa.AbCdEfGhIjKlMnOp')).toBe('Authorization: ***');
    expect(maskHighConfidenceSecrets('Cookie: session=abc123; other=1')).toBe('Cookie: ***');
    expect(maskHighConfidenceSecrets('{"Cookie":"sid=abc123"}')).toBe('{"Cookie":"***"}');
    expect(maskHighConfidenceSecrets('curl -H "x" bearer abcdefghijklmnop')).toBe('curl -H "x" bearer ***');
  });

  it('masks the password of a command flag', () => {
    expect(maskHighConfidenceSecrets('app --password hunter2zz --verbose')).toBe('app --password *** --verbose');
    expect(maskHighConfidenceSecrets('sshpass -p hunter2zz ssh host')).toBe('sshpass -p *** ssh host');
  });

  it('masks a token prefix, an AWS access key id and a JWT', () => {
    expect(maskHighConfidenceSecrets('key sk-abcdefghijklmnopqrstuvwx')).toBe('key sk-***');
    expect(maskHighConfidenceSecrets('id AKIAIOSFODNN7EXAMPLE end')).toBe('id AKIA*** end');
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    expect(maskHighConfidenceSecrets(`jwt ${jwt}`)).toBe('jwt eyJ***');
  });

  it('masks the body of a private key block', () => {
    const block = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----';
    const masked = maskHighConfidenceSecrets(`before\n${block}\nafter`);
    expect(masked).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC');
    expect(masked).toContain('after');
  });

  it('reads a long run of name characters with many keywords in linear time', () => {
    const run = 'KEY'.repeat(50_000);
    const started = performance.now();
    expect(maskHighConfidenceSecrets(run)).toBe(run);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('masks many occurrences of a stored literal in time linear in the text length', () => {
    const literals = ['violet harbor lantern'];
    const run = (n) => {
      const text = 'violet harbor lantern '.repeat(n);
      const started = performance.now();
      const masked = maskStoredSecretsWith(text, literals, maskHighConfidenceSecrets);
      const elapsed = performance.now() - started;
      expect(masked).not.toContain('violet');
      return elapsed;
    };
    run(500);
    const best = (n) => Math.min(...Array.from({ length: 3 }, () => run(n)));
    const small = best(5000);
    const large = best(20_000);
    // Four times the text takes about four times as long; a quadratic merge takes about sixteen times or more. The floor keeps
    // a fast machine (or a slow one) from failing on timer noise alone.
    expect(large).toBeLessThan(Math.max(small * 12, small + 400));
  }, 60_000);

  it('is idempotent on its own output', () => {
    const text = `AWS_SECRET_ACCESS_KEY=${AWS_SECRET}\n${GITHUB_TOKEN}\nhttps://u:p4ss@h.example`;
    const once = maskHighConfidenceSecrets(text);
    expect(maskHighConfidenceSecrets(once)).toBe(once);
  });
});

describe('maskHighConfidenceSecrets: ordinary text stays byte for byte', () => {
  it.each([
    ['a const with a token name', 'const maxTokens = 4096'],
    ['a lower case token field', 'max_tokens: 4096'],
    ['a call result assigned to a token', 'const token = getToken()'],
    ['a JSON count', '"passed": 12'],
    ['a TypeScript field', 'interface Options {\n  token: string;\n  secretary: number;\n}'],
    ['a git commit hash', '0123456789abcdef0123456789abcdef01234567'],
    ['a UUID', '123e4567-e89b-12d3-a456-426614174000'],
  ])('%s', (_label, text) => {
    expect(maskHighConfidenceSecrets(text)).toBe(text);
  });
});

describe('URL password in the high-confidence profile: an empty user', () => {
  it('masks the password of a URL with an empty user', () => {
    expect(maskHighConfidenceSecrets('redis://:swordfish9@127.0.0.1:6379/0')).toBe('redis://:***@127.0.0.1:6379/0');
  });
});

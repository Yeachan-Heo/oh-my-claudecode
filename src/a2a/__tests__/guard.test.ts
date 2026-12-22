import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkMessage, scanSecrets } from '../guard.js';

function emptyDir(): string {
  return mkdtempSync(join(tmpdir(), 'a2a-nobin-'));
}

/**
 * A fake `claude` on PATH. It prints the file `reply.json` next to it and exits with `exitCode`, and it
 * leaves a marker file when it runs, so a test can tell whether the guard model was called at all.
 */
function fakeClaude(reply: string, exitCode = 0): { bin: string; marker: string } {
  const bin = mkdtempSync(join(tmpdir(), 'a2a-claude-'));
  writeFileSync(join(bin, 'reply.json'), reply);
  const marker = join(bin, 'ran');
  writeFileSync(
    join(bin, 'claude'),
    `#!/bin/sh\ncat > "${bin}/stdin.txt"\nprintf '%s\\n' "$@" > "${bin}/argv.txt"\nenv > "${bin}/env.txt"\ntouch "${marker}"\ncat "${bin}/reply.json"\nexit ${exitCode}\n`,
  );
  chmodSync(join(bin, 'claude'), 0o755);
  return { bin, marker };
}

function envWith(bin: string): NodeJS.ProcessEnv {
  return { OMC_A2A_GUARD: '1', PATH: `${bin}:${process.env.PATH ?? ''}` };
}

const verdict = (value: string): string => JSON.stringify({ result: JSON.stringify({ verdict: value }) });

describe('secret scan', () => {
  it('finds an AWS access key id', () => {
    expect(scanSecrets('key AKIAIOSFODNN7EXAMPLE in the text').length).toBeGreaterThan(0);
  });

  it('lets a 40-character commit id in a GitHub commit link through', () => {
    const link = 'see https://github.com/owner/repo/commit/0123456789abcdef0123456789abcdef01234567';
    expect(scanSecrets(link)).toEqual([]);
  });

  it('flags a high-entropy token', () => {
    expect(scanSecrets('token Zx9kQ2mP7vN4bR8tY1wL6sH3jF5gD0aC').length).toBeGreaterThan(0);
  });

  it('passes ordinary text, including the words bot and pass', () => {
    expect(scanSecrets('ile to 6*7?')).toEqual([]);
    expect(scanSecrets('restart the bot please')).toEqual([]);
    expect(scanSecrets('All tests pass: 42/42')).toEqual([]);
  });

  it('passes a bare PASS, PWD or key with a colon when the value is a count, a path or an identifier', () => {
    expect(scanSecrets('All tests pass: 1234/1234')).toEqual([]);
    expect(scanSecrets('PWD: /root/projekt')).toEqual([]);
    expect(scanSecrets('primary key: user_id_v2')).toEqual([]);
  });

  it('still flags a secret-named value with a colon, and a bare key with a random-looking value', () => {
    expect(scanSecrets('password: Xy9kLm2Qw8Zr')).toContain('assigned-secret');
    expect(scanSecrets('key: Xy9kLm2Qw8Zr')).toContain('assigned-secret');
  });

  it('passes a PR link, a branch name and file paths', () => {
    expect(scanSecrets('https://github.com/Yeachan-Heo/oh-my-claudecode/pull/6014')).toEqual([]);
    expect(scanSecrets('fix/issue-5842-windows-pidfile-cleanup')).toEqual([]);
    expect(scanSecrets('src/hooks/keyword-detector/v2/handlerFactory')).toEqual([]);
    expect(scanSecrets('packages/web-ui/src/components/Sidebar2/useKeyboardNav')).toEqual([]);
    expect(scanSecrets('docs/superpowers/plans/2026-12-22-a2a-guard-channel')).toEqual([]);
  });

  it('still flags a Bearer value in an Authorization header', () => {
    expect(scanSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwx12345')).not.toEqual([]);
  });

  it('flags a value assigned to a secret-named variable, in either form', () => {
    expect(scanSecrets('set DB_PASSWORD=hunter2hunter2 before the run')).toContain('assigned-secret');
    expect(scanSecrets('api_key: sk_live_4f9a2b7c')).toContain('assigned-secret');
  });

  it('passes a secret-named word and a link in prose written with a colon', () => {
    expect(scanSecrets('DB_PASSWORD: required')).toEqual([]);
    expect(scanSecrets('ACCESS_TOKEN: https://example.com/docs/tokens')).toEqual([]);
  });

  it('flags a value of letters only assigned with =, which the colon form takes as a word', () => {
    expect(scanSecrets('DB_PASSWORD=supersecret')).toContain('assigned-secret');
    expect(scanSecrets('ACCESS_TOKEN=https://example.com/docs/tokens')).toContain('assigned-secret');
  });

  it('flags an AWS secret key with a slash inside when a secret-named key holds it', () => {
    expect(
      scanSecrets('{"endpoint":"https://s3.amazonaws.com","secretAccessKey":"wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"}'),
    ).toContain('assigned-secret');
    expect(scanSecrets('aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).toContain('assigned-secret');
  });

  it('flags a base64 run with a slash whose path segment has lower case, upper case and a digit', () => {
    expect(scanSecrets('token aB3dEfGh5jKlMnOp/qRsTuVwXyZ0123456789/ab')).toContain('key-material');
  });
});

describe('secret scan: the examples of the review', () => {
  it.each([
    'DB_PASS=hunter2hunter2',
    'DB_PWD=Hunter2Hunter2',
    'PASSWORD=supersecret',
    'password=hunter2hunter2',
    'TOKEN=abc123def456ghi',
    'secret: s3cr3tV4lue99',
    '{"password": "hunter2hunter2"}',
    '{"client_secret":"Abc123def456Ghi789"}',
  ])('flags the assignment %s', (sample) => {
    expect(scanSecrets(sample)).toContain('assigned-secret');
  });

  it.each([
    'sk-proj-Ab1_cd2-Ef3gH4ij5',
    'sk_live_4f9a2b7c9d1e3f5a7b8c',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJldmFsdWU',
  ])('flags the key shape %s', (sample) => {
    expect(scanSecrets(`key ${sample}`)).toContain('secret-pattern');
  });

  it.each([
    'x-api-key: 9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c',
    'X-API-Key: 7d3a9c1e5b2f4a8d',
    'api key: k3j9x2m8q4w7e1r5',
    'db-pass: hunter2024!',
    'PASS: s3cr3t-passw0rd',
    'pwd: P@SSW0RD1234',
    '{"key": "9f8e7d6c5b4a3f2e"}',
  ])('flags the compound or bare name with a value that is not a count, path or identifier: %s', (sample) => {
    expect(scanSecrets(sample)).toContain('assigned-secret');
  });

  it.each([
    'src/components/UserAccountSettingsPanel/index',
    'packages/web/src/hooks/useKeyboardNavigationHandler',
    'packages/web-ui/src/components/Sidebar2/useKeyboardNav',
    'see src/components/Dashboard2/widgets/UserList',
    'All tests pass: 42/42',
    'pass: required',
  ])('lets the path or the prose %s through', (sample) => {
    expect(scanSecrets(sample)).toEqual([]);
  });

  it('ends a URL at a quote, so a key run after it is still scanned', () => {
    expect(
      scanSecrets('{"endpoint":"https://example.com/x","blob":"aB3dEfGh5jKlMnOp/qRsTuVwXyZ0123456789/ab"}'),
    ).toContain('key-material');
  });
});

describe('secret scan: a bare PASS, PWD or key with a colon', () => {
  it.each([
    'All tests pass: 1234/1234.',
    'All tests pass: 1234/1234)',
    '**All tests pass: 1234/1234**',
    'primary key: user_id_v2.',
    '(primary key: user_id_v2)',
  ])('lets the count or the identifier through once its trailing punctuation is cut: %s', (sample) => {
    expect(scanSecrets(sample)).toEqual([]);
  });

  it.each([
    'PASS: s3cr3t-passw0rd.',
    'pass: abcd-efgh-ijkl-mnop',
    'key: abcd-efgh-ijkl-mnop',
    'key: 4929123456781234',
    'pass: 12345678901',
  ])('still flags %s', (sample) => {
    expect(scanSecrets(sample)).toContain('assigned-secret');
  });

  it('lets an identifier of up to three segments after key through, joined by _ or -', () => {
    expect(scanSecrets('key: feature-flag-v2')).toEqual([]);
    expect(scanSecrets('key: user_id_v2')).toEqual([]);
  });

  it('lets an underscored identifier through with no limit on its segments, when each letter segment is lower case', () => {
    expect(scanSecrets('foreign key: order_line_item_id')).toEqual([]);
    expect(scanSecrets('primary key: tenant_id_user_id')).toEqual([]);
  });

  it('lets an underscored identifier through when at most one segment holds a digit, and flags one with a digit in every segment', () => {
    expect(scanSecrets('key: user_id_v2')).toEqual([]);
    expect(scanSecrets('key: a1_b2_c3_d4_e5_f6_g7_h8')).toContain('assigned-secret');
    expect(scanSecrets('key: TENANT_ID')).toContain('assigned-secret');
  });

  it('still flags an underscored identifier with an upper or mixed case letter segment, and a dashed one of four segments', () => {
    expect(scanSecrets('key: Abcd_Efgh')).toContain('assigned-secret');
    expect(scanSecrets('key: abcd-efgh-ijkl-mnop')).toContain('assigned-secret');
  });

  it('lets a count of up to 10 digits through for PASS, and a count with a slash of any length', () => {
    expect(scanSecrets('pass: 1234567890')).toEqual([]);
    expect(scanSecrets('All tests pass: 1234567890123/1234')).toEqual([]);
  });
});

describe('secret scan: long values', () => {
  it('flags a 1 MiB run of trailing punctuation after a secret-named value within the time limit', () => {
    const started = Date.now();
    expect(scanSecrets(`key: ${'!'.repeat(1_000_000)}x`)).toContain('assigned-secret');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('passes 1 MiB of bare PASS names with counts within the time limit', () => {
    const started = Date.now();
    expect(scanSecrets('PASS: 1234/1234 '.repeat(65_000))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('model guard', () => {
  it('lets a message through when the guard model says allow', async () => {
    const { bin } = fakeClaude(verdict('allow'));
    expect(await checkMessage('ile to 6*7?', envWith(bin))).toEqual({ ok: true });
  });

  it('blocks a message when the guard model says block', async () => {
    const { bin } = fakeClaude(verdict('block'));
    const result = await checkMessage('ile to 6*7?', envWith(bin));
    expect(result.ok).toBe(false);
  });

  it('fails closed when the guard exits with an error', async () => {
    const { bin } = fakeClaude(verdict('allow'), 1);
    expect((await checkMessage('ile to 6*7?', envWith(bin))).ok).toBe(false);
  });

  it('fails closed when the answer is not a verdict', async () => {
    const { bin } = fakeClaude('{"result":"maybe"}');
    expect((await checkMessage('ile to 6*7?', envWith(bin))).ok).toBe(false);
  });

  it('fails closed when there is no claude to run', async () => {
    expect((await checkMessage('ile to 6*7?', { OMC_A2A_GUARD: '1', PATH: emptyDir() })).ok).toBe(false);
  });

  it('runs the guard with the message on stdin, the isolation flags, and no provider key', async () => {
    const { bin } = fakeClaude(verdict('allow'));
    await checkMessage('ile to 6*7?', { ...envWith(bin), ANTHROPIC_API_KEY: 'sk-test-value' });
    expect(readFileSync(join(bin, 'stdin.txt'), 'utf8')).toContain('Message:\nile to 6*7?');
    const argv = readFileSync(join(bin, 'argv.txt'), 'utf8').split('\n');
    expect(argv).toEqual(
      expect.arrayContaining(['--no-session-persistence', '--setting-sources', '--disable-slash-commands', '--strict-mcp-config']),
    );
    expect(argv).not.toContain('ile to 6*7?');
    const env = readFileSync(join(bin, 'env.txt'), 'utf8');
    expect(env).toContain('DISABLE_OMC=1');
    expect(env).not.toContain('ANTHROPIC_API_KEY');
  });

  it('blocks a secret before the guard model is asked', async () => {
    const { bin, marker } = fakeClaude(verdict('allow'));
    const result = await checkMessage('key AKIAIOSFODNN7EXAMPLE', envWith(bin));
    expect(result.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

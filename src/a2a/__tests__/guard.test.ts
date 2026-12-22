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

  it('flags a base64 key with a slash inside, which the entropy rule splits apart', () => {
    expect(scanSecrets('secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).toContain('key-material');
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

import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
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
    `#!/bin/sh\ncat > /dev/null\ntouch "${marker}"\ncat "$(dirname "$0")/reply.json"\nexit ${exitCode}\n`,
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

  it('passes ordinary text', () => {
    expect(scanSecrets('ile to 6*7?')).toEqual([]);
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

  it('blocks a secret before the guard model is asked', async () => {
    const { bin, marker } = fakeClaude(verdict('allow'));
    const result = await checkMessage('key AKIAIOSFODNN7EXAMPLE', envWith(bin));
    expect(result.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

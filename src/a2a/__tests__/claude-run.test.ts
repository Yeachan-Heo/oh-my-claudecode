import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runClaude } from '../claude-run.js';

/** A PATH whose first directory holds a fake `claude` that runs `body`. */
function pathWithFakeClaude(body: string): string {
  const bin = mkdtempSync(join(tmpdir(), 'a2a-run-'));
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  return `${bin}:${process.env.PATH ?? ''}`;
}

describe('runClaude', () => {
  it('resolves with the exit code when claude exits before it reads its stdin', async () => {
    const result = await runClaude({
      args: [],
      env: { PATH: pathWithFakeClaude('exit 0') },
      input: 'x'.repeat(1 << 20),
      timeoutMs: 10_000,
    });
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('keeps the login token of claude and removes the API key', async () => {
    const result = await runClaude({
      args: [],
      env: {
        PATH: pathWithFakeClaude('printf "%s|%s" "$CLAUDE_CODE_OAUTH_TOKEN" "$ANTHROPIC_API_KEY"'),
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-test-value',
        ANTHROPIC_API_KEY: 'sk-test-value',
      },
      input: '',
      timeoutMs: 10_000,
    });
    expect(result.stdout).toBe('oauth-test-value|');
  });

  it('kills claude and rejects once the time limit passes', async () => {
    const started = Date.now();
    await expect(
      runClaude({ args: [], env: { PATH: pathWithFakeClaude('exec sleep 600') }, input: '', timeoutMs: 200 }),
    ).rejects.toThrow('the claude run timed out');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('rejects when there is no claude to start', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'a2a-empty-'));
    await expect(runClaude({ args: [], env: { PATH: empty }, input: '', timeoutMs: 10_000 })).rejects.toThrow(/ENOENT/);
  });
});

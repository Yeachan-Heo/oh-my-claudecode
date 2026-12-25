import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildAdapterEnv, loginReport, providerCredentialEnv } from '../credentials.js';

const entries = [
  { name: 'OPENAI_API_KEY', kind: 'env', value: 'sk-openai-test', allowedHosts: [] },
  { name: 'ANTHROPIC_API_KEY', kind: 'env', value: 'sk-anthropic-test', allowedHosts: [] },
  { name: 'GEMINI_API_KEY', kind: 'protected', value: 'g-protected-test', allowedHosts: ['generativelanguage.googleapis.com'] },
];

describe('provider credentials in the adapter environment', () => {
  it('takes the variable of the provider from the store and no other provider variable', () => {
    expect(providerCredentialEnv('codex', entries)).toEqual({ OPENAI_API_KEY: 'sk-openai-test' });
  });

  it('never passes a protected secret as a plain variable', () => {
    expect(providerCredentialEnv('gemini', entries)).toEqual({});
  });

  it('gives the adapter process only its own provider key', () => {
    const env = buildAdapterEnv({ alias: 'codex', envAllow: [], env: { PATH: process.env.PATH ?? '' }, entries });
    const printed = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
      env,
      encoding: 'utf8',
    });
    const seen = JSON.parse(printed.stdout) as Record<string, string | undefined>;
    expect(seen.OPENAI_API_KEY).toBe('sk-openai-test');
    expect(seen.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('reports a login file in the test home and says that the login takes precedence over the key', () => {
    const home = mkdtempSync(join(tmpdir(), 'acp-home-'));
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'auth.json'), '{}');
    const lines = loginReport({ alias: 'codex', home });
    expect(lines.join('\n')).toContain('login-detected');
    expect(lines.join('\n')).toMatch(/login takes precedence over the key/);
  });

  it('reports nothing when no login file exists', () => {
    const home = mkdtempSync(join(tmpdir(), 'acp-home-empty-'));
    expect(loginReport({ alias: 'codex', home })).toEqual([]);
  });
});

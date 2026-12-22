import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { readKeychainCredentials } from '../../../hud/usage-api.js';
import { runAcpAgentCommand } from '../command.js';
import { acpAgentChecks } from '../status.js';

vi.mock('../../../hud/usage-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hud/usage-api.js')>()),
  readKeychainCredentials: vi.fn(),
}));

let configDir: string;
let log: MockInstance<typeof console.log>;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'omc-acp-check-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
  vi.mocked(readKeychainCredentials).mockReturnValue({ status: 'not_found' } as never);
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  log.mockRestore();
  process.exitCode = undefined;
});

function loginCheck(checks: Array<{ name: string; ok: boolean }>): boolean | undefined {
  return checks.find((check) => check.name === 'login')?.ok;
}

describe('acp --check (login)', () => {
  it('reports the SDK and claude checks in order, then the login', async () => {
    const checks = await acpAgentChecks({});
    expect(checks.map((check) => check.name)).toEqual(['sdk', 'claude', 'login']);
  });

  it('counts an API key in the given environment as a login', async () => {
    expect(loginCheck(await acpAgentChecks({ ANTHROPIC_API_KEY: 'sk-test' }))).toBe(true);
  });

  it.each([
    ['a Claude Code OAuth token', { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-test' }],
    ['an Anthropic auth token', { ANTHROPIC_AUTH_TOKEN: 'auth-test' }],
    ['Bedrock', { CLAUDE_CODE_USE_BEDROCK: '1' }],
    ['Vertex', { CLAUDE_CODE_USE_VERTEX: '1' }],
    ['Bedrock with the value true', { CLAUDE_CODE_USE_BEDROCK: 'true' }],
    ['Vertex with the value true', { CLAUDE_CODE_USE_VERTEX: 'true' }],
  ])('counts %s in the given environment as a login', async (_source, env) => {
    expect(loginCheck(await acpAgentChecks(env))).toBe(true);
  });

  it('counts the Claude Code credentials file as a login', async () => {
    writeFileSync(join(configDir, '.credentials.json'), '{}');
    expect(loginCheck(await acpAgentChecks({}))).toBe(true);
  });

  it('counts a macOS Keychain login as a login', async () => {
    vi.mocked(readKeychainCredentials).mockReturnValue({ status: 'found' } as never);
    expect(loginCheck(await acpAgentChecks({}))).toBe(true);
  });

  it('fails the login check with no key, no credentials file and no Keychain login', async () => {
    expect(loginCheck(await acpAgentChecks({ ANTHROPIC_API_KEY: '' }))).toBe(false);
  });

  it('--check --json prints the checks and exits with 1 when the login is missing', async () => {
    await runAcpAgentCommand({ check: true, json: true }, { env: {} });
    const printed = JSON.parse(String(log.mock.calls[0][0])) as Array<{ name: string; ok: boolean }>;
    expect(printed.map((check) => check.name)).toEqual(['sdk', 'claude', 'login']);
    expect(loginCheck(printed)).toBe(false);
    expect(process.exitCode).toBe(1);
  });
});

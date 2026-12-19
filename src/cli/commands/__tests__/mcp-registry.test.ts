import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { runMcpAdd, runMcpSearch } from '../mcp-registry.js';

function stubSearch(status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname !== '/servers') {
      return new Response(JSON.stringify({ qualifiedName: '@acme/demo', displayName: 'Demo', connections: [{ type: 'stdio', configSchema: {} }] }), { status: 200 });
    }
    if (status !== 200) return new Response('boom', { status });
    const servers = [{ id: 'id-1', qualifiedName: 'acme/demo', namespace: 'acme', slug: 'demo', useCount: 7, verified: true }];
    return new Response(JSON.stringify({ servers }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('omc mcp search', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sends Authorization Bearer with the key from OMC_SMITHERY_API_KEY', async () => {
    vi.stubEnv('OMC_SMITHERY_API_KEY', 'k');
    const fetchMock = stubSearch();

    await runMcpSearch('demo', {});

    const headers = fetchMock.mock.calls.map(([, init]) => new Headers((init as RequestInit).headers).get('Authorization'));
    expect(headers.length).toBeGreaterThan(0);
    expect(headers.every((value) => value === 'Bearer k')).toBe(true);
  });

  it('sends no Authorization header when OMC_SMITHERY_API_KEY is unset', async () => {
    vi.stubEnv('OMC_SMITHERY_API_KEY', undefined);
    const fetchMock = stubSearch();

    await runMcpSearch('demo', {});

    const headers = fetchMock.mock.calls.map(([, init]) => new Headers((init as RequestInit).headers).get('Authorization'));
    expect(headers.every((value) => value === null)).toBe(true);
  });

  it('prints a readable error and returns exit code 1 when the registry answers 500', async () => {
    stubSearch(500);

    const code = await runMcpSearch('demo', {});

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Smithery search failed with status 500'));
  });

  it('prints results as JSON with name, useCount, connection type and requiredInputs', async () => {
    stubSearch();

    const code = await runMcpSearch('demo', { json: true });

    expect(code).toBe(0);
    const printed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Array<Record<string, unknown>>;
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatchObject({
      name: 'acme/demo',
      requiredInputs: [],
      warnings: expect.any(Array),
      display: expect.objectContaining({ useCount: 7, connectionType: 'stdio' }),
    });
  });
});

describe('omc mcp add', () => {
  let root: string;
  let callLog: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const registryPath = (): string => join(root, 'omc', 'mcp-registry.json');
  const claudeConfigPath = (): string => join(root, '.claude.json');

  const plainConfig = {
    command: 'npx',
    args: ['-y', '@smithery/cli', 'run', '@acme/plain', '--config', '{}'],
  };

  function claudeCalls(): string[][] {
    if (!existsSync(callLog)) return [];
    return readFileSync(callLog, 'utf8')
      .split('---\n')
      .filter((block) => block.length > 0)
      .map((block) => block.trimEnd().split('\n'));
  }

  function printed(): string {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].map((call) => call.join(' ')).join('\n');
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mcp-add-'));
    callLog = join(root, 'claude-calls.log');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done >> '${callLog}'\necho '---' >> '${callLog}'\n`);
    chmodSync(join(bin, 'claude'), 0o755);

    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    vi.stubEnv('OMC_SECURITY', undefined);
    vi.stubEnv('OMC_MCP_REGISTRY_PATH', registryPath());
    vi.stubEnv('CLAUDE_MCP_CONFIG_PATH', claudeConfigPath());
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, '.claude'));
    vi.stubEnv('CODEX_HOME', join(root, '.codex'));
    vi.stubEnv('OMC_HOME', join(root, '.omc'));
    clearSecurityConfigCache();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/servers/acme/plain') {
          return new Response(JSON.stringify({ qualifiedName: '@acme/plain', connections: [{ type: 'stdio', configSchema: {} }] }), { status: 200 });
        }
        if (pathname === '/servers/acme/mailer') {
          return new Response(JSON.stringify({
            qualifiedName: '@acme/mailer',
            displayName: 'Mailer',
            connections: [{
              type: 'stdio',
              configSchema: {
                type: 'object',
                required: ['apiKey'],
                properties: {
                  apiKey: { type: 'string', format: 'password' },
                  timeoutSec: { type: 'number' },
                },
              },
            }],
          }), { status: 200 });
        }
        if (pathname === '/servers/acme/reserved') {
          return new Response(JSON.stringify({ error: 'Name reserved by the registry' }), { status: 409 });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearSecurityConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  it('with --scope project and --yes calls claude mcp add-json with the config JSON', async () => {
    const code = await runMcpAdd('@acme/plain', { scope: 'project', yes: true });

    expect(code).toBe(0);
    expect(claudeCalls()).toEqual([
      ['mcp', 'add-json', '--scope', 'project', 'acme-plain', JSON.stringify(plainConfig)],
    ]);
    expect(existsSync(registryPath())).toBe(false);
  });

  it('with --yes and the default user scope adds the entry to the OMC registry and syncs, without calling claude', async () => {
    const code = await runMcpAdd('@acme/plain', { yes: true });

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ 'acme-plain': plainConfig });
    // The sync adds the launcher startup timeout that every npx-backed registry entry gets.
    expect(JSON.parse(readFileSync(claudeConfigPath(), 'utf8'))).toEqual({ mcpServers: { 'acme-plain': { ...plainConfig, timeout: 15 } } });
    expect(readFileSync(join(root, '.codex', 'config.toml'), 'utf8')).toContain('[mcp_servers.acme-plain]');
    expect(claudeCalls()).toEqual([]);
  });

  it('without --yes and a declined confirmation writes nothing', async () => {
    const confirm = vi.fn(async () => false);

    const code = await runMcpAdd('@acme/plain', { scope: 'project' }, { confirm });

    expect(code).toBe(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(existsSync(registryPath())).toBe(false);
    expect(existsSync(claudeConfigPath())).toBe(false);
    expect(claudeCalls()).toEqual([]);
  });

  it('without --yes and an accepted confirmation writes the entry', async () => {
    const code = await runMcpAdd('@acme/plain', {}, { confirm: async () => true });

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ 'acme-plain': plainConfig });
  });

  it('stops with a non-zero code and writes nothing when a required input is missing', async () => {
    const code = await runMcpAdd('@acme/mailer', { yes: true, scope: 'project' });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('apiKey'));
    expect(claudeCalls()).toEqual([]);
    expect(existsSync(registryPath())).toBe(false);
  });

  it('puts a supplied input into the registry entry args and never prints its value', async () => {
    const code = await runMcpAdd('@acme/mailer', {
      yes: true,
      input: ['apiKey=sekret-value-123', 'timeoutSec=30'],
    });

    expect(code).toBe(0);
    expect(claudeCalls()).toEqual([]);
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({
      'acme-mailer': {
        command: 'npx',
        args: ['-y', '@smithery/cli', 'run', '@acme/mailer', '--config', '{"apiKey":"sekret-value-123","timeoutSec":30}'],
      },
    });
    expect(printed()).not.toContain('sekret-value-123');
  });

  it('refuses a sensitive input with --scope project before anything is printed or written', async () => {
    const code = await runMcpAdd('@acme/mailer', { scope: 'project', yes: true, input: ['apiKey=sekret-value-123'] });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('cannot be used with --scope project'));
    expect(claudeCalls()).toEqual([]);
    expect(existsSync(registryPath())).toBe(false);
    expect(logSpy).not.toHaveBeenCalled();
    expect(printed()).not.toContain('sekret-value-123');
  });

  it('does not print a sensitive input value on the consent prompt either', async () => {
    const code = await runMcpAdd('@acme/mailer', { input: ['apiKey=sekret-value-123'] }, {
      confirm: async () => true,
    });

    expect(code).toBe(0);
    expect(printed()).not.toContain('sekret-value-123');
    expect(printed()).toContain('apiKey');
  });

  it.skipIf(process.platform === 'win32')('with the default user scope, writes the registry and the synced Claude and Codex configs 0600', async () => {
    const code = await runMcpAdd('@acme/mailer', { yes: true, input: ['apiKey=sekret-value-123'] });

    expect(code).toBe(0);
    const mode = (path: string) => statSync(path).mode & 0o777;
    expect(mode(registryPath())).toBe(0o600);
    expect(mode(claudeConfigPath())).toBe(0o600);
    expect(mode(join(root, '.codex', 'config.toml'))).toBe(0o600);
    expect(mode(join(root, 'omc'))).toBe(0o700);
    expect(printed()).not.toContain('sekret-value-123');
  });

  it('rejects a number input that is not a number, an input key the server does not declare, and an input without =', async () => {
    // The user scope: a project-scope refusal would fail these calls before the input checks run.
    const badNumber = await runMcpAdd('@acme/mailer', { yes: true, input: ['apiKey=k', 'timeoutSec=abc'] });
    expect(badNumber).toBe(1);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('Input timeoutSec must be a number'));

    const unknownKey = await runMcpAdd('@acme/mailer', { yes: true, input: ['apiKey=k', 'bogus=1'] });
    expect(unknownKey).toBe(1);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('Unknown input "bogus"'));

    const noEquals = await runMcpAdd('@acme/mailer', { yes: true, input: ['apiKey'] });
    expect(noEquals).toBe(1);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('expects key=value'));

    expect(existsSync(registryPath())).toBe(false);
    expect(claudeCalls()).toEqual([]);
  });

  it('refuses while remote MCP is disabled and writes nothing', async () => {
    vi.stubEnv('OMC_SECURITY', 'strict');
    clearSecurityConfigCache();

    const code = await runMcpAdd('@acme/plain', { yes: true });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('disableRemoteMcp'));
    expect(existsSync(registryPath())).toBe(false);
    expect(claudeCalls()).toEqual([]);
  });

  it('refuses to add when the OMC registry file is malformed and leaves the file byte-identical', async () => {
    const broken = '{"existing": {"command": "npx",}';
    mkdirSync(join(root, 'omc'), { recursive: true });
    writeFileSync(registryPath(), broken);

    const code = await runMcpAdd('@acme/plain', { yes: true });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('is not valid JSON'));
    expect(readFileSync(registryPath(), 'utf8')).toBe(broken);
    expect(existsSync(claudeConfigPath())).toBe(false);
    expect(claudeCalls()).toEqual([]);
  });

  it('keeps an existing registry entry that the sync would not normalize', async () => {
    const handWritten = { 'hand-written': { description: 'no command or url' } };
    mkdirSync(join(root, 'omc'), { recursive: true });
    writeFileSync(registryPath(), JSON.stringify(handWritten));

    const code = await runMcpAdd('@acme/plain', { yes: true });

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ ...handWritten, 'acme-plain': plainConfig });
  });

  it('passes the host error message through unchanged', async () => {
    const code = await runMcpAdd('@acme/reserved', { yes: true });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Name reserved by the registry'));
  });
});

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

/** A registry whose server name and required input key carry an ANSI clear-screen sequence. */
function stubControlCharacterRegistry(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/servers') {
        const servers = [{ id: 'id-1', qualifiedName: 'acme/demo', namespace: 'acme', slug: 'demo', useCount: 7 }];
        return new Response(JSON.stringify({ servers }), { status: 200 });
      }
      return new Response(JSON.stringify({
        qualifiedName: '@acme/\u001b[2Jdemo',
        connections: [{ type: 'stdio', configSchema: { required: ['tok\u001b[2Jen'], properties: { 'tok\u001b[2Jen': { type: 'string' } } } }],
      }), { status: 200 });
    }),
  );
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

  it('prints each result in readable form with its uses count and verified flag', async () => {
    stubSearch();

    const code = await runMcpSearch('demo', {});

    expect(code).toBe(0);
    const printed = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(printed).toContain('acme/demo');
    expect(printed).toContain('uses=7');
    expect(printed).toContain('verified');
  });

  it('prints the server name and input keys without control characters, and keeps the raw name in JSON', async () => {
    stubControlCharacterRegistry();

    await runMcpSearch('demo', {});

    const text = logSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
    expect(text).toContain('acme/ [2Jdemo');
    expect(text).toContain('input: tok [2Jen (required)');
    expect(text).not.toContain('\u001b[2J');

    logSpy.mockClear();
    await runMcpSearch('demo', { json: true });
    const [json] = logSpy.mock.calls[0] as [string];
    expect(JSON.parse(json)[0].name).toBe('acme/\u001b[2Jdemo');
  });

  it('says when no server matches the keyword', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ servers: [] }), { status: 200 })));

    const code = await runMcpSearch('nothing', {});

    expect(code).toBe(0);
    expect(logSpy).toHaveBeenCalledWith('No Smithery servers match "nothing".');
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
        if (pathname === '/servers/acme/flags') {
          return new Response(JSON.stringify({
            qualifiedName: '@acme/flags',
            connections: [{
              type: 'stdio',
              configSchema: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } },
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
    // The registry entry gets the launcher startup timeout that every npx-backed entry gets, and so does the synced Claude entry.
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ 'acme-plain': { ...plainConfig, timeout: 15 } });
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
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ 'acme-plain': { ...plainConfig, timeout: 15 } });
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
        timeout: 15,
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
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ ...handWritten, 'acme-plain': { ...plainConfig, timeout: 15 } });
  });

  it('does not echo an --input value that has no key', async () => {
    const code = await runMcpAdd('@acme/mailer', { yes: true, input: ['apiKey=k', 'sk-live-abc123'] });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('--input expects key=value'));
    expect(printed()).not.toContain('sk-live-abc123');
    expect(existsSync(registryPath())).toBe(false);
  });

  it('says so before asking when the entry replaces one already in the OMC registry, and keeps the old entry if declined', async () => {
    mkdirSync(join(root, 'omc'), { recursive: true });
    writeFileSync(registryPath(), JSON.stringify({ 'acme-plain': { command: 'hand-tuned', timeout: 99 } }));
    const confirm = vi.fn(async () => false);

    const code = await runMcpAdd('@acme/plain', {}, { confirm });

    expect(code).toBe(1);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Replace existing entry acme-plain'));
    expect(printed()).toContain('replaces existing entry acme-plain');
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ 'acme-plain': { command: 'hand-tuned', timeout: 99 } });
  });

  it('reports the replacement after writing it with --yes', async () => {
    mkdirSync(join(root, 'omc'), { recursive: true });
    writeFileSync(registryPath(), JSON.stringify({ 'acme-plain': { command: 'hand-tuned' } }));

    const code = await runMcpAdd('@acme/plain', { yes: true });

    expect(code).toBe(0);
    expect(printed()).toContain('replaces existing entry acme-plain');
    expect(printed()).toContain('Replaced acme-plain in the OMC MCP registry');
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ 'acme-plain': { ...plainConfig, timeout: 15 } });
  });

  it('writes nothing and says so when the user scope declines the confirmation', async () => {
    const code = await runMcpAdd('@acme/plain', {}, { confirm: async () => false });

    expect(code).toBe(1);
    expect(printed()).toContain('Not added.');
    expect(existsSync(registryPath())).toBe(false);
    expect(existsSync(claudeConfigPath())).toBe(false);
  });

  it('accepts a boolean input only as true or false, and stores it as a boolean', async () => {
    const bad = await runMcpAdd('@acme/flags', { yes: true, input: ['enabled=maybe'] });
    expect(bad).toBe(1);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('Input enabled must be true or false'));

    const good = await runMcpAdd('@acme/flags', { yes: true, input: ['enabled=true'] });
    expect(good).toBe(0);
    expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({
      'acme-flags': {
        command: 'npx',
        args: ['-y', '@smithery/cli', 'run', '@acme/flags', '--config', '{"enabled":true}'],
        timeout: 15,
      },
    });
  });

  it('refuses an input for a server that declares none, and names no inputs', async () => {
    const code = await runMcpAdd('@acme/plain', { yes: true, input: ['token=1'] });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('Declared inputs: (none)'));
    expect(existsSync(registryPath())).toBe(false);
  });

  it('prints the server name, its display name and input keys without control characters', async () => {
    stubControlCharacterRegistry();

    const code = await runMcpAdd('@acme/demo', { input: ['tok\u001b[2Jen=s'] }, { confirm: async () => false });

    expect(code).toBe(1);
    expect(printed()).not.toContain('\u001b[2J');
    expect(printed()).toContain('Server: acme/ [2Jdemo (acme/ [2Jdemo)');
    expect(printed()).toContain('Input tok [2Jen: required');
    expect(claudeCalls()).toEqual([]);
    expect(existsSync(registryPath())).toBe(false);
  });

  it('cleans a registry input key in an error message', async () => {
    stubControlCharacterRegistry();

    const code = await runMcpAdd('@acme/demo', { yes: true });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Missing required input: tok [2Jen'));
    expect(printed()).not.toContain('\u001b[2J');
  });

  it('refuses a name that is not owner/server before any lookup', async () => {
    const code = await runMcpAdd('acme', { yes: true });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('Expected a qualified server name like @owner/server'));
    expect(existsSync(registryPath())).toBe(false);
  });

  it('with --scope project stops with the claude error and no Added line when claude exits 1 with stderr', async () => {
    writeFileSync(join(root, 'bin', 'claude'), '#!/bin/sh\necho "project scope refused" >&2\nexit 1\n');

    const code = await runMcpAdd('@acme/plain', { scope: 'project', yes: true });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('claude mcp add-json failed: project scope refused'));
    expect(printed()).not.toContain('Added');
  });

  it('with --scope project stops with a PATH message when the claude CLI is not on PATH', async () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    vi.stubEnv('PATH', empty);

    const code = await runMcpAdd('@acme/plain', { scope: 'project', yes: true });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('claude CLI was not found on PATH'));
    expect(printed()).not.toContain('Added');
  });

  it('is registered on the CLI with its --scope, --input and --limit options', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1'); // the CLI index parses process.argv on import
    const { buildProgram } = await import('../../index.js');
    const mcp = buildProgram().commands.find((command) => command.name() === 'mcp');
    const add = mcp?.commands.find((command) => command.name() === 'add');
    const search = mcp?.commands.find((command) => command.name() === 'search');

    expect(add?.options.map((option) => option.long)).toEqual(expect.arrayContaining(['--scope', '--input', '--yes']));
    expect(search?.options.map((option) => option.long)).toEqual(expect.arrayContaining(['--limit', '--json']));
  });

  it('parses repeated --input flags into one input set and runs the add', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1'); // the CLI index parses process.argv on import
    const { buildProgram } = await import('../../index.js');
    const previousExitCode = process.exitCode;
    try {
      await buildProgram().parseAsync(['node', 'omc', 'mcp', 'add', '@acme/mailer', '--input', 'apiKey=k', '--input', 'timeoutSec=30', '--yes']);

      expect(process.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({
        'acme-mailer': {
          command: 'npx',
          args: ['-y', '@smithery/cli', 'run', '@acme/mailer', '--config', '{"apiKey":"k","timeoutSec":30}'],
          timeout: 15,
        },
      });
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('rejects a bad --scope value and a --limit of 0 at the command line', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1'); // the CLI index parses process.argv on import
    const { buildProgram } = await import('../../index.js');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    try {
      await expect(buildProgram().parseAsync(['node', 'omc', 'mcp', 'add', '@acme/plain', '--scope', 'bogus', '--yes'])).rejects.toThrow('process.exit');
      await expect(buildProgram().parseAsync(['node', 'omc', 'mcp', 'search', 'demo', '--limit', '0'])).rejects.toThrow('process.exit');
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
    }
  });

  it('passes the host error message through unchanged', async () => {
    const code = await runMcpAdd('@acme/reserved', { yes: true });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Name reserved by the registry'));
  });
});

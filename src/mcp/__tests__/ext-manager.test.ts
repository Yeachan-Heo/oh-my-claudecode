import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { closeAllExtServers, configureExtManager } from '../ext-manager.js';
import { buildAllTools, buildListToolsResponse, type ToolDef } from '../tool-registry.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'echo-mcp-server.mjs');
const EXT_ENV = { OMC_EXT_MANAGER: '1' };

function toolNamed(name: string, env: Record<string, string> = EXT_ENV): ToolDef {
  const found = buildAllTools(env).find((tool) => tool.name === name);
  if (!found) throw new Error(`tool ${name} is not registered`);
  return found;
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (!processAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe('extension manager', () => {
  let root: string;
  let pidFile: string;
  let onChange: Mock<() => void>;
  let originalRegistryPath: string | undefined;

  function writeRegistry(entries: Record<string, unknown>): void {
    writeFileSync(join(root, 'mcp-registry.json'), JSON.stringify(entries));
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-ext-manager-'));
    pidFile = join(root, 'echo.pid');
    const registryPath = join(root, 'mcp-registry.json');
    writeFileSync(registryPath, JSON.stringify({
      echo: { command: process.execPath, args: [FIXTURE, pidFile], dormant: true },
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    originalRegistryPath = process.env.OMC_MCP_REGISTRY_PATH;
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;
    onChange = vi.fn<() => void>();
    configureExtManager({ onChange, log: () => undefined });
  });

  afterEach(async () => {
    if (buildAllTools(EXT_ENV).some((tool) => tool.name === 'ext__echo__say')) {
      await toolNamed('ext_disable').handler({ name: 'echo' });
    }
    if (originalRegistryPath === undefined) delete process.env.OMC_MCP_REGISTRY_PATH;
    else process.env.OMC_MCP_REGISTRY_PATH = originalRegistryPath;
    rmSync(root, { recursive: true, force: true });
  });

  it('registers the ext tools only when OMC_EXT_MANAGER=1', () => {
    const names = (env: Record<string, string>) => buildAllTools(env).map((tool) => tool.name);
    expect(names({})).not.toContain('ext_search');
    expect(names(EXT_ENV)).toEqual(expect.arrayContaining(['ext_search', 'ext_enable', 'ext_disable']));
  });

  it('ext_search finds the dormant echo server by name, once', async () => {
    const result = await toolNamed('ext_search').handler({ query: 'echo' });
    expect(result.isError).toBeFalsy();
    const lines = textOf(result).split('\n').filter((line) => line.startsWith('- '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('echo');
  });

  it('ext_search does not list servers that are already in the host config', async () => {
    const result = await toolNamed('ext_search').handler({ query: 'gitnexus' });
    expect(textOf(result)).not.toContain('- gitnexus');
  });

  it('ext_search shows the arguments with their secrets hidden, and does not match a hidden value', async () => {
    writeRegistry({
      pg: {
        command: 'npx',
        args: ['-y', 'server-postgres', 'postgresql://admin:HASLO@db/prod', '--password', 'PASSVAL'],
        dormant: true,
      },
    });
    const shown = textOf(await toolNamed('ext_search').handler({ query: 'pg' }));
    expect(shown).toContain('postgresql://db/...');
    expect(shown).not.toContain('HASLO');
    expect(shown).not.toContain('PASSVAL');
    const probe = textOf(await toolNamed('ext_search').handler({ query: 'HASLO' }));
    expect(probe).toContain('No dormant servers match');
  });

  it('ext_enable adds the server tool to the list and tells the host once', async () => {
    const result = await toolNamed('ext_enable').handler({ name: 'echo' });
    expect(result.isError).toBeFalsy();
    expect(onChange).toHaveBeenCalledTimes(1);

    const listed = buildListToolsResponse('', buildAllTools(EXT_ENV)).tools.find((tool) => tool.name === 'ext__echo__say');
    expect(listed?.inputSchema.properties).toEqual({ text: { type: 'string' } });
  });

  it('a call through the enabled tool returns the echoed text inside the untrusted frame', async () => {
    await toolNamed('ext_enable').handler({ name: 'echo' });
    const result = await toolNamed('ext__echo__say').handler({ text: 'hi' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('hi');
  });

  it('caps a proxied result at 64 KB, frame included', async () => {
    await toolNamed('ext_enable').handler({ name: 'echo' });
    const result = await toolNamed('ext__echo__say').handler({ text: 'x'.repeat(100_000) });
    expect(Buffer.byteLength(textOf(result), 'utf8')).toBeLessThanOrEqual(64 * 1024);
  });

  it('refuses a second ext_enable that comes while the first is still starting, and starts one server', async () => {
    const results = await Promise.all([
      toolNamed('ext_enable').handler({ name: 'echo' }),
      toolNamed('ext_enable').handler({ name: 'echo' }),
    ]);
    expect(results.filter((result) => result.isError === true)).toHaveLength(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('refuses to enable a dormant server whose command does not start, and tells the host nothing', async () => {
    writeFileSync(join(root, 'mcp-registry.json'), JSON.stringify({ ghost: { command: join(root, 'no-such-server'), dormant: true } }));
    const result = await toolNamed('ext_enable').handler({ name: 'ghost' });
    expect(result.isError).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('closeAllExtServers ends an enabled server without telling the host', async () => {
    await toolNamed('ext_enable').handler({ name: 'echo' });
    const pid = Number(readFileSync(pidFile, 'utf8'));
    onChange.mockClear();
    await closeAllExtServers();
    expect(await waitForExit(pid)).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    expect(buildAllTools(EXT_ENV).some((tool) => tool.name === 'ext__echo__say')).toBe(false);
  });

  it('ext_disable removes the tools, tells the host, and ends the server process', async () => {
    await toolNamed('ext_enable').handler({ name: 'echo' });
    const pid = Number(readFileSync(pidFile, 'utf-8'));
    expect(existsSync(pidFile)).toBe(true);

    const result = await toolNamed('ext_disable').handler({ name: 'echo' });
    expect(result.isError).toBeFalsy();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(buildAllTools(EXT_ENV).map((tool) => tool.name)).not.toContain('ext__echo__say');
    expect(await waitForExit(pid)).toBe(true);
  });

  it('refuses to enable a server that is not dormant in the registry, or that is missing', async () => {
    expect((await toolNamed('ext_enable').handler({ name: 'gitnexus' })).isError).toBe(true);
    expect((await toolNamed('ext_enable').handler({ name: 'nope' })).isError).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('refuses a second enable of the same server', async () => {
    await toolNamed('ext_enable').handler({ name: 'echo' });
    const again = await toolNamed('ext_enable').handler({ name: 'echo' });
    expect(again.isError).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('refuses to disable a server that is not enabled', async () => {
    expect((await toolNamed('ext_disable').handler({ name: 'echo' })).isError).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });
});

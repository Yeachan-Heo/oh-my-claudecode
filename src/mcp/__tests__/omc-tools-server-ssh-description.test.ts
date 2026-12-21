/**
 * The in-process server resolves a tool's description on every ListTools request, so the ssh_exec host list follows
 * the registry while a session is active instead of staying at the list from startup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

describe('omcToolsServer ssh_exec description', () => {
  let root: string;
  let savedCwd: string;
  let savedOmcHome: string | undefined;
  let savedEnableTools: string | undefined;
  let savedDisableTools: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-ssh-inprocess-'));
    savedCwd = process.cwd();
    savedOmcHome = process.env.OMC_HOME;
    savedEnableTools = process.env.OMC_ENABLE_TOOLS;
    savedDisableTools = process.env.OMC_DISABLE_TOOLS;
    process.chdir(root);
    process.env.OMC_HOME = join(root, 'home');
    process.env.OMC_ENABLE_TOOLS = 'ssh';
    delete process.env.OMC_DISABLE_TOOLS;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
  });

  afterEach(() => {
    process.chdir(savedCwd);
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
    if (savedEnableTools === undefined) delete process.env.OMC_ENABLE_TOOLS;
    else process.env.OMC_ENABLE_TOOLS = savedEnableTools;
    if (savedDisableTools === undefined) delete process.env.OMC_DISABLE_TOOLS;
    else process.env.OMC_DISABLE_TOOLS = savedDisableTools;
    vi.restoreAllMocks();
    vi.resetModules();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns the current host list on each ListTools request', async () => {
    const { omcToolsServer } = await import('../omc-tools-server.js');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([omcToolsServer.instance.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const before = (await client.listTools()).tools.find((tool) => tool.name === 'ssh_exec');
      expect(before?.description).toContain('No hosts are registered');

      mkdirSync(process.env.OMC_HOME as string, { recursive: true });
      writeFileSync(
        join(process.env.OMC_HOME as string, 'ssh-hosts.json'),
        JSON.stringify([{ name: 'added', host: 'added.example.com' }]),
      );

      const after = (await client.listTools()).tools.find((tool) => tool.name === 'ssh_exec');
      expect(after?.description).toContain('- added (added.example.com) | unknown');
    } finally {
      await client.close();
      await omcToolsServer.instance.close();
    }
  });
});

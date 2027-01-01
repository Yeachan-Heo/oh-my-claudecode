/**
 * The in-process server resolves a tool's description on every ListTools request, so the ssh_exec host list follows
 * the registry while a session is active instead of staying at the list from startup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-ssh-inprocess-')));
    // A git repository before any state exists, so the project registry is root/.omc and not a file that other tests share.
    execFileSync('git', ['init', '-q'], { cwd: root });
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

  it('binds ssh_exec to the working directory given to createOmcSession', async () => {
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    for (const repo of [repoA, repoB]) {
      mkdirSync(join(repo, '.omc'), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repo });
    }
    writeFileSync(
      join(repoA, '.omc', 'ssh-hosts.json'),
      JSON.stringify([{ name: 'prod', host: 'a.example.com' }]),
    );
    writeFileSync(
      join(repoB, '.omc', 'ssh-hosts.json'),
      JSON.stringify([{ name: 'prod', host: 'b.example.com' }]),
    );
    process.chdir(repoA);

    const { createOmcSession } = await import('../../index.js');
    const session = createOmcSession({ workingDirectory: repoB, skipConfigLoad: true, skipContextInjection: true });
    const server = (session.queryOptions.options.mcpServers as unknown as Record<
      string,
      { instance: typeof import('../../mcp/omc-tools-server.js').omcToolsServer.instance }
    >).t;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.instance.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const description = (await client.listTools()).tools.find((tool) => tool.name === 'ssh_exec')?.description ?? '';
      expect(description).toContain('- prod (b.example.com) | unknown');
      expect(description).not.toContain('a.example.com');
    } finally {
      await client.close();
      await server.instance.close();
    }
  }, 30_000);

  it('keeps a same-directory session bound to its creation directory after process.chdir', async () => {
    const repoA = join(root, 'same-a');
    const repoB = join(root, 'same-b');
    for (const repo of [repoA, repoB]) {
      mkdirSync(join(repo, '.omc'), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repo });
    }
    writeFileSync(
      join(repoA, '.omc', 'ssh-hosts.json'),
      JSON.stringify([{ name: 'prod', host: 'a.example.com' }]),
    );
    writeFileSync(
      join(repoB, '.omc', 'ssh-hosts.json'),
      JSON.stringify([{ name: 'prod', host: 'b.example.com' }]),
    );
    process.chdir(repoA);

    const { createOmcSession } = await import('../../index.js');
    const session = createOmcSession({ skipConfigLoad: true, skipContextInjection: true });
    process.chdir(repoB);
    const server = (session.queryOptions.options.mcpServers as unknown as Record<
      string,
      { instance: typeof import('../../mcp/omc-tools-server.js').omcToolsServer.instance }
    >).t;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.instance.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const description = (await client.listTools()).tools.find((tool) => tool.name === 'ssh_exec')?.description ?? '';
      expect(description).toContain('- prod (a.example.com) | unknown');
      expect(description).not.toContain('b.example.com');
    } finally {
      await client.close();
      await server.instance.close();
    }
  }, 30_000);

  it('binds the ssh file tools to the working directory given to createOmcSession', async () => {
    process.env.OMC_ENABLE_TOOLS = 'ssh-files';
    const repoA = join(root, 'files-a');
    const repoB = join(root, 'files-b');
    for (const [repo, name] of [[repoA, 'only-a'], [repoB, 'only-b']]) {
      mkdirSync(join(repo, '.omc'), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repo });
      writeFileSync(join(repo, '.omc', 'ssh-hosts.json'), JSON.stringify([{ name, host: `${name}.example.com` }]));
    }
    process.chdir(repoA);

    const { createOmcSession } = await import('../../index.js');
    const session = createOmcSession({ workingDirectory: repoB, skipConfigLoad: true, skipContextInjection: true });
    const server = (session.queryOptions.options.mcpServers as unknown as Record<
      string,
      { instance: typeof import('../../mcp/omc-tools-server.js').omcToolsServer.instance }
    >).t;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.instance.connect(serverTransport), client.connect(clientTransport)]);
    try {
      // A host without a root is refused before ssh starts, so the refusal shows which registry was read.
      const result = await client.callTool({ name: 'ssh_read', arguments: { host: 'only-b', path: 'x' } });
      expect(JSON.stringify(result.content)).toContain('has no root');
    } finally {
      await client.close();
      await server.instance.close();
    }
  }, 30_000);
});

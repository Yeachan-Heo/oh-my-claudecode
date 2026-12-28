import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { createServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { closeAllSkillMcp, connectWithLimit, skillMcpTools } from '../skill-mcp.js';
import { FileOAuthProvider, LocalError, oauthSessionFor } from '../skill-mcp-oauth.js';
import { buildAllTools, buildListToolsResponse, type ToolDef } from '../tool-registry.js';
import { frameUntrusted } from '../../tools/tool-output.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tests', 'fixtures', 'skill-mcp', 'echo-server.mjs');

function toolNamed(name: string): ToolDef {
  const tool = skillMcpTools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool ${name} is not defined`);
  return tool;
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

function writeSkill(dir: string, name: string, servers: Record<string, unknown>): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(
    join(dir, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Test skill ${name}.\nmcp-servers: '${JSON.stringify(servers)}'\n---\n\nBody of ${name}.\n`,
  );
}

describe('skill MCP servers', () => {
  let root: string;
  let startsFile: string;
  let originalConfigDir: string | undefined;
  let originalTrust: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-mcp-'));
    startsFile = join(root, 'starts.log');
    mkdirSync(join(root, 'project'), { recursive: true });
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    originalTrust = process.env.OMC_TRUST_PROJECT_TOOLS;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    delete process.env.OMC_TRUST_PROJECT_TOOLS;
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
  });

  afterEach(async () => {
    await closeAllSkillMcp();
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    if (originalTrust === undefined) delete process.env.OMC_TRUST_PROJECT_TOOLS;
    else process.env.OMC_TRUST_PROJECT_TOOLS = originalTrust;
    rmSync(root, { recursive: true, force: true });
  });

  const userSkills = () => join(root, 'claude', 'skills');
  const projectSkills = () => join(root, 'project', '.omc', 'skills');
  const echoServer = (extraArgs: string[] = []) => ({
    type: 'stdio',
    command: process.execPath,
    args: [FIXTURE, '--starts', startsFile, ...extraArgs],
  });
  const startCount = () => (existsSync(startsFile) ? readFileSync(startsFile, 'utf-8').trim().split('\n').length : 0);

  it('calls a tool of a skill server and returns its text inside the untrusted frame', async () => {
    writeSkill(userSkills(), 'fx', { echo: echoServer() });
    const result = await toolNamed('skill_mcp_call').handler({
      skill: 'fx',
      server: 'echo',
      tool: 'echo',
      arguments: { text: 'hi' },
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(frameUntrusted('hi', { tool: 'echo', source: 'skill-mcp' }));
  });

  it('caps a result of a skill server at 20 KB, frame included', async () => {
    writeSkill(userSkills(), 'fx', { echo: echoServer() });
    const result = await toolNamed('skill_mcp_call').handler({
      skill: 'fx',
      server: 'echo',
      tool: 'echo',
      arguments: { text: 'x'.repeat(30 * 1024) },
    });
    expect(result.isError).toBeFalsy();
    expect(Buffer.byteLength(textOf(result))).toBeLessThanOrEqual(20 * 1024);
  });

  it('starts the server once when two first calls arrive together', async () => {
    writeSkill(userSkills(), 'fx', { echo: echoServer() });
    const call = toolNamed('skill_mcp_call');
    const [first, second] = await Promise.all([
      call.handler({ skill: 'fx', server: 'echo', tool: 'pid', arguments: {} }),
      call.handler({ skill: 'fx', server: 'echo', tool: 'pid', arguments: {} }),
    ]);
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(startCount()).toBe(1);
  });

  it('does not use a project skill without OMC_TRUST_PROJECT_TOOLS=1', async () => {
    writeSkill(projectSkills(), 'fx', { echo: echoServer() });
    const result = await toolNamed('skill_mcp_call').handler({
      skill: 'fx',
      server: 'echo',
      tool: 'echo',
      arguments: { text: 'hi' },
    });
    expect(result.isError).toBe(true);
    // A setup error is shown as it is, without the untrusted frame.
    expect(textOf(result)).toBe(
      'project skill not trusted: fx (set OMC_TRUST_PROJECT_TOOLS=1 to use the MCP servers of project skills)',
    );
    expect(startCount()).toBe(0);
  });

  it('uses a project skill when OMC_TRUST_PROJECT_TOOLS=1', async () => {
    process.env.OMC_TRUST_PROJECT_TOOLS = '1';
    writeSkill(projectSkills(), 'fx', { echo: echoServer() });
    const result = await toolNamed('skill_mcp_call').handler({
      skill: 'fx',
      server: 'echo',
      tool: 'echo',
      arguments: { text: 'hi' },
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('hi');
  });

  it('reports an unknown skill, an unknown server, and a name that is not a plain name', async () => {
    writeSkill(userSkills(), 'fx', { echo: echoServer() });
    const call = toolNamed('skill_mcp_call');
    const unknownSkill = await call.handler({ skill: 'nope', server: 'echo', tool: 'echo', arguments: { text: 'x' } });
    expect(unknownSkill.isError).toBe(true);
    const unknownServer = await call.handler({ skill: 'fx', server: 'other', tool: 'echo', arguments: { text: 'x' } });
    expect(unknownServer.isError).toBe(true);
    expect(textOf(unknownServer)).toContain('other');
    const badName = await call.handler({ skill: '../fx', server: 'echo', tool: 'echo', arguments: { text: 'x' } });
    expect(badName.isError).toBe(true);
    expect(startCount()).toBe(0);
  });

  it('reports a server name that only names a property of Object as an unknown server', async () => {
    writeSkill(userSkills(), 'fx', { echo: echoServer() });
    const result = await toolNamed('skill_mcp_call').handler({
      skill: 'fx',
      server: 'constructor',
      tool: 'echo',
      arguments: { text: 'x' },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('has no MCP server constructor');
    expect(startCount()).toBe(0);
  });
});

describe('skill MCP tools in the registry', () => {
  let root: string;
  let originalConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-mcp-tools-'));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
  });

  afterEach(async () => {
    await closeAllSkillMcp();
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    rmSync(root, { recursive: true, force: true });
  });

  const names = (env: Record<string, string>) => buildAllTools(env).map((tool) => tool.name);

  it('registers skill_mcp_list and skill_mcp_call only with OMC_SKILL_MCP=1', () => {
    expect(names({})).not.toContain('skill_mcp_list');
    expect(names({})).not.toContain('skill_mcp_call');
    expect(names({ OMC_SKILL_MCP: '1' })).toEqual(expect.arrayContaining(['skill_mcp_list', 'skill_mcp_call']));
  });

  it('sends the two tools in ListTools only with the switch, and OMC_DISABLE_TOOLS=skill-mcp removes them', () => {
    const listed = (envValue: string | undefined, env: Record<string, string>) =>
      buildListToolsResponse(envValue, buildAllTools(env)).tools.map((tool) => tool.name);
    expect(listed(undefined, {})).not.toContain('skill_mcp_call');
    expect(listed(undefined, { OMC_SKILL_MCP: '1' })).toEqual(expect.arrayContaining(['skill_mcp_list', 'skill_mcp_call']));
    expect(listed('skill-mcp', { OMC_SKILL_MCP: '1' })).not.toContain('skill_mcp_call');
  });

  it('skill_mcp_list returns the names, descriptions and input schemas of the server tools', async () => {
    mkdirSync(join(root, 'claude', 'skills', 'fx'), { recursive: true });
    writeFileSync(
      join(root, 'claude', 'skills', 'fx', 'SKILL.md'),
      `---\nname: fx\ndescription: Test skill.\nmcp-servers: '${JSON.stringify({ echo: { command: process.execPath, args: [FIXTURE] } })}'\n---\n`,
    );
    const result = await toolNamed('skill_mcp_list').handler({ skill: 'fx', server: 'echo' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('Returns the text it is given.');
    expect(textOf(result)).toContain('"text"');
  });

  it('skill_mcp_list follows nextCursor to the end of the tool list', async () => {
    mkdirSync(join(root, 'claude', 'skills', 'fx'), { recursive: true });
    writeFileSync(
      join(root, 'claude', 'skills', 'fx', 'SKILL.md'),
      `---\nname: fx\ndescription: Test skill.\nmcp-servers: '${JSON.stringify({ echo: { command: process.execPath, args: [FIXTURE, '--paged'] } })}'\n---\n`,
    );
    const result = await toolNamed('skill_mcp_list').handler({ skill: 'fx', server: 'echo' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('"name": "echo"');
    expect(textOf(result)).toContain('"name": "pid"');
  });

  it('skill_mcp_list fails when the server repeats a cursor', async () => {
    mkdirSync(join(root, 'claude', 'skills', 'fx'), { recursive: true });
    writeFileSync(
      join(root, 'claude', 'skills', 'fx', 'SKILL.md'),
      `---\nname: fx\ndescription: Test skill.\nmcp-servers: '${JSON.stringify({ echo: { command: process.execPath, args: [FIXTURE, '--repeat-cursor'] } })}'\n---\n`,
    );
    const result = await toolNamed('skill_mcp_list').handler({ skill: 'fx', server: 'echo' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/repeated cursor/i);
  });
});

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

describe('skill MCP server lifecycle', () => {
  let root: string;
  let startsFile: string;
  let originalConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-mcp-life-'));
    startsFile = join(root, 'starts.log');
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
    writeSkill(join(root, 'claude', 'skills'), 'fx', {
      echo: { type: 'stdio', command: process.execPath, args: [FIXTURE, '--starts', startsFile] },
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await closeAllSkillMcp();
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    rmSync(root, { recursive: true, force: true });
  });

  const startedPids = () =>
    existsSync(startsFile) ? readFileSync(startsFile, 'utf-8').trim().split('\n').map(Number) : [];
  const pidCall = { skill: 'fx', server: 'echo', tool: 'pid', arguments: {} };

  it('keeps one server while it is called, and closes it after five idle minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const call = toolNamed('skill_mcp_call');
    expect((await call.handler(pidCall)).isError).toBeFalsy();
    expect((await call.handler(pidCall)).isError).toBeFalsy();
    expect(startedPids()).toHaveLength(1);
    const firstPid = startedPids()[0];

    vi.advanceTimersByTime(4 * 60_000);
    expect((await call.handler(pidCall)).isError).toBeFalsy();
    vi.advanceTimersByTime(5 * 60_000 + 1000);
    vi.useRealTimers();
    expect(await waitForExit(firstPid)).toBe(true);

    expect((await call.handler(pidCall)).isError).toBeFalsy();
    expect(startedPids()).toHaveLength(2);
    expect(startedPids()[1]).not.toBe(firstPid);
  });

  it('ends a server that is still starting at shutdown, and does not keep it registered', async () => {
    const hang = join(root, 'hang.mjs');
    writeFileSync(
      hang,
      [
        "import { appendFileSync } from 'node:fs';",
        'appendFileSync(process.argv[2], `${process.pid}\\n`);',
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
    );
    writeSkill(join(root, 'claude', 'skills'), 'fx', {
      hang: { type: 'stdio', command: process.execPath, args: [hang, startsFile] },
    });
    const pending = toolNamed('skill_mcp_call').handler({ skill: 'fx', server: 'hang', tool: 'pid', arguments: {} });
    for (let attempt = 0; attempt < 100 && startedPids().length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const pid = startedPids()[0];
    expect(pid).toBeDefined();
    await closeAllSkillMcp();
    expect(await waitForExit(pid)).toBe(true);
    expect((await pending).isError).toBeTruthy();
  });

  it('ends the server process when the server is closed on shutdown', async () => {
    expect((await toolNamed('skill_mcp_call').handler(pidCall)).isError).toBeFalsy();
    const pid = startedPids()[0];
    await closeAllSkillMcp();
    expect(await waitForExit(pid)).toBe(true);
  });
});

describe('skill MCP server start, environment and errors', () => {
  let root: string;
  let startsFile: string;
  let originalConfigDir: string | undefined;
  let originalKey: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-mcp-errors-'));
    startsFile = join(root, 'starts.log');
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    originalKey = process.env.ANTHROPIC_API_KEY;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
  });

  afterEach(async () => {
    await closeAllSkillMcp();
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
    rmSync(root, { recursive: true, force: true });
  });

  const startedCount = () =>
    existsSync(startsFile) ? readFileSync(startsFile, 'utf-8').trim().split('\n').length : 0;
  const call = (tool: string, args: Record<string, unknown>) =>
    toolNamed('skill_mcp_call').handler({ skill: 'fx', server: 'echo', tool, arguments: args });

  it('gives the server only the PATH and HOME of this process and the variables the skill lists', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    writeSkill(join(root, 'claude', 'skills'), 'fx', {
      echo: { command: process.execPath, args: [FIXTURE], env: { FX_VALUE: 'listed' } },
    });
    const secret = await call('env', { name: 'ANTHROPIC_API_KEY' });
    expect(textOf(secret)).toContain('absent');
    expect(textOf(secret)).not.toContain('sk-test');
    const listed = await call('env', { name: 'FX_VALUE' });
    expect(textOf(listed)).toContain('listed');
  });

  it('masks a key in an error of the server with [REDACTED]', async () => {
    writeSkill(join(root, 'claude', 'skills'), 'fx', { echo: { command: process.execPath, args: [FIXTURE] } });
    const result = await call('fail', { message: 'failed with sk-ant-abc123' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('[REDACTED]');
    expect(textOf(result)).not.toContain('abc123');
  });

  it('masks a key in an error result of the server with [REDACTED]', async () => {
    writeSkill(join(root, 'claude', 'skills'), 'fx', { echo: { command: process.execPath, args: [FIXTURE] } });
    const result = await call('fail-result', { message: 'failed with sk-ant-abc123' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('[REDACTED]');
    expect(textOf(result)).not.toContain('abc123');
  });

  it('starts the server again after two failed starts, and reports an error after three', async () => {
    writeSkill(join(root, 'claude', 'skills'), 'fx', {
      echo: {
        command: process.execPath,
        args: [FIXTURE, '--starts', startsFile, '--fail-first', '2', '--counter', join(root, 'failed-two')],
      },
    });
    const ok = await call('echo', { text: 'hi' });
    expect(ok.isError).toBeFalsy();
    expect(textOf(ok)).toContain('hi');
    expect(startedCount()).toBe(3);
    await closeAllSkillMcp();

    writeSkill(join(root, 'claude', 'skills'), 'fx', {
      echo: {
        command: process.execPath,
        args: [FIXTURE, '--starts', startsFile, '--fail-first', '3', '--counter', join(root, 'failed-three')],
      },
    });
    const failed = await call('echo', { text: 'hi' });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain('after 3 attempts');
  }, 30_000);

  it('gives skill_mcp_list its full budget after a startup retry', async () => {
    writeSkill(join(root, 'claude', 'skills'), 'fx', {
      echo: {
        command: process.execPath,
        args: [FIXTURE, '--starts', startsFile, '--fail-first', '1', '--counter', join(root, 'failed-listing')],
      },
    });
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      // The retry pause crosses the 15 s listing limit; the listing itself must still get its full budget.
      if (delay === 500) now += 20_000;
      return realSetTimeout(callback, delay, ...args);
    }) as typeof setTimeout);
    const result = await toolNamed('skill_mcp_list').handler({ skill: 'fx', server: 'echo' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('Returns the text it is given.');
    expect(startedCount()).toBe(2);
  }, 15_000);
});

function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      data += chunk;
    });
    request.on('end', () => resolve(data ? JSON.parse(data) : undefined));
    request.on('error', reject);
  });
}

/** A streamable HTTP MCP server on 127.0.0.1 with one tool, `echo`, that answers `web:<text>`. */
async function startWebServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const http: HttpServer = createServer(async (request, response) => {
    const body = await readJsonBody(request);
    const mcp = new McpServer({ name: 'web', version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'echo', description: 'Echoes over HTTP.', inputSchema: { type: 'object', properties: {} } }],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: 'text', text: `web:${String(req.params.arguments?.text ?? '')}` }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(request, response, body);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

/** An HTTP+SSE MCP server on 127.0.0.1 with one tool, `echo`, that answers `sse:<text>`. */
async function startSseWebServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const transports = new Map<string, SSEServerTransport>();
  const http: HttpServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', response);
      transports.set(transport.sessionId, transport);
      response.on('close', () => transports.delete(transport.sessionId));
      const mcp = new McpServer({ name: 'sse', version: '1.0.0' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: 'echo', description: 'Echoes over SSE.', inputSchema: { type: 'object', properties: {} } }],
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async (req) => ({
        content: [{ type: 'text', text: `sse:${String(req.params.arguments?.text ?? '')}` }],
      }));
      await mcp.connect(transport);
      return;
    }
    const transport =
      request.method === 'POST' && url.pathname === '/messages'
        ? transports.get(url.searchParams.get('sessionId') ?? '')
        : undefined;
    if (!transport) {
      response.writeHead(404).end();
      return;
    }
    await transport.handlePostMessage(request, response);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/sse`,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

describe('skill MCP servers over HTTP', () => {
  let root: string;
  let originalConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-mcp-http-'));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
  });

  afterEach(async () => {
    await closeAllSkillMcp();
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['sse', 'http'])('calls a server declared with type %s', async (type) => {
    const web = type === 'sse' ? await startSseWebServer() : await startWebServer();
    try {
      writeSkill(join(root, 'claude', 'skills'), 'fx', { web: { type, url: web.url } });
      const result = await toolNamed('skill_mcp_call').handler({
        skill: 'fx',
        server: 'web',
        tool: 'echo',
        arguments: { text: 'hi' },
      });
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain(type === 'sse' ? 'sse:hi' : 'web:hi');
    } finally {
      await web.close();
    }
  });

  it('stops a server that never sends the endpoint event within the start limit, and closes its stream', async () => {
    let markClosed = (): void => undefined;
    const streamClosed = new Promise<void>((resolve) => {
      markClosed = () => resolve();
    });
    const http: HttpServer = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(': waiting for the endpoint\n\n');
      response.on('close', () => markClosed());
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
    const { port } = http.address() as AddressInfo;
    try {
      const client = new Client({ name: 'omc-skill-mcp-test', version: '1.0.0' });
      const transport = new SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse`));
      await expect(connectWithLimit(client, transport, 300)).rejects.toThrow('did not answer within 300 ms');
      await streamClosed;
    } finally {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  }, 10_000);
});

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

function readText(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      data += chunk;
    });
    request.on('end', () => resolve(data));
    request.on('error', reject);
  });
}

/**
 * A streamable HTTP MCP server that needs OAuth: without the current access token it answers 401 with a resource metadata
 * link. It also serves the discovery, registration and token endpoints of its own authorization server.
 */
interface OAuthWebServer {
  url: string;
  close: () => Promise<void>;
  expireAccessToken: () => void;
  refuseRefresh: () => void;
  refreshes: () => number;
}

/** How long a rotating server takes to answer a refresh, so that two refreshes can be in flight at once. */
const REFRESH_PAUSE_MS = 500;

/**
 * The refresh token is bound to the registration that exchanged the code, as a real server binds it. A rotating server gives a
 * new refresh token with each refresh and refuses the one it has rotated away from.
 */
async function startOAuthWebServer(options: { rotating?: boolean } = {}): Promise<OAuthWebServer> {
  let accessToken = 'tok-1';
  let refreshClient: string | undefined;
  let refreshToken = 'refresh-1';
  let refreshes = 0;
  const http: HttpServer = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const base = `http://${request.headers.host}`;
    const body = await readText(request);
    if (path === '/.well-known/oauth-protected-resource') {
      return sendJson(response, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return sendJson(response, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (path === '/register') {
      return sendJson(response, 201, { ...(JSON.parse(body) as object), client_id: randomUUID() });
    }
    if (path === '/token') {
      const form = new URLSearchParams(body);
      if (form.get('grant_type') === 'refresh_token') {
        if (refreshClient === undefined || form.get('client_id') !== refreshClient) {
          return sendJson(response, 400, { error: 'invalid_grant' });
        }
        if (!options.rotating) {
          accessToken = 'tok-2';
          return sendJson(response, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1' });
        }
        if (form.get('refresh_token') !== refreshToken) return sendJson(response, 400, { error: 'invalid_grant' });
        refreshes += 1;
        refreshToken = `refresh-${refreshes + 1}`;
        accessToken = `tok-${refreshes + 1}`;
        await new Promise((resolve) => setTimeout(resolve, REFRESH_PAUSE_MS));
        return sendJson(response, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, refresh_token: refreshToken });
      }
      refreshClient = form.get('client_id') ?? undefined;
      accessToken = 'tok-1';
      refreshToken = 'refresh-1';
      refreshes = 0;
      return sendJson(response, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1' });
    }
    if (path !== '/mcp') {
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${accessToken}`) {
      response.writeHead(401, {
        'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
      });
      response.end();
      return;
    }
    const mcp = new McpServer({ name: 'secure', version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'echo', description: 'Echoes over OAuth.', inputSchema: { type: 'object', properties: {} } }],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: 'text', text: `secure:${String(req.params.arguments?.text ?? '')}` }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(request, response, body ? JSON.parse(body) : undefined);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
    expireAccessToken: () => {
      accessToken = 'expired';
    },
    refuseRefresh: () => {
      refreshClient = undefined;
    },
    refreshes: () => refreshes,
  };
}

describe('skill MCP server with OAuth', () => {
  let root: string;
  let originalConfigDir: string | undefined;
  let originalOmcHome: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-mcp-oauth-'));
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    originalOmcHome = process.env.OMC_HOME;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    process.env.OMC_HOME = join(root, 'omc');
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
  });

  afterEach(async () => {
    await closeAllSkillMcp();
    vi.restoreAllMocks();
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    if (originalOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = originalOmcHome;
    rmSync(root, { recursive: true, force: true });
  });

  it('gives the authorization address on the first call, and works after the browser returns the code', async () => {
    const web = await startOAuthWebServer();
    try {
      writeSkill(join(root, 'claude', 'skills'), 'fx', { secure: { type: 'http', url: web.url } });
      const call = toolNamed('skill_mcp_call');
      const args = { skill: 'fx', server: 'secure', tool: 'echo', arguments: { text: 'hi' } };

      const first = await call.handler(args);
      expect(first.isError).toBe(true);
      const authorize = new URL(textOf(first).match(/https?:\/\/\S+\/authorize\S*/)?.[0] ?? '');
      const redirect = new URL(authorize.searchParams.get('redirect_uri') ?? '');
      expect(redirect.hostname).toBe('127.0.0.1');

      const back = await fetch(`${redirect.href}?code=test-code&state=${authorize.searchParams.get('state') ?? ''}`);
      expect(back.status).toBe(200);

      const second = await call.handler(args);
      expect(second.isError).toBeFalsy();
      expect(textOf(second)).toContain('secure:hi');

      const tokenDir = join(root, 'omc', 'mcp-oauth');
      const files = readdirSync(tokenDir);
      expect(files).toHaveLength(1);
      expect(statSync(join(tokenDir, files[0])).mode & 0o777).toBe(0o600);
    } finally {
      await web.close();
    }
  }, 30_000);

  it('refuses a redirect with a wrong or a missing state, and the next call still asks for authorization', async () => {
    const web = await startOAuthWebServer();
    try {
      writeSkill(join(root, 'claude', 'skills'), 'fx', { secure: { type: 'http', url: web.url } });
      const call = toolNamed('skill_mcp_call');
      const args = { skill: 'fx', server: 'secure', tool: 'echo', arguments: { text: 'hi' } };

      const first = await call.handler(args);
      const authorize = new URL(textOf(first).match(/https?:\/\/\S+\/authorize\S*/)?.[0] ?? '');
      const redirect = new URL(authorize.searchParams.get('redirect_uri') ?? '');

      const wrong = await fetch(`${redirect.href}?code=attacker-code&state=not-the-state`);
      expect(wrong.status).not.toBe(200);
      const missing = await fetch(`${redirect.href}?code=attacker-code`);
      expect(missing.status).not.toBe(200);

      const again = await call.handler(args);
      expect(again.isError).toBe(true);
      expect(textOf(again)).toMatch(/https?:\/\/\S+\/authorize\S*/);
    } finally {
      await web.close();
    }
  }, 30_000);

  it('keeps the redirect port across a restart, so the refresh token still matches its registration', async () => {
    const web = await startOAuthWebServer();
    try {
      writeSkill(join(root, 'claude', 'skills'), 'fx', { secure: { type: 'http', url: web.url } });
      const call = toolNamed('skill_mcp_call');
      const args = { skill: 'fx', server: 'secure', tool: 'echo', arguments: { text: 'hi' } };

      const first = await call.handler(args);
      const authorize = new URL(textOf(first).match(/https?:\/\/\S+\/authorize\S*/)?.[0] ?? '');
      const redirect = new URL(authorize.searchParams.get('redirect_uri') ?? '');
      const back = await fetch(`${redirect.href}?code=test-code&state=${authorize.searchParams.get('state') ?? ''}`);
      expect(back.status).toBe(200);
      expect((await call.handler(args)).isError).toBeFalsy();

      // The next process opens its listener again, and the access token has expired by then.
      await closeAllSkillMcp();
      web.expireAccessToken();
      const restarted = await call.handler(args);
      expect(restarted.isError).toBeFalsy();
      expect(textOf(restarted)).toContain('secure:hi');
    } finally {
      await web.close();
    }
  }, 30_000);

  it('asks for authorization again when the access token has expired and the refresh token is refused', async () => {
    const web = await startOAuthWebServer();
    try {
      writeSkill(join(root, 'claude', 'skills'), 'fx', { secure: { type: 'http', url: web.url } });
      const call = toolNamed('skill_mcp_call');
      const args = { skill: 'fx', server: 'secure', tool: 'echo', arguments: { text: 'hi' } };

      const first = await call.handler(args);
      const authorize = new URL(textOf(first).match(/https?:\/\/\S+\/authorize\S*/)?.[0] ?? '');
      const redirect = new URL(authorize.searchParams.get('redirect_uri') ?? '');
      const back = await fetch(`${redirect.href}?code=test-code&state=${authorize.searchParams.get('state') ?? ''}`);
      expect(back.status).toBe(200);
      expect((await call.handler(args)).isError).toBeFalsy();

      // The running server gets a 401 that no token can answer: the call gives the authorization address.
      web.expireAccessToken();
      web.refuseRefresh();
      const expired = await call.handler(args);
      expect(expired.isError).toBe(true);
      expect(textOf(expired)).toMatch(/https?:\/\/\S+\/authorize\S*/);
    } finally {
      await web.close();
    }
  }, 30_000);

  it('shares one refresh when two calls meet an expired token and the server rotates the refresh token', async () => {
    const web = await startOAuthWebServer({ rotating: true });
    try {
      writeSkill(join(root, 'claude', 'skills'), 'fx', { secure: { type: 'http', url: web.url } });
      const call = toolNamed('skill_mcp_call');
      const args = { skill: 'fx', server: 'secure', tool: 'echo', arguments: { text: 'hi' } };

      const first = await call.handler(args);
      const authorize = new URL(textOf(first).match(/https?:\/\/\S+\/authorize\S*/)?.[0] ?? '');
      const redirect = new URL(authorize.searchParams.get('redirect_uri') ?? '');
      const back = await fetch(`${redirect.href}?code=test-code&state=${authorize.searchParams.get('state') ?? ''}`);
      expect(back.status).toBe(200);
      expect((await call.handler(args)).isError).toBeFalsy();

      // Both calls get 401 with the expired token and ask for a refresh with the same refresh token.
      web.expireAccessToken();
      const [one, two] = await Promise.all([call.handler(args), call.handler(args)]);
      expect(one.isError).toBeFalsy();
      expect(textOf(one)).toContain('secure:hi');
      expect(two.isError).toBeFalsy();
      expect(textOf(two)).toContain('secure:hi');

      expect(web.refreshes()).toBe(1);
      const tokenDir = join(root, 'omc', 'mcp-oauth');
      const [file] = readdirSync(tokenDir);
      expect(JSON.parse(readFileSync(join(tokenDir, file), 'utf-8')).tokens.refresh_token).toBe('refresh-2');
    } finally {
      await web.close();
    }
  }, 30_000);

  it('does not give the token of one skill server or URL to another', async () => {
    const serverUrl = 'https://good.example/mcp';
    const session = await oauthSessionFor('a_:b', serverUrl);
    session.provider.saveTokens({ access_token: 'tok-good', token_type: 'Bearer' });

    expect((await oauthSessionFor('a_:b', serverUrl)).provider.tokens()?.access_token).toBe('tok-good');
    expect((await oauthSessionFor('a:_b', serverUrl)).provider.tokens()).toBeUndefined();
    expect((await oauthSessionFor('a_:b', 'https://evil.example/mcp')).provider.tokens()).toBeUndefined();
  });

  it('does not reuse a client registration whose redirect is another listener port', () => {
    const file = join(root, 'registration.json');
    const registered = new FileOAuthProvider(file, 'http://127.0.0.1:41001/callback');
    registered.saveClientInformation({
      client_id: 'omc-test-client',
      redirect_uris: ['http://127.0.0.1:41001/callback'],
    });
    expect(registered.clientInformation()?.client_id).toBe('omc-test-client');
    registered.saveTokens({ access_token: 'tok-registered', token_type: 'Bearer' });

    const later = new FileOAuthProvider(file, 'http://127.0.0.1:41002/callback');
    expect(later.clientInformation()).toBeUndefined();
  });

  it('accepts a redirect only with the state of its own authorization request', () => {
    const provider = new FileOAuthProvider(join(root, 'state.json'), 'http://127.0.0.1:41001/callback');
    expect(provider.acceptsState(null)).toBe(false);

    const state = provider.state();
    provider.redirectToAuthorization(new URL(`https://auth.example/authorize?state=${state}`));
    expect(provider.acceptsState(state)).toBe(true);
    expect(provider.acceptsState('not-the-state')).toBe(false);
    expect(provider.acceptsState(null)).toBe(false);
  });

  it('lets a second session on another port use the stored tokens, and keeps them while it authorizes', () => {
    const file = join(root, 'two-ports.json');
    const first = new FileOAuthProvider(file, 'http://127.0.0.1:41001/callback');
    first.saveClientInformation({ client_id: 'client-a', redirect_uris: [first.redirectUrl] });
    first.saveTokens({ access_token: 'tok-a', refresh_token: 'refresh-a', token_type: 'Bearer' });

    const second = new FileOAuthProvider(file, 'http://127.0.0.1:41002/callback');
    expect(second.tokens()?.access_token).toBe('tok-a');
    expect(second.clientInformation()?.client_id).toBe('client-a');

    // A new authorization of the second session registers its own client. The stored tokens wait for that authorization.
    second.saveClientInformation({ client_id: 'client-b', redirect_uris: [second.redirectUrl] });
    expect(second.tokens()).toBeUndefined();
    expect(second.clientInformation()?.client_id).toBe('client-b');
    expect(first.tokens()?.access_token).toBe('tok-a');
    expect(first.clientInformation()?.client_id).toBe('client-a');

    second.saveTokens({ access_token: 'tok-b', refresh_token: 'refresh-b', token_type: 'Bearer' });
    expect(new FileOAuthProvider(file, first.redirectUrl).tokens()?.access_token).toBe('tok-b');
  });

  it('does not start an authorization with a registration that redirects to another port', () => {
    const file = join(root, 'guard.json');
    const registered = new FileOAuthProvider(file, 'http://127.0.0.1:41001/callback');
    registered.saveClientInformation({ client_id: 'client-g', redirect_uris: [registered.redirectUrl] });
    registered.saveTokens({ access_token: 'tok-g', refresh_token: 'refresh-g', token_type: 'Bearer' });

    const later = new FileOAuthProvider(file, 'http://127.0.0.1:41002/callback');
    expect(later.clientInformation()?.client_id).toBe('client-g');
    expect(() => later.redirectToAuthorization(new URL('https://auth.example/authorize?state=s'))).toThrow(LocalError);
    expect(() => later.redirectToAuthorization(new URL('https://auth.example/authorize?state=s'))).toThrow(
      'redirects to port 41001; free that port and restart the OMC MCP server to authorize',
    );
    expect(later.pendingUrl).toBeUndefined();
  });

  it('keeps newer tokens when a refused refresh token is no longer the stored one', () => {
    const file = join(root, 'rotation.json');
    const session = new FileOAuthProvider(file, 'http://127.0.0.1:41001/callback');
    session.saveClientInformation({ client_id: 'client-r', redirect_uris: [session.redirectUrl] });
    session.saveTokens({ access_token: 'tok-1', refresh_token: 'refresh-1', token_type: 'Bearer' });
    expect(session.tokens()?.refresh_token).toBe('refresh-1');

    // A parallel refresh with refresh-1 got its answer first and saved refresh-2; the server then refuses refresh-1.
    new FileOAuthProvider(file, session.redirectUrl).saveTokens({
      access_token: 'tok-2',
      refresh_token: 'refresh-2',
      token_type: 'Bearer',
    });
    session.invalidateCredentials('tokens');

    expect(new FileOAuthProvider(file, session.redirectUrl).tokens()?.refresh_token).toBe('refresh-2');
  });

  it('removes the tokens when the refused refresh token is still the stored one', () => {
    const file = join(root, 'refused.json');
    const session = new FileOAuthProvider(file, 'http://127.0.0.1:41001/callback');
    session.saveClientInformation({ client_id: 'client-r', redirect_uris: [session.redirectUrl] });
    session.saveTokens({ access_token: 'tok-1', refresh_token: 'refresh-1', token_type: 'Bearer' });
    expect(session.tokens()?.refresh_token).toBe('refresh-1');

    session.invalidateCredentials('tokens');
    expect(session.tokens()).toBeUndefined();
  });
});

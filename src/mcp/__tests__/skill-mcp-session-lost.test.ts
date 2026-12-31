import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { closeAllSkillMcp, skillMcpTools } from '../skill-mcp.js';
import type { ToolDef } from '../tool-registry.js';

interface JsonRpcRequest {
  id?: number;
  method?: string;
  params?: { protocolVersion?: string; arguments?: { text?: unknown } };
}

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

function reply(response: ServerResponse, id: number | undefined, result: unknown, session?: string): void {
  response.writeHead(200, {
    'content-type': 'application/json',
    ...(session ? { 'mcp-session-id': session } : {}),
  });
  response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

/**
 * A streamable HTTP MCP server on 127.0.0.1 with one tool, `echo`, that answers `web:<text>`. It knows only the sessions it
 * started: restart() forgets them, as a restarted server does, so a request that carries an old session id gets 404.
 */
async function startSessionServer(): Promise<{ url: string; restart: () => void; close: () => Promise<void> }> {
  const sessions = new Set<string>();
  const http: HttpServer = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    const message = JSON.parse(await readText(request)) as JsonRpcRequest;
    if (message.method === 'initialize') {
      const session = randomUUID();
      sessions.add(session);
      reply(
        response,
        message.id,
        {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'session', version: '1.0.0' },
        },
        session,
      );
      return;
    }
    const session = request.headers['mcp-session-id'];
    if (typeof session === 'string' && !sessions.has(session)) {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('Session not found');
      return;
    }
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    if (message.method === 'tools/list') {
      reply(response, message.id, { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }] });
      return;
    }
    if (message.method === 'tools/call') {
      const text = String(message.params?.arguments?.text ?? '');
      reply(response, message.id, { content: [{ type: 'text', text: `web:${text}` }] });
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } }));
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    restart: () => sessions.clear(),
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

describe('skill MCP streamable HTTP session lost', () => {
  let root: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-mcp-session-'));
    for (const key of ['HOME', 'CLAUDE_CONFIG_DIR']) saved[key] = process.env[key];
    process.env.HOME = root;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
  });

  afterEach(async () => {
    await closeAllSkillMcp();
    vi.restoreAllMocks();
    for (const key of ['HOME', 'CLAUDE_CONFIG_DIR']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('drops the connection after a 404 from the server, so the next call starts a new session', async () => {
    const web = await startSessionServer();
    try {
      writeSkill(join(root, 'claude', 'skills'), 'fx', { web: { type: 'http', url: web.url } });
      const call = (text: string) =>
        toolNamed('skill_mcp_call').handler({ skill: 'fx', server: 'web', tool: 'echo', arguments: { text } });

      expect(textOf(await call('one'))).toContain('web:one');

      web.restart();
      const lost = await call('two');
      expect(lost.isError).toBe(true);
      expect(textOf(lost)).toContain('404');

      const again = await call('three');
      expect(again.isError).toBeFalsy();
      expect(textOf(again)).toContain('web:three');
    } finally {
      await web.close();
    }
  }, 30_000);
});

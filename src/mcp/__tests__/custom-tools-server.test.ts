/**
 * Custom tools through the standalone server over stdio: a command file added after start is listed once
 * custom_tools_reload has loaded it. The in-process OMC tools server does not offer custom_tools_reload.
 */
import { spawn, type ChildProcess } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
// The server runs in a temporary directory, so the tsx loader is named by its absolute URL.
const TSX_LOADER = pathToFileURL(join(PROJECT_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;

interface Message {
  id?: number;
  method?: string;
  result?: { tools?: Array<{ name: string }>; isError?: boolean };
}

/** A standalone server started from the sources, with JSON-RPC over its stdio. */
class ServerClient {
  private readonly child: ChildProcess;
  private buffer = '';
  private readonly messages: Message[] = [];

  constructor(env: Record<string, string>, cwd: string) {
    this.child = spawn(process.execPath, ['--import', TSX_LOADER, join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')], {
      cwd,
      env: { ...process.env, OMC_DISABLE_TOOLS: '', OMC_TASK_LIST: '', OMC_ENABLE_TOOLS: '', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk.toString()));
  }

  private onData(text: string): void {
    this.buffer += text;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 0) this.messages.push(JSON.parse(line) as Message);
      newline = this.buffer.indexOf('\n');
    }
  }

  send(message: Record<string, unknown>): void {
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  async waitFor(predicate: (message: Message) => boolean, timeoutMs = 60_000): Promise<Message> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) throw new Error('timed out waiting for a message from the server');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async initialize(): Promise<void> {
    this.send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    await this.waitFor((message) => message.id === 1);
    this.send({ method: 'notifications/initialized' });
  }

  /** The names of the tools in one ListTools response. */
  async listToolNames(id: number): Promise<string[]> {
    this.send({ id, method: 'tools/list', params: {} });
    const response = await this.waitFor((message) => message.id === id);
    return (response.result?.tools ?? []).map((tool) => tool.name);
  }

  close(): void {
    this.child.kill();
  }
}

describe('standalone server with the custom group', () => {
  let root: string;
  let toolsDir: string;
  let client: ServerClient | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-custom-server-'));
    toolsDir = join(root, 'tools');
    mkdirSync(toolsDir);
    mkdirSync(join(root, 'omc-home'));
  });

  afterEach(() => {
    client?.close();
    client = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('lists a command tool added after start once custom_tools_reload has loaded it', async () => {
    client = new ServerClient(
      { OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: toolsDir, OMC_HOME: join(root, 'omc-home'), HOME: root },
      root,
    );
    await client.initialize();
    const before = await client.listToolNames(2);
    expect(before).toContain('custom_tools_reload');
    expect(before).not.toContain('count_chars');

    writeFileSync(
      join(toolsDir, 'count.json'),
      JSON.stringify({ name: 'count_chars', description: 'Counts.', command: 'printf ok', params: {} }),
    );
    client.send({ id: 3, method: 'tools/call', params: { name: 'custom_tools_reload', arguments: {} } });
    const reload = await client.waitFor((message) => message.id === 3);
    expect(reload.result?.isError).toBeFalsy();
    await client.waitFor((message) => message.method === 'notifications/tools/list_changed');
    expect(await client.listToolNames(4)).toContain('count_chars');
  });
});

describe('in-process OMC tools server', () => {
  it('does not offer custom_tools_reload, which only the standalone server can answer', async () => {
    vi.stubEnv('OMC_ENABLE_TOOLS', 'custom');
    vi.resetModules();
    try {
      const { allTools } = await import('../omc-tools-server.js');
      const names = allTools.map((tool) => tool.name);
      expect(names).toContain('lsp_hover');
      expect(names).not.toContain('custom_tools_reload');
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

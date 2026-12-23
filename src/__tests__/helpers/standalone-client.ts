/**
 * A standalone MCP server started from the sources, with JSON-RPC over its stdio. Used by the tests that check what the
 * server announces while it runs (tools/list_changed), so they exercise the same process a host talks to.
 */
import { spawn, type ChildProcess } from 'child_process';
import { join } from 'path';
import { pathToFileURL } from 'url';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
// The server runs in a temporary project directory, so the tsx loader is named by its absolute URL.
const TSX_LOADER = pathToFileURL(join(PROJECT_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;

export interface Message {
  id?: number;
  method?: string;
  result?: { capabilities?: { tools?: Record<string, unknown> }; tools?: Array<{ name: string; description: string }> };
}

export class ServerClient {
  private readonly child: ChildProcess;
  private buffer = '';
  private stderr = '';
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

  /** How many messages with this method the server has sent so far. */
  count(method: string): number {
    return this.messages.filter((message) => message.method === method).length;
  }

  async waitFor(predicate: (message: Message) => boolean, timeoutMs = 60_000): Promise<Message> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for a message from the server; server stderr: ${this.stderr.slice(-4000)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async initialize(): Promise<Message> {
    this.send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    const response = await this.waitFor((message) => message.id === 1);
    this.send({ method: 'notifications/initialized' });
    return response;
  }

  async listTools(id: number): Promise<Array<{ name: string; description: string }>> {
    this.send({ id, method: 'tools/list', params: {} });
    const response = await this.waitFor((message) => message.id === id);
    return response.result?.tools ?? [];
  }

  close(): void {
    this.child.kill();
  }
}

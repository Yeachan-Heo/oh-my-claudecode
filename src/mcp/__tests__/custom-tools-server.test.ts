/**
 * Custom tools through the standalone server over stdio: a command file added after start is listed once
 * custom_tools_reload has loaded it. The in-process OMC tools server does not offer custom_tools_reload.
 */
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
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
  result?: { tools?: Array<{ name: string }>; isError?: boolean; content?: Array<{ text?: string }> };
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

  /** True when a message that matches has already arrived. */
  received(predicate: (message: Message) => boolean): boolean {
    return this.messages.some(predicate);
  }

  /** The names of the tools in one ListTools response. */
  async listToolNames(id: number): Promise<string[]> {
    this.send({ id, method: 'tools/list', params: {} });
    const response = await this.waitFor((message) => message.id === id);
    return (response.result?.tools ?? []).map((tool) => tool.name);
  }

  /** Closes the server's stdin, as a client that goes away does. */
  endInput(): void {
    this.child.stdin?.end();
  }

  /** Resolves when the server process exits. Register it before the event that makes the server exit. */
  exited(): Promise<void> {
    return new Promise((resolve) => this.child.once('exit', () => resolve()));
  }

  close(): void {
    this.child.kill();
  }
}

/** True when the process no longer runs. A zombie, exited but not reaped yet, counts as stopped. */
function processStopped(pid: number): boolean {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return true; // ps exits 1 when no process has this PID
  }
}

/** Polls for up to two seconds until the process has stopped. */
async function stopsWithin(pid: number): Promise<boolean> {
  for (let waited = 0; waited < 2000; waited += 50) {
    if (processStopped(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return processStopped(pid);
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

  it('answers ListTools while a module factory never returns, and skips that module', async () => {
    writeFileSync(join(toolsDir, 'hang.mjs'), 'export default () => new Promise(() => {});\n');
    client = new ServerClient(
      { OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: toolsDir, OMC_HOME: join(root, 'omc-home'), HOME: root },
      root,
    );
    await client.initialize();
    expect(await client.listToolNames(2)).toContain('custom_tools_reload');
  }, 30_000);

  it('answers a built-in tool at once while a slow module loads, and answers the module tool once it has loaded', async () => {
    writeFileSync(
      join(toolsDir, 'slow.mjs'),
      [
        'export default async () => {',
        '  await new Promise((resolve) => setTimeout(resolve, 3000));',
        "  return { name: 'slow_tool', description: 'Answers after a delay.', schema: {}, handler: async () => 'slow ok' };",
        '};',
        '',
      ].join('\n'),
    );
    client = new ServerClient(
      { OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: toolsDir, OMC_HOME: join(root, 'omc-home'), HOME: root },
      root,
    );
    await client.initialize();
    // The ListTools answer comes after the server took the initialized notification, so the start-up load is running below.
    await client.listToolNames(2);
    client.send({ id: 3, method: 'tools/call', params: { name: 'notepad_stats', arguments: {} } });
    client.send({ id: 4, method: 'tools/call', params: { name: 'slow_tool', arguments: {} } });
    const builtin = await client.waitFor((message) => message.id === 3);
    // The load ends with a list change, which comes before any reply that waited for the load.
    expect(client.received((message) => message.method === 'notifications/tools/list_changed')).toBe(false);
    expect(builtin.result?.isError).toBeFalsy();

    const custom = await client.waitFor((message) => message.id === 4);
    expect(custom.result?.isError).toBeFalsy();
    expect(custom.result?.content?.[0]?.text).toContain('slow ok');
  }, 30_000);

  it('stops a running command when the client closes the server stdin', async () => {
    const pidFile = join(root, 'long.pid');
    writeFileSync(
      join(toolsDir, 'long.json'),
      JSON.stringify({ name: 'long_tool', description: 'Runs long.', command: `sleep 30 & echo $! > "${pidFile}"; wait`, params: {} }),
    );
    client = new ServerClient(
      { OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: toolsDir, OMC_HOME: join(root, 'omc-home'), HOME: root },
      root,
    );
    await client.initialize();
    client.send({ id: 2, method: 'tools/call', params: { name: 'long_tool', arguments: {} } });
    const deadline = Date.now() + 20_000;
    while (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8').endsWith('\n')) {
      if (Date.now() > deadline) throw new Error('the long command did not start');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    const exited = client.exited();
    client.endInput();
    await exited;
    expect(await stopsWithin(pid)).toBe(true);
  }, 30_000);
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

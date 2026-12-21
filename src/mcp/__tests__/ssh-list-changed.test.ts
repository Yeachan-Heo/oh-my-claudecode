/**
 * ListTools reads a tool's description on each request when the tool has `describe`. With the ssh group on, the
 * standalone server declares listChanged and tells the client when either host registry file changes, so the next
 * ListTools shows the new hosts. With the group off it declares nothing and ssh_exec is not listed.
 */
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { notifySshHostsChanged, onSshHostsChanged } from '../../lib/ssh-hosts.js';
import { buildListToolsResponse, type ToolDef } from '../tool-registry.js';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
// The server runs in a temporary project directory, so the tsx loader is named by its absolute URL.
const TSX_LOADER = pathToFileURL(join(PROJECT_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;

describe('ListTools reads describe() on each request', () => {
  it('shows the description that describe() returns at the time of the request', () => {
    let current = 'first';
    const tool = {
      name: 'probe_tool',
      description: 'fixed part',
      describe: () => current,
      schema: z.object({}),
      handler: async () => ({ content: [{ type: 'text' as const, text: '' }] }),
    } as ToolDef;
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('first');
    current = 'second';
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('second');
  });

  it('falls back to the static description for a tool without describe', () => {
    const tool = {
      name: 'static_tool',
      description: 'static part',
      schema: z.object({}),
      handler: async () => ({ content: [{ type: 'text' as const, text: '' }] }),
    } as ToolDef;
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('static part');
  });
});

interface Message {
  id?: number;
  method?: string;
  result?: { capabilities?: { tools?: Record<string, unknown> }; tools?: Array<{ name: string; description: string }> };
}

/** A standalone server started from the sources, with JSON-RPC over its stdio. */
class ServerClient {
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
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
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

describe('standalone server with the ssh group', () => {
  let root: string;
  let repo: string;
  let omcHome: string;
  let client: ServerClient | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-ssh-list-changed-'));
    repo = join(root, 'repo');
    omcHome = join(root, 'omc-home');
    mkdirSync(repo);
    mkdirSync(omcHome);
    execFileSync('git', ['init', '-q'], { cwd: repo });
  });

  afterEach(() => {
    client?.close();
    client = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('declares listChanged, notices a registry change and lists the new host', async () => {
    client = new ServerClient({ OMC_ENABLE_TOOLS: 'ssh', OMC_HOME: omcHome, HOME: root }, repo);
    const initialized = await client.initialize();
    expect(initialized.result?.capabilities?.tools).toEqual({ listChanged: true });

    const before = await client.listTools(2);
    const sshBefore = before.find((tool) => tool.name === 'ssh_exec');
    expect(sshBefore?.description).toContain('No hosts are registered');

    writeFileSync(join(omcHome, 'ssh-hosts.json'), JSON.stringify([{ name: 'prod', host: 'example.com' }]));
    await client.waitFor((message) => message.method === 'notifications/tools/list_changed');

    const after = await client.listTools(3);
    const sshAfter = after.find((tool) => tool.name === 'ssh_exec');
    expect(sshAfter?.description).toContain('- prod (example.com) | unknown');

    // The project registry is watched too: a second notification follows a change to it.
    const notificationsBefore = client.count('notifications/tools/list_changed');
    mkdirSync(join(repo, '.omc'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'ssh-hosts.json'), JSON.stringify([{ name: 'staging', host: 'staging.example.com' }]));
    await client.waitFor(() => (client?.count('notifications/tools/list_changed') ?? 0) > notificationsBefore);

    const final = await client.listTools(4);
    const sshFinal = final.find((tool) => tool.name === 'ssh_exec');
    expect(sshFinal?.description).toContain('- prod (example.com) | unknown');
    expect(sshFinal?.description).toContain('- staging (staging.example.com) | unknown [project]');
  }, 150_000);
});

describe('standalone server without the ssh group', () => {
  let root: string;
  let client: ServerClient | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-no-ssh-list-changed-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
  });

  afterEach(() => {
    client?.close();
    client = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('declares no listChanged and does not list ssh_exec', async () => {
    client = new ServerClient({ OMC_HOME: join(root, 'omc-home'), HOME: root }, root);
    const initialized = await client.initialize();
    expect(initialized.result?.capabilities?.tools).toEqual({});
    const tools = await client.listTools(2);
    expect(tools.map((tool) => tool.name)).not.toContain('ssh_exec');
  }, 150_000);
});

describe('onSshHostsChanged', () => {
  it('calls each subscribed listener on notify, and no listener after its unsubscribe', () => {
    const kept = vi.fn();
    const removed = vi.fn();
    const unsubscribeKept = onSshHostsChanged(kept);
    const unsubscribeRemoved = onSshHostsChanged(removed);
    notifySshHostsChanged();
    expect(kept).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledTimes(1);
    unsubscribeRemoved();
    notifySshHostsChanged();
    expect(kept).toHaveBeenCalledTimes(2);
    expect(removed).toHaveBeenCalledTimes(1);
    unsubscribeKept();
  });

  it('keeps calling the other listeners when one throws, and does not throw to the caller', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const throwing = onSshHostsChanged(() => {
      throw new Error('boom');
    });
    const after = vi.fn();
    const unsubscribeAfter = onSshHostsChanged(after);
    expect(() => notifySshHostsChanged()).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith('ssh host registry listener failed: boom');
    throwing();
    unsubscribeAfter();
    errors.mockRestore();
  });
});

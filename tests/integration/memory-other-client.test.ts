/**
 * The memory group of OMC_ONLY_TOOLS as another MCP client sees it: the built standalone server, started in one folder, with
 * OMC_MEMORY_PROJECT naming another. No model and no network. The test uses dist/mcp/standalone-server.js, which ci.yml builds
 * before its test step.
 *
 * Every directory lives under one temporary root, and HOME and USERPROFILE point into it. Every spawned MCP server is stopped in
 * afterEach, also when a test fails.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MCP_SERVER = join(REPO, 'dist', 'mcp', 'standalone-server.js');

const TEST_TIMEOUT_MS = 120_000;
const REPLY_TIMEOUT_MS = 90_000;
const STOP_GRACE_MS = 5_000;
const STDERR_TAIL_CHARS = 4_000;

const MEMORY_TOOLS = ['memory_entry', 'memory_save', 'recall_search'];
const TITLE = 'Orders cache lifetime';
const DECISION = 'Orders cache lifetime is 300 seconds.';

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-memory-other-client-')));
const home = join(root, 'home');
const omcHome = join(root, 'omc-home');
const jevLogDir = join(root, 'jev');
for (const dir of [home, omcHome, jevLogDir]) mkdirSync(dir, { recursive: true });

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The environment of the server: nothing from the developer's shell except PATH. */
function serverEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    USERPROFILE: home,
    OMC_HOME: omcHome,
    OMC_JEV_LOG_DIR: jevLogDir,
    OMC_JEV_QUIET: '1',
    ...extra,
  };
  if (process.platform === 'win32') env.SYSTEMROOT = process.env.SYSTEMROOT ?? '';
  return env;
}

function makeDir(name: string): string {
  const dir = join(root, 'projects', name);
  mkdirSync(dir, { recursive: true });
  return realpathSync.native(dir);
}

function makeRepo(name: string): string {
  const dir = makeDir(name);
  const init = spawnSync('git', ['init', '-q'], { cwd: dir, env: serverEnv({}), encoding: 'utf8' });
  expect(init.status, init.stderr).toBe(0);
  return dir;
}

function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found.sort();
}

/** The files under `dir` whose bytes contain `text`. */
function filesContaining(dir: string, text: string): string[] {
  const needle = Buffer.from(text, 'utf8');
  return filesUnder(dir).filter((file) => readFileSync(file).includes(needle));
}

interface RpcMessage {
  id?: number;
  method?: string;
  result?: unknown;
  error?: unknown;
}

interface ToolReply {
  isError: boolean;
  text: string;
}

interface ListedTool {
  name: string;
  inputSchema?: { properties?: Record<string, unknown> };
}

const sessions = new Set<McpSession>();

/** The standalone MCP server of dist/, with JSON-RPC over its stdio. One instance is one session of the client. */
class McpSession {
  private readonly child: ChildProcess;
  private readonly replies = new Map<number, RpcMessage>();
  private readonly closed: Promise<void>;
  private buffer = '';
  private stderr = '';
  private nextId = 1;
  private exited = false;
  private failure: Error | null = null;

  constructor(env: NodeJS.ProcessEnv, cwd: string) {
    this.child = spawn(process.execPath, [MCP_SERVER], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.closed = new Promise((resolve) => {
      this.child.once('exit', () => {
        this.exited = true;
        resolve();
      });
      this.child.once('error', (error: Error) => {
        this.failure = error;
        this.exited = true;
        resolve();
      });
    });
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (text: string) => this.onStdout(text));
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (text: string) => {
      this.stderr = (this.stderr + text).slice(-STDERR_TAIL_CHARS);
    });
    this.child.stdin?.on('error', (error: Error) => {
      this.failure = error;
    });
    sessions.add(this);
  }

  private onStdout(text: string): void {
    this.buffer += text;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
      if (line === '') continue;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        continue; // Not a protocol line.
      }
      // A request from the server carries a method; only answers to our requests are kept.
      if (typeof message.id === 'number' && message.method === undefined) this.replies.set(message.id, message);
    }
  }

  private write(message: Record<string, unknown>): void {
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private async reply(id: number): Promise<RpcMessage> {
    const deadline = Date.now() + REPLY_TIMEOUT_MS;
    for (;;) {
      const message = this.replies.get(id);
      if (message !== undefined) return message;
      if (this.failure !== null) throw this.failure;
      if (this.exited) throw new Error(`the MCP server exited before answering ${id}: ${this.stderr}`);
      if (Date.now() > deadline) throw new Error(`no answer ${id} from the MCP server: ${this.stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  private async request(method: string, params: Record<string, unknown>): Promise<RpcMessage> {
    const id = this.nextId;
    this.nextId += 1;
    this.write({ id, method, params });
    return this.reply(id);
  }

  async start(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'memory-other-client', version: '1' },
    });
    this.write({ method: 'notifications/initialized' });
  }

  async tools(): Promise<ListedTool[]> {
    const reply = await this.request('tools/list', {});
    const result = reply.result as { tools?: ListedTool[] } | undefined;
    return result?.tools ?? [];
  }

  async tool(name: string, args: Record<string, unknown>): Promise<ToolReply> {
    const reply = await this.request('tools/call', { name, arguments: args });
    const result = reply.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
    if (result === undefined) throw new Error(`${name} got no result: ${JSON.stringify(reply.error ?? null)}`);
    const text = (result.content ?? []).map((part) => part.text ?? '').join('\n');
    return { isError: result.isError === true, text };
  }

  /** Stops the server: SIGTERM, then SIGKILL after a grace period. Returns once the process has closed. */
  async stop(): Promise<void> {
    this.child.kill('SIGTERM');
    const force = setTimeout(() => this.child.kill('SIGKILL'), STOP_GRACE_MS);
    try {
      await this.closed;
    } finally {
      clearTimeout(force);
      sessions.delete(this);
    }
  }
}

afterEach(async () => {
  await Promise.all([...sessions].map((session) => session.stop()));
});

async function openSession(env: NodeJS.ProcessEnv, cwd: string): Promise<McpSession> {
  const session = new McpSession(env, cwd);
  await session.start();
  return session;
}

/** The client's server for one project: the memory group, with the project named in OMC_MEMORY_PROJECT. No OMC_MEMORY is set. */
function clientEnv(project: string): NodeJS.ProcessEnv {
  return serverEnv({ OMC_ONLY_TOOLS: 'memory', OMC_MEMORY_PROJECT: project });
}

/**
 * Saves, lists and finds a decision through the group, with the starting folder as the argument of every call. The decision
 * must land in the named folder, and the starting folder must not change at all.
 */
async function storesInNamedProject(started: string, named: string): Promise<void> {
  const before = filesUnder(started);
  const client = await openSession(clientEnv(named), started);

  // The group needs the memory switch, and the switch is set in the server, not in the client's environment.
  const listed = await client.tools();
  expect(listed.map((tool) => tool.name).sort()).toEqual(MEMORY_TOOLS);
  const recall = listed.find((tool) => tool.name === 'recall_search');
  expect(Object.keys(recall?.inputSchema?.properties ?? {})).toContain('about');

  // With OMC_ONLY_TOOLS=memory a save without scope goes to the global library, and a list in a folder outside git reads it, so the
  // project scope is named in both calls.
  const save = await client.tool('memory_save', {
    title: TITLE,
    content: DECISION,
    decided_at: '2026-03-01',
    scope: 'project',
    workingDirectory: started,
  });
  expect(save.isError, save.text).toBe(false);
  expect(JSON.parse(save.text)).toMatchObject({ status: 'saved' });
  const entries = await client.tool('memory_entry', { action: 'list', scope: 'project', workingDirectory: started });
  expect(entries.text).toContain(TITLE);
  const found = await client.tool('recall_search', { query: 'cache lifetime', workingDirectory: started });
  expect(found.text).toContain(DECISION);
  await client.stop();

  expect(filesContaining(named, DECISION).length).toBeGreaterThan(0);
  expect(filesContaining(started, DECISION)).toEqual([]);
  expect(filesUnder(started)).toEqual(before);
}

describe('OMC_ONLY_TOOLS with OMC_MEMORY_PROJECT for another MCP client', () => {
  it('runs the three memory tools in a named repository and leaves the starting one empty', async () => {
    await storesInNamedProject(makeRepo('started-git'), makeRepo('named-git'));
  }, TEST_TIMEOUT_MS);

  it('runs them the same way in a named folder outside git', async () => {
    await storesInNamedProject(makeRepo('started-plain'), makeDir('named-plain'));
  }, TEST_TIMEOUT_MS);

  it('starts and refuses each memory tool with the reason when OMC_MEMORY_PROJECT names no project', async () => {
    const started = makeRepo('started-missing');
    const missing = join(root, 'projects', 'missing');
    const before = filesUnder(started);
    const client = await openSession(clientEnv(missing), started);

    expect((await client.tools()).map((tool) => tool.name).sort()).toEqual(MEMORY_TOOLS);
    const calls: Array<[string, Record<string, unknown>]> = [
      ['memory_save', { title: TITLE, content: DECISION, workingDirectory: started }],
      ['memory_entry', { action: 'list', workingDirectory: started }],
      ['recall_search', { query: 'cache lifetime', workingDirectory: started }],
    ];
    for (const [name, args] of calls) {
      const reply = await client.tool(name, args);
      expect(reply.isError, name).toBe(true);
      expect(reply.text, name).toContain('Memory refused');
      expect(reply.text, name).toContain('does not exist');
    }
    await client.stop();

    expect(filesContaining(started, DECISION)).toEqual([]);
    expect(filesUnder(started)).toEqual(before);
  }, TEST_TIMEOUT_MS);

  it('without OMC_ONLY_TOOLS lists the other tools and keeps writing to the starting folder', async () => {
    const started = makeRepo('started-all');
    const named = makeRepo('named-all');
    const client = await openSession(serverEnv({ OMC_MEMORY: '1', OMC_MEMORY_PROJECT: named }), started);

    expect((await client.tools()).map((tool) => tool.name)).toContain('lsp_hover');
    const save = await client.tool('memory_save', { title: TITLE, content: DECISION, decided_at: '2026-03-01' });
    expect(save.isError, save.text).toBe(false);
    await client.stop();

    expect(filesContaining(started, DECISION).length).toBeGreaterThan(0);
    expect(filesContaining(named, DECISION)).toEqual([]);
  }, TEST_TIMEOUT_MS);
});

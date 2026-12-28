/**
 * Session transcripts as MCP resources (`omc-session://<uuid>`).
 *
 * The standalone server lists the newest sessions of the current project and
 * reads one of them as a slimmed text: user and assistant text, one line per
 * tool call, no tool results and no side threads, redacted and capped at 32000
 * characters. Both are behind OMC_SESSION_RESOURCES=1.
 */

import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import { isConfinedTranscript, registerSessionResources, sessionResourcesEnabled } from '../session-resources.js';
import { standaloneCapabilities } from '../standalone-handlers.js';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
// The standalone server runs from the sources through the tsx loader, as ssh-list-changed.test.ts does.
const TSX_LOADER = pathToFileURL(join(PROJECT_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_OTHER = '33333333-3333-4333-8333-333333333333';
const MAX_CHARS = 32_000;

let root: string;
let project: string;
let projectDir: string;
let otherProjectDir: string;
let savedEnv: Record<string, string | undefined>;
const clients: Client[] = [];

function user(content: string | unknown[]): Record<string, unknown> {
  return { type: 'user', message: { role: 'user', content } };
}

function assistant(content: unknown[]): Record<string, unknown> {
  return { type: 'assistant', message: { role: 'assistant', content } };
}

function writeTranscript(dir: string, id: string, entries: unknown[]): string {
  const filePath = join(dir, `${id}.jsonl`);
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return filePath;
}

async function connect(enabled: boolean): Promise<Client> {
  const server = new Server(
    { name: 'session-resources-test', version: '0.0.0' },
    { capabilities: standaloneCapabilities({ toolListChanged: false, resources: enabled }) },
  );
  if (enabled) registerSessionResources(server, project);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'session-resources-client', version: '0.0.0' });
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

async function readText(client: Client, id: string): Promise<string> {
  const result = await client.readResource({ uri: `omc-session://${id}` });
  const content = result.contents[0] as { text?: string };
  return content.text ?? '';
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-session-resources-'));
  project = join(root, 'work', 'proj');
  mkdirSync(project, { recursive: true });
  const claudeDir = join(root, 'claude');
  projectDir = join(claudeDir, 'projects', encodeProjectPath(project));
  otherProjectDir = join(claudeDir, 'projects', encodeProjectPath(join(root, 'work', 'other')));
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(otherProjectDir, { recursive: true });
  savedEnv = {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    HOME: process.env.HOME,
    OMC_SESSION_RESOURCES: process.env.OMC_SESSION_RESOURCES,
  };
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.HOME = root;
  delete process.env.OMC_SESSION_RESOURCES;
});

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close();
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('session resources: switch and capabilities', () => {
  it('turns on only for OMC_SESSION_RESOURCES=1', () => {
    expect(sessionResourcesEnabled()).toBe(false);
    process.env.OMC_SESSION_RESOURCES = 'true';
    expect(sessionResourcesEnabled()).toBe(false);
    process.env.OMC_SESSION_RESOURCES = '1';
    expect(sessionResourcesEnabled()).toBe(true);
  });

  it('advertises no resources capability without the switch', async () => {
    const client = await connect(false);
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
    await expect(client.listResources()).rejects.toThrow();
  });

  it('advertises the resources capability with the switch', async () => {
    const client = await connect(true);
    expect(client.getServerCapabilities()?.resources).toBeDefined();
  });
});

describe('session resources: listing', () => {
  it('lists the project sessions, named by ai-title or the first prompt', async () => {
    writeTranscript(projectDir, SESSION_A, [
      { type: 'ai-title', aiTitle: 'powitanie' },
      user('pierwsze pytanie'),
      assistant([{ type: 'text', text: 'odpowiedz' }]),
    ]);
    writeTranscript(projectDir, SESSION_B, [user('inne pytanie od użytkownika')]);
    const client = await connect(true);

    const { resources } = await client.listResources();

    expect(resources.map((resource) => resource.uri).sort()).toEqual([
      `omc-session://${SESSION_A}`,
      `omc-session://${SESSION_B}`,
    ].sort());
    expect(resources.map((resource) => resource.name)).toContain('powitanie');
    expect(resources.find((resource) => resource.uri === `omc-session://${SESSION_B}`)?.name)
      .toBe('inne pytanie od użytkownika');
  });

  it('lists the 30 newest sessions, newest first, whatever the order of the directory', async () => {
    const sessionId = (i: number) => `${i.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
    const base = Date.UTC(2026, 0, 1) / 1000;
    for (let i = 0; i < 31; i++) {
      const filePath = writeTranscript(projectDir, sessionId(i), [user(`pytanie ${i}`)]);
      utimesSync(filePath, base + i, base + i);
    }
    const client = await connect(true);

    const { resources } = await client.listResources();

    expect(resources.map((resource) => resource.uri)).toEqual(
      Array.from({ length: 30 }, (_, k) => `omc-session://${sessionId(30 - k)}`),
    );
  });

  it('does not list sessions of another project', async () => {
    writeTranscript(otherProjectDir, SESSION_OTHER, [user('cudzy projekt')]);
    const client = await connect(true);
    const { resources } = await client.listResources();
    expect(resources).toEqual([]);
  });
});

describe('session resources: reading', () => {
  it('returns the user and assistant text and one line per tool call, without thinking, tool results or side threads', async () => {
    writeTranscript(projectDir, SESSION_A, [
      user('pierwsze pytanie'),
      assistant([
        { type: 'thinking', thinking: 'MYSL-UKRYTA' },
        { type: 'text', text: 'druga odpowiedz' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git status' } },
      ]),
      user([{ type: 'tool_result', tool_use_id: 't1', content: 'SEKRET-WYNIK' }]),
      { ...assistant([{ type: 'text', text: 'POBOCZNY' }]), isSidechain: true },
      assistant([{ type: 'text', text: 'trzecia odpowiedz' }]),
    ]);
    const client = await connect(true);

    const text = await readText(client, SESSION_A);

    expect(text).toContain('pierwsze pytanie');
    expect(text).toContain('druga odpowiedz');
    expect(text).toContain('[tool] Bash: git status');
    expect(text).toContain('trzecia odpowiedz');
    expect(text).not.toContain('SEKRET-WYNIK');
    expect(text).not.toContain('MYSL-UKRYTA');
    expect(text).not.toContain('POBOCZNY');
  });

  it('caps a long session at 32000 characters, keeps the tail and says how many turns were omitted', async () => {
    const turns = Array.from({ length: 60 }, (_, i) => user(`T${i}-${'x'.repeat(2000)}`));
    writeTranscript(projectDir, SESSION_A, [{ type: 'ai-title', aiTitle: 'Dlugi' }, ...turns]);
    const client = await connect(true);

    const text = await readText(client, SESSION_A);

    expect(text.length).toBeLessThanOrEqual(MAX_CHARS);
    const marker = /\[(\d+) earlier turns omitted\]/.exec(text);
    expect(marker).not.toBeNull();
    const omitted = Number(marker![1]);
    const kept = [...text.matchAll(/T(\d+)-/g)].map((match) => Number(match[1]));
    expect(kept[kept.length - 1]).toBe(59);
    expect(kept[0]).toBe(omitted);
    expect(kept.length + omitted).toBe(60);
  });

  it('redacts API keys in the transcript and in the listed name', async () => {
    writeTranscript(projectDir, SESSION_A, [user('moj klucz sk-ant-api03-AAAABBBBCCCC')]);
    const client = await connect(true);

    const { resources } = await client.listResources();
    const text = await readText(client, SESSION_A);

    expect(text).toContain('sk-****');
    expect(text).not.toContain('AAAABBBBCCCC');
    expect(resources[0].name).not.toContain('AAAABBBBCCCC');
  });

  it('refuses a URI that is not a session UUID', async () => {
    const client = await connect(true);
    await expect(client.readResource({ uri: 'omc-session://../../etc/passwd' })).rejects.toThrow();
  });

  it('refuses a session UUID that exists only in another project', async () => {
    writeTranscript(otherProjectDir, SESSION_OTHER, [user('cudzy projekt')]);
    const client = await connect(true);
    await expect(client.readResource({ uri: `omc-session://${SESSION_OTHER}` })).rejects.toThrow();
  });

  it('refuses a project transcript that is a symlink out of the project directory', async () => {
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, `${JSON.stringify(user('SEKRET-POZA'))}\n`);
    symlinkSync(outside, join(projectDir, `${SESSION_B}.jsonl`));
    const client = await connect(true);

    // The listing skips symlinks, so the refusal comes from the lookup, not from isConfinedTranscript.
    await expect(client.readResource({ uri: `omc-session://${SESSION_B}` })).rejects.toThrow('Session not found in this project');
  });

  it('redacts a secret-shaped assignment in a tool argument before the argument is cut to 120 characters', async () => {
    // A Telegram token whose tail starts before the cut: the cut alone leaves 18 characters, too few for the rule.
    const command = `${'x'.repeat(90)} 1234567890:${'B'.repeat(30)}`;
    writeTranscript(projectDir, SESSION_A, [
      user('start'),
      assistant([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }]),
    ]);
    const client = await connect(true);

    const text = await readText(client, SESSION_A);

    expect(text).toContain('[tool] Bash: ');
    expect(text).not.toContain('B'.repeat(9));
  });

  it('keeps the tail of a single turn longer than the budget', async () => {
    writeTranscript(projectDir, SESSION_A, [user(`${'A'.repeat(40_000)}KONIEC`)]);
    const client = await connect(true);

    const text = await readText(client, SESSION_A);

    expect(text.length).toBeLessThanOrEqual(MAX_CHARS);
    expect(text.endsWith('KONIEC')).toBe(true);
  });

  it('leaves out a meta entry, which is not conversation', async () => {
    writeTranscript(projectDir, SESSION_A, [
      user('zwykla wiadomosc'),
      { ...user('TRESC-META'), isMeta: true },
    ]);
    const client = await connect(true);

    const text = await readText(client, SESSION_A);

    expect(text).toContain('zwykla wiadomosc');
    expect(text).not.toContain('TRESC-META');
  });

  it('names a session from its first 64 KB only, so an ai-title further in is not read', async () => {
    writeTranscript(projectDir, SESSION_A, [
      user('pierwsze pytanie'),
      user('x'.repeat(70_000)),
      { type: 'ai-title', aiTitle: 'pozny tytul' },
    ]);
    const client = await connect(true);

    const { resources } = await client.listResources();

    expect(resources[0].name).toBe('pierwsze pytanie');
  });
});

describe('isConfinedTranscript', () => {
  it('accepts a transcript inside the project directory and refuses a symlink that leaves the projects directory', () => {
    const regular = writeTranscript(projectDir, SESSION_A, [user('ok')]);
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, `${JSON.stringify(user('POZA'))}\n`);
    const link = join(projectDir, `${SESSION_B}.jsonl`);
    symlinkSync(outside, link);

    expect(isConfinedTranscript(regular)).toBe(true);
    expect(isConfinedTranscript(link)).toBe(false);
  });
});

interface Reply {
  id?: number;
  result?: {
    capabilities?: Record<string, unknown>;
    resources?: Array<{ uri: string; name: string }>;
    contents?: Array<{ text?: string }>;
  };
  error?: { code: number; message: string };
}

/** The standalone server with JSON-RPC over its stdio, one request at a time. */
class StandaloneServer {
  private readonly child: ChildProcess;
  private buffer = '';
  private readonly replies = new Map<number, Reply>();

  constructor(env: Record<string, string>, cwd: string) {
    this.child = spawn(process.execPath, ['--import', TSX_LOADER, join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')], {
      cwd,
      env: { ...process.env, OMC_ENABLE_TOOLS: '', OMC_DISABLE_TOOLS: '', OMC_TASK_LIST: '', ...env },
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
      if (line) {
        const reply = JSON.parse(line) as Reply;
        if (reply.id !== undefined) this.replies.set(reply.id, reply);
      }
      newline = this.buffer.indexOf('\n');
    }
  }

  async request(id: number, method: string, params: Record<string, unknown> = {}): Promise<Reply> {
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const deadline = Date.now() + 60_000;
    for (;;) {
      const reply = this.replies.get(id);
      if (reply) return reply;
      if (Date.now() > deadline) throw new Error(`no reply to ${method}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  notifyInitialized(): void {
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  }

  close(): void {
    this.child.kill();
  }
}

describe('session resources: the standalone server', () => {
  let server: StandaloneServer | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  it('declares resources, lists and reads the project sessions with OMC_SESSION_RESOURCES=1', async () => {
    const realProject = realpathSync(project);
    execFileSync('git', ['init', '-q'], { cwd: realProject });
    const realProjectDir = join(root, 'claude', 'projects', encodeProjectPath(realProject));
    mkdirSync(realProjectDir, { recursive: true });
    writeTranscript(realProjectDir, SESSION_A, [user('pierwsze pytanie'), assistant([{ type: 'text', text: 'odpowiedz' }])]);
    server = new StandaloneServer(
      { HOME: root, CLAUDE_CONFIG_DIR: join(root, 'claude'), CLAUDE_PROJECT_DIR: realProject, OMC_SESSION_RESOURCES: '1' },
      realProject,
    );

    const init = await server.request(1, 'initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    });
    expect(init.result?.capabilities?.resources).toBeDefined();
    server.notifyInitialized();

    const list = await server.request(2, 'resources/list');
    expect(list.result?.resources?.map((resource) => resource.uri)).toEqual([`omc-session://${SESSION_A}`]);
    const read = await server.request(3, 'resources/read', { uri: `omc-session://${SESSION_A}` });
    expect(read.result?.contents?.[0]?.text).toContain('pierwsze pytanie');
  }, 150_000);

  it('declares no resources and lists none without the switch', async () => {
    const realProject = realpathSync(project);
    execFileSync('git', ['init', '-q'], { cwd: realProject });
    server = new StandaloneServer(
      { HOME: root, CLAUDE_CONFIG_DIR: join(root, 'claude'), CLAUDE_PROJECT_DIR: realProject },
      realProject,
    );

    const init = await server.request(1, 'initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    });
    expect(init.result?.capabilities?.resources).toBeUndefined();
    server.notifyInitialized();

    const list = await server.request(2, 'resources/list');
    expect(list.error).toBeDefined();
  }, 150_000);

  it('lists and reads the sessions of CLAUDE_PROJECT_DIR when it is a subdirectory of the repo, but not of its siblings', async () => {
    const realProject = realpathSync(project);
    execFileSync('git', ['init', '-q'], { cwd: realProject });
    const subdir = join(realProject, 'packages', 'app');
    const sibling = join(realProject, 'packages', 'web');
    mkdirSync(subdir, { recursive: true });
    const subdirTranscripts = join(root, 'claude', 'projects', encodeProjectPath(subdir));
    const siblingTranscripts = join(root, 'claude', 'projects', encodeProjectPath(sibling));
    mkdirSync(subdirTranscripts, { recursive: true });
    mkdirSync(siblingTranscripts, { recursive: true });
    writeTranscript(subdirTranscripts, SESSION_A, [user('pytanie z podkatalogu')]);
    writeTranscript(siblingTranscripts, SESSION_OTHER, [user('pytanie z innego podkatalogu')]);
    server = new StandaloneServer(
      { HOME: root, CLAUDE_CONFIG_DIR: join(root, 'claude'), CLAUDE_PROJECT_DIR: subdir, OMC_SESSION_RESOURCES: '1' },
      subdir,
    );

    await server.request(1, 'initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    });
    server.notifyInitialized();

    const list = await server.request(2, 'resources/list');
    expect(list.result?.resources?.map((resource) => resource.uri)).toEqual([`omc-session://${SESSION_A}`]);
    const read = await server.request(3, 'resources/read', { uri: `omc-session://${SESSION_A}` });
    expect(read.result?.contents?.[0]?.text).toContain('pytanie z podkatalogu');
    const hidden = await server.request(4, 'resources/read', { uri: `omc-session://${SESSION_OTHER}` });
    expect(hidden.error).toBeDefined();
  }, 150_000);
});

/**
 * The memory prompts of the standalone server: session_start and session_end, served by one definition on both SDK paths.
 * They exist only with OMC_MEMORY=1. A prompt approves nothing and saves nothing.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MEMORY_WRITE_RULE } from '../../../scripts/lib/memory-write-rule.mjs';
import { NOT_REVIEWED_LABEL } from '../../features/memory/transition.js';
import { ClientRoots } from '../client-project.js';
import {
  approvedLinesOf,
  getMemoryPrompt,
  listMemoryPrompts,
  MemoryPromptError,
  memoryPromptsEnabled,
  type MemoryPromptContext,
} from '../memory-prompts.js';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
// The standalone server runs from the sources through the tsx loader, as session-resources.test.ts does.
const TSX_LOADER = pathToFileURL(join(PROJECT_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;

const SAVED_ENV = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_MEMORY', 'CLAUDE_CODE_SESSION_ID'] as const;
const saved = new Map<string, string | undefined>();
let base: string;

beforeEach(() => {
  for (const name of SAVED_ENV) saved.set(name, process.env[name]);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-prompts-')));
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.OMC_HOME = join(base, 'omc-home');
  delete process.env.OMC_MEMORY;
  delete process.env.CLAUDE_CODE_SESSION_ID;
});

afterEach(() => {
  for (const name of SAVED_ENV) {
    const value = saved.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  rmSync(base, { recursive: true, force: true });
});

function contextWith(env: NodeJS.ProcessEnv, startDirectory: string = base): MemoryPromptContext {
  return { env, startDirectory, roots: new ClientRoots() };
}

function textOf(reply: { messages: Array<{ content: { text: string } }> }): string {
  return reply.messages[0].content.text;
}

describe('memoryPromptsEnabled', () => {
  it('is on only with OMC_MEMORY=1', () => {
    expect(memoryPromptsEnabled({ OMC_MEMORY: '1' })).toBe(true);
    expect(memoryPromptsEnabled({ OMC_MEMORY: '0' })).toBe(false);
    expect(memoryPromptsEnabled({})).toBe(false);
  });
});

describe('approvedLinesOf', () => {
  it('drops the lines that carry the not-reviewed label and keeps the rest', () => {
    const text = `- approved rule\n- unapproved rule (${NOT_REVIEWED_LABEL})\n- another approved rule`;
    expect(approvedLinesOf(text)).toBe('- approved rule\n- another approved rule');
  });
});

describe('listMemoryPrompts', () => {
  it('lists session_start and session_end in that order, each with a description', () => {
    const { prompts } = listMemoryPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual(['session_start', 'session_end']);
    for (const prompt of prompts) expect(prompt.description.length).toBeGreaterThan(0);
  });
});

describe('getMemoryPrompt', () => {
  it('refuses a name that is not a memory prompt, and names the ones there are', async () => {
    const attempt = getMemoryPrompt('session_stop', undefined, contextWith({}));
    await expect(attempt).rejects.toThrow(MemoryPromptError);
    await expect(attempt).rejects.toThrow('Unknown prompt: session_stop');
    await expect(attempt).rejects.toThrow('session_start and session_end');
  });

  it('refuses a named argument by its name, and a value that is not an object', async () => {
    const named = getMemoryPrompt('session_end', { text: 'x' }, contextWith({}));
    await expect(named).rejects.toThrow(MemoryPromptError);
    await expect(named).rejects.toThrow('takes no arguments; unknown argument "text"');
    await expect(getMemoryPrompt('session_end', 'x', contextWith({}))).rejects.toThrow(MemoryPromptError);
  });

  it('accepts no arguments, and an empty object', async () => {
    await expect(getMemoryPrompt('session_end', undefined, contextWith({}))).resolves.toBeDefined();
    await expect(getMemoryPrompt('session_end', {}, contextWith({}))).resolves.toBeDefined();
  });

  it('session_end is one user message with the write rule and asks for nothing unconfirmed', async () => {
    const reply = await getMemoryPrompt('session_end', undefined, contextWith({}));
    expect(reply.messages).toEqual([{ role: 'user', content: { type: 'text', text: expect.any(String) } }]);
    const text = textOf(reply);
    expect(text).toContain(MEMORY_WRITE_RULE);
    expect(text).toContain('episode_situation');
    expect(text).toContain('Leave out guesses');
    expect(text).toContain('off-record, save nothing');
  });

  it('session_start says so when the session is not known, and reads no memory', async () => {
    const reply = await getMemoryPrompt('session_start', undefined, contextWith({}));
    expect(textOf(reply)).toContain('The session is not known to the server');
    expect(textOf(reply)).not.toContain('Approved pages');
  });

  it('session_start says memory is left out when the folder the server started in is gone', async () => {
    const context = contextWith({ CLAUDE_CODE_SESSION_ID: 'prompt-session', OMC_MEMORY: '1' }, join(base, 'missing'));
    const reply = await getMemoryPrompt('session_start', undefined, context);
    expect(textOf(reply)).toContain('Memory is left out at this start');
  });

  it('session_start in a folder with no memory shows none', async () => {
    const project = realpathSync.native(mkdtempSync(join(base, 'project-')));
    const context = contextWith({ CLAUDE_CODE_SESSION_ID: 'prompt-session', OMC_MEMORY: '1', HOME: base, OMC_HOME: join(base, 'omc-home') }, project);
    const reply = await getMemoryPrompt('session_start', undefined, context);
    expect(textOf(reply)).toContain('No approved memory applies at this start.');
  });
});

/** The standalone server with JSON-RPC over its stdio, one request at a time. */
interface Reply {
  id?: number;
  result?: {
    capabilities?: Record<string, unknown>;
    prompts?: Array<{ name: string; description: string }>;
    messages?: Array<{ role: string; content: { type: string; text: string } }>;
  };
  error?: { code: number; message: string };
}

class StandaloneServer {
  private readonly child: ChildProcess;
  private buffer = '';
  private readonly replies = new Map<number, Reply>();

  constructor(env: NodeJS.ProcessEnv, cwd: string) {
    this.child = spawn(process.execPath, ['--import', TSX_LOADER, join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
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
    const deadline = Date.now() + 120_000;
    for (;;) {
      const reply = this.replies.get(id);
      if (reply) return reply;
      if (Date.now() > deadline) throw new Error(`no reply to ${method}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async initialize(): Promise<Reply> {
    const init = await this.request(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'memory-prompts-test', version: '1' },
    });
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return init;
  }

  close(): void {
    this.child.kill();
  }
}

/** The server's environment: the test home, no session, and the memory switch as the case needs it. */
function serverEnv(sdk: '1' | '2', memory: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OMC_MCP_SDK: sdk,
    OMC_ENABLE_TOOLS: '',
    OMC_DISABLE_TOOLS: '',
    OMC_TASK_LIST: '',
    HOME: base,
    USERPROFILE: base,
    OMC_HOME: join(base, 'omc-home'),
  };
  delete env.OMC_ONLY_TOOLS;
  delete env.OMC_MEMORY_PROJECT;
  delete env.CLAUDE_CODE_SESSION_ID;
  if (memory) env.OMC_MEMORY = '1';
  else delete env.OMC_MEMORY;
  return env;
}

describe('memory prompts on the standalone server, both SDK paths', () => {
  let project: string;
  const servers: StandaloneServer[] = [];

  beforeEach(() => {
    project = realpathSync.native(mkdtempSync(join(base, 'server-project-')));
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  function start(sdk: '1' | '2', memory: boolean): StandaloneServer {
    const server = new StandaloneServer(serverEnv(sdk, memory), project);
    servers.push(server);
    return server;
  }

  for (const sdk of ['1', '2'] as const) {
    it(`SDK ${sdk}: declares the prompts and serves them with OMC_MEMORY=1`, async () => {
      const server = start(sdk, true);
      const init = await server.initialize();
      expect(init.result?.capabilities?.prompts).toEqual({});

      const list = await server.request(2, 'prompts/list');
      expect(list.result?.prompts?.map((prompt) => prompt.name)).toEqual(['session_start', 'session_end']);

      const end = await server.request(3, 'prompts/get', { name: 'session_end' });
      expect(end.result?.messages?.[0]?.content.text).toContain('memory_save');
    }, 150_000);

    it(`SDK ${sdk}: answers an unknown prompt and a named argument with a clear invalid-params error`, async () => {
      const server = start(sdk, true);
      await server.initialize();

      const unknown = await server.request(2, 'prompts/get', { name: 'session_stop' });
      expect(unknown.error?.code).toBe(-32602);
      expect(unknown.error?.message).toContain('Unknown prompt: session_stop');

      const named = await server.request(3, 'prompts/get', { name: 'session_end', arguments: { text: 'x' } });
      expect(named.error?.code).toBe(-32602);
      expect(named.error?.message).toContain('"text"');
    }, 150_000);

    it(`SDK ${sdk}: declares and serves no prompts without OMC_MEMORY=1, and the start answer keeps its tools only`, async () => {
      const server = start(sdk, false);
      const init = await server.initialize();
      expect(init.result?.capabilities?.prompts).toBeUndefined();
      expect(init.result?.capabilities?.tools).toEqual({});

      const list = await server.request(2, 'prompts/list');
      expect(list.error).toBeDefined();
      expect(list.result).toBeUndefined();
    }, 150_000);
  }

  it('serves the same prompt list and the same text on both SDK paths', async () => {
    const answers: string[] = [];
    for (const sdk of ['1', '2'] as const) {
      const server = start(sdk, true);
      await server.initialize();
      const list = await server.request(2, 'prompts/list');
      const startReply = await server.request(3, 'prompts/get', { name: 'session_start' });
      const endReply = await server.request(4, 'prompts/get', { name: 'session_end' });
      answers.push(JSON.stringify({ list: list.result, start: startReply.result, end: endReply.result }));
      server.close();
    }
    expect(answers[1]).toBe(answers[0]);
  }, 300_000);
});

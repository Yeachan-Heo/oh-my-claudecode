import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { query, tool as sdkTool } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { editorReadTool } from '../editor.js';
import { omcPluginRoot } from '../plugin-root.js';
import {
  AgentHarness,
  expectNoError,
  makeQuery,
  type Message,
  queryControls,
  type Responder,
  resultMessage,
  systemInit,
} from './helpers/agent-harness.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

const ENV = { OMC_ACP_AGENT: '1' };

let respond: Responder;

beforeEach(() => {
  queryControls.length = 0;
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, (text, control) => respond(text, control))) as typeof query);
});

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'omc-acp-options-'));
}

async function openSession(agent: AgentHarness, params: Message = {}): Promise<string> {
  const created = await agent.request('session/new', { cwd: workdir(), mcpServers: [], ...params });
  expectNoError(created);
  return created.result.sessionId as string;
}

describe('plugin, commands, model, thinking and editor (E26b-07 steps 3-6)', () => {
  it('loads the OMC plugin from the repository root into the session', async () => {
    respond = async function* () {
      yield resultMessage('s1');
    };
    const agent = new AgentHarness(ENV);
    await openSession(agent);

    const root = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
    expect(existsSync(join(root, '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(queryControls[0].options.plugins).toEqual([{ type: 'local', path: root }]);
    await agent.close();
  });

  it('omcPluginRoot returns the nearest ancestor that holds the plugin manifest', () => {
    const root = workdir();
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    writeFileSync(join(root, '.claude-plugin', 'plugin.json'), '{}');
    const deep = join(root, 'a', 'b');
    mkdirSync(deep, { recursive: true });

    expect(omcPluginRoot(join(deep, 'engine.ts'))).toBe(root);
  });

  it('sends the SDK slash commands as available_commands_update, without terminal-screen commands', async () => {
    respond = async function* () {
      yield systemInit('s2', ['compact', 'login', 'review']);
      yield resultMessage('s2');
    };
    const agent = new AgentHarness(ENV);
    const sessionId = await openSession(agent);
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] }));

    const update = await agent.waitForUpdate((candidate) => candidate.sessionUpdate === 'available_commands_update');
    expect((update.availableCommands as Message[]).map((command) => command.name)).toEqual(['compact', 'review']);
    await agent.close();
  });

  it('session/set_model passes the model to the SDK query', async () => {
    respond = async function* () {
      yield resultMessage('s3');
    };
    const agent = new AgentHarness(ENV);
    const sessionId = await openSession(agent);

    expectNoError(await agent.request('session/set_model', { sessionId, modelId: 'claude-model-a' }));
    expect(queryControls[0].models).toEqual(['claude-model-a']);

    const missing = await agent.request('session/set_model', { sessionId });
    expect(missing.error.code).toBe(-32602);
    await agent.close();
  });

  it('session/set_config_option sets the model and the thinking budget, and default restores the SDK default', async () => {
    respond = async function* () {
      yield resultMessage('s4');
    };
    const agent = new AgentHarness(ENV);
    const sessionId = await openSession(agent);

    expectNoError(await agent.request('session/set_config_option', { sessionId, configId: 'model', value: 'claude-model-b' }));
    expectNoError(await agent.request('session/set_config_option', { sessionId, configId: 'thinking', value: '8000' }));
    expectNoError(await agent.request('session/set_config_option', { sessionId, configId: 'thinking', value: 'default' }));

    expect(queryControls[0].models).toEqual(['claude-model-b']);
    expect(queryControls[0].thinking).toEqual([8000, null]);

    for (const value of ['0', 'abc', '-5']) {
      const rejected = await agent.request('session/set_config_option', { sessionId, configId: 'thinking', value });
      expect(rejected.error.code, value).toBe(-32602);
    }
    const unknown = await agent.request('session/set_config_option', { sessionId, configId: 'mode', value: 'plan' });
    expect(unknown.error.code).toBe(-32602);
    await agent.close();
  });

  it('offers editor_read only to a client that advertises fs.readTextFile', async () => {
    respond = async function* () {
      yield resultMessage('s5');
    };
    const withFiles = new AgentHarness(ENV);
    await withFiles.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true } } });
    await openSession(withFiles);
    expect(queryControls[0].options.mcpServers['omc-editor']).toMatchObject({ type: 'sdk', name: 'omc-editor' });
    await withFiles.close();

    const withoutFiles = new AgentHarness(ENV);
    await withoutFiles.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    await openSession(withoutFiles);
    expect(queryControls[1].options.mcpServers['omc-editor']).toBeUndefined();
    await withoutFiles.close();
  });

  it('editor_read asks the editor for the file by absolute path and refuses a relative one', async () => {
    const agent = new AgentHarness(ENV);
    await agent.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true } } });
    const reads: Message[] = [];
    agent.answer('fs/read_text_file', (params) => {
      reads.push(params);
      return { content: `unsaved text of ${String(params.path)}` };
    });
    const sessionId = await openSession(agent);

    const server = queryControls[0].options.mcpServers['omc-editor'] as {
      instance: { _registeredTools: Record<string, { handler: (args: Message, extra: unknown) => Promise<Message> }> };
    };
    const editorRead = server.instance._registeredTools.editor_read;
    expect(await editorRead.handler({ path: '/work/a.ts' }, {})).toEqual({
      content: [{ type: 'text', text: 'unsaved text of /work/a.ts' }],
    });
    expect(reads).toEqual([{ sessionId, path: '/work/a.ts' }]);

    expect(await editorRead.handler({ path: 'src/a.ts' }, {})).toMatchObject({ isError: true });
    expect(reads).toHaveLength(1);
    await agent.close();
  });

  it('editor_read returns the text the editor reads, and a failed read is an error result', async () => {
    const tool = editorReadTool({ tool: sdkTool }, async (path) => `text of ${path}`);
    expect(await tool.handler({ path: 'a.ts' }, {})).toEqual({ content: [{ type: 'text', text: 'text of a.ts' }] });

    const failing = editorReadTool({ tool: sdkTool }, async () => {
      throw new Error('no open buffer');
    });
    expect(await failing.handler({ path: 'b.ts' }, {})).toEqual({
      content: [{ type: 'text', text: 'no open buffer' }],
      isError: true,
    });
  });
});

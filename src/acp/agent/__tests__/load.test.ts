import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeProjectPath } from '../../../utils/encode-project-path.js';
import {
  AgentHarness,
  expectNoError,
  makeQuery,
  type QueryControl,
  queryControls,
  type Responder,
  resultMessage,
} from './helpers/agent-harness.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

const ENV = { OMC_ACP_AGENT: '1' };
const SDK_SESSION = 'claude-sess-1';

let respond: Responder;
let configDir: string;
const responded: string[] = [];

beforeEach(() => {
  queryControls.length = 0;
  responded.length = 0;
  configDir = mkdtempSync(join(tmpdir(), 'omc-acp-config-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
  respond = async function* (text: string, _control: QueryControl) {
    responded.push(text);
    yield resultMessage(SDK_SESSION);
  };
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, (text, control) => respond(text, control))) as typeof query);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'omc-acp-load-'));
}

async function startSession(cwd: string): Promise<{ agent: AgentHarness; sessionId: string }> {
  const agent = new AgentHarness(ENV);
  const created = await agent.request('session/new', { cwd, mcpServers: [] });
  expectNoError(created);
  return { agent, sessionId: created.result.sessionId as string };
}

describe('session/load (06.4)', () => {
  it('after a restart, session/load resumes the saved Claude session id', async () => {
    const cwd = workdir();
    const first = await startSession(cwd);
    const turn = await first.agent.request('session/prompt', { sessionId: first.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    expectNoError(turn);
    await first.agent.close();

    const restarted = new AgentHarness(ENV);
    const init = await restarted.request('initialize', { protocolVersion: 1 });
    expect(init.result.agentCapabilities.loadSession).toBe(true);

    const loaded = await restarted.request('session/load', { sessionId: first.sessionId, cwd, mcpServers: [] });
    expectNoError(loaded);
    expect(loaded.result.modes.currentModeId).toBe('default');
    expect(queryControls[1].options.resume).toBe(SDK_SESSION);
    await restarted.close();
  });

  it('replays the saved transcript as session/update and does not run the turns again', async () => {
    const cwd = workdir();
    const projectDir = join(configDir, 'projects', encodeProjectPath(cwd));
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, `${SDK_SESSION}.jsonl`),
      [
        { type: 'user', message: { role: 'user', content: 'question' } },
        { type: 'user', isMeta: true, message: { role: 'user', content: 'Caveat: local command output, not typed by the user' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.txt' } }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file body' }] } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
      ].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const first = await startSession(cwd);
    await first.agent.request('session/prompt', { sessionId: first.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    await first.agent.close();

    const restarted = new AgentHarness(ENV);
    const callsBefore = vi.mocked(query).mock.calls.length;
    await restarted.request('session/load', { sessionId: first.sessionId, cwd, mcpServers: [] });

    const replayed = restarted.updates();
    expect(replayed).toContainEqual({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'question' } });
    expect(replayed).toContainEqual({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } });
    expect(replayed).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'tu1', title: 'Read' }));
    expect(replayed).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'tu1', status: 'completed' }));
    // A meta record (isMeta) is not typed by the user and is not replayed as a message.
    expect(JSON.stringify(replayed)).not.toContain('Caveat');
    expect(vi.mocked(query).mock.calls.length).toBe(callsBefore + 1);
    // The saved question was not sent to the SDK again: only the prompt of the first session reached respond.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(responded).toEqual(['hi']);
    await restarted.close();
  });

  it('does not replay meta and background notification entries of the transcript', async () => {
    const cwd = workdir();
    const projectDir = join(configDir, 'projects', encodeProjectPath(cwd));
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, `${SDK_SESSION}.jsonl`),
      [
        { type: 'user', message: { role: 'user', content: 'question' } },
        { type: 'user', isMeta: true, message: { role: 'user', content: 'meta text' } },
        {
          type: 'user',
          origin: { kind: 'task-notification' },
          message: { role: 'user', content: '<task-notification>background done</task-notification>' },
        },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
      ].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const first = await startSession(cwd);
    await first.agent.request('session/prompt', { sessionId: first.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    await first.agent.close();

    const restarted = new AgentHarness(ENV);
    await restarted.request('session/load', { sessionId: first.sessionId, cwd, mcpServers: [] });

    const replayed = restarted.updates();
    expect(replayed.filter((update) => update.sessionUpdate === 'user_message_chunk')).toEqual([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'question' } },
    ]);
    expect(replayed).toContainEqual({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } });
    await restarted.close();
  });

  it('replays a tool result with is_error as a failed tool call', async () => {
    const cwd = workdir();
    const projectDir = join(configDir, 'projects', encodeProjectPath(cwd));
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, `${SDK_SESSION}.jsonl`),
      [
        { type: 'user', message: { role: 'user', content: 'run it' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-err', name: 'Bash', input: { command: 'false' } }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-err', content: 'exit 1', is_error: true }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-ok', content: 'fine' }] } },
      ].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    const first = await startSession(cwd);
    await first.agent.request('session/prompt', { sessionId: first.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    await first.agent.close();

    const restarted = new AgentHarness(ENV);
    await restarted.request('session/load', { sessionId: first.sessionId, cwd, mcpServers: [] });

    const replayed = restarted.updates();
    expect(replayed).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'tu-err', status: 'failed' }));
    expect(replayed).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'tu-ok', status: 'completed' }));
    await restarted.close();
  });

  it('rejects an id that was never saved with -32602', async () => {
    const cwd = workdir();
    const agent = new AgentHarness(ENV);
    const loaded = await agent.request('session/load', { sessionId: 'missing', cwd, mcpServers: [] });
    expect(loaded.error.code).toBe(-32602);
    await agent.close();
  });

  it('rejects a load from another working directory with -32602', async () => {
    const first = await startSession(workdir());
    await first.agent.request('session/prompt', { sessionId: first.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    await first.agent.close();

    const restarted = new AgentHarness(ENV);
    const loaded = await restarted.request('session/load', { sessionId: first.sessionId, cwd: workdir(), mcpServers: [] });
    expect(loaded.error.code).toBe(-32602);
    await restarted.close();
  });
});

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentHarness,
  assistantText,
  expectNoError,
  makeQuery,
  type Message,
  queryControls,
  resultMessage,
} from './helpers/agent-harness.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

const ENV = { OMC_ACP_AGENT: '1' };

/** One turn: text, a tool call with its result, then the result message. */
async function* oneTurnWithTool(): AsyncGenerator<Message> {
  yield assistantText('s1', 'Hello');
  yield {
    type: 'assistant',
    session_id: 's1',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.txt' } }] },
  };
  yield {
    type: 'user',
    session_id: 's1',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body', is_error: false }] },
  };
  yield resultMessage('s1');
}

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'omc-acp-prompt-'));
}

beforeEach(() => {
  queryControls.length = 0;
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, oneTurnWithTool)) as typeof query);
});

describe('session/new and session/prompt (06.2)', () => {
  it('streams text, the tool call and its result, and ends the turn with end_turn', async () => {
    const agent = new AgentHarness(ENV);
    const created = await agent.request('session/new', { cwd: workdir(), mcpServers: [] });
    expectNoError(created);
    const sessionId = created.result.sessionId as string;

    const turn = await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    expectNoError(turn);
    expect(turn.result).toEqual({ stopReason: 'end_turn' });

    const updates = agent.updates();
    expect(updates).toContainEqual({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } });
    expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read' }));
    expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }));

    expect(queryControls).toHaveLength(1);
    expect(queryControls[0].options).toMatchObject({ includePartialMessages: true });
    await agent.close();
  });

  it('lists the modes in session/new and sends a resource_link block to the model as name and uri, in block order', async () => {
    const received: string[] = [];
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* (text: string) {
        received.push(text);
        yield resultMessage('s1');
      })) as typeof query);
    const agent = new AgentHarness(ENV);
    const created = await agent.request('session/new', { cwd: workdir(), mcpServers: [] });
    expectNoError(created);
    expect(created.result.modes).toEqual({
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'acceptEdits', name: 'Accept Edits' },
        { id: 'plan', name: 'Plan' },
      ],
    });

    const turn = await agent.request('session/prompt', {
      sessionId: created.result.sessionId,
      prompt: [
        { type: 'text', text: 'fix the bug in' },
        { type: 'resource_link', uri: 'file:///work/src/x.ts', name: 'x.ts' },
      ],
    });
    expectNoError(turn);
    expect(received).toEqual(['fix the bug in\nResource x.ts: file:///work/src/x.ts']);
    await agent.close();
  });

  it('answers session/prompt with an error when the turn fails, and streams no end_turn', async () => {
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* () {
        yield assistantText('s1', 'partial');
        yield resultMessage('s1', 'error_during_execution');
      })) as typeof query);
    const agent = new AgentHarness(ENV);
    const created = await agent.request('session/new', { cwd: workdir(), mcpServers: [] });
    const turn = await agent.request('session/prompt', { sessionId: created.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    expect(turn.error.code).toBe(-32603);
    expect(turn.result).toBeUndefined();
    expect(agent.updates()).toContainEqual({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } });
    await agent.close();
  });

  it('ends the turn with max_turn_requests when the SDK stops at its turn limit', async () => {
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* () {
        yield resultMessage('s1', 'error_max_turns');
      })) as typeof query);
    const agent = new AgentHarness(ENV);
    const created = await agent.request('session/new', { cwd: workdir(), mcpServers: [] });
    const turn = await agent.request('session/prompt', { sessionId: created.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    expectNoError(turn);
    expect(turn.result).toEqual({ stopReason: 'max_turn_requests' });
    await agent.close();
  });

  it('reports a failed tool call as tool_call_update with status failed and its output', async () => {
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* () {
        yield {
          type: 'assistant',
          session_id: 's1',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'false' } }] },
        };
        yield {
          type: 'user',
          session_id: 's1',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'exit 1', is_error: true }] },
        };
        yield resultMessage('s1');
      })) as typeof query);
    const agent = new AgentHarness(ENV);
    const created = await agent.request('session/new', { cwd: workdir(), mcpServers: [] });
    const turn = await agent.request('session/prompt', { sessionId: created.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    expectNoError(turn);
    expect(turn.result).toEqual({ stopReason: 'end_turn' });
    expect(agent.updates()).toContainEqual(
      expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed', content: expect.anything() }),
    );
    await agent.close();
  });

  it('answers session/prompt for an unknown session with -32602', async () => {
    const agent = new AgentHarness(ENV);
    const turn = await agent.request('session/prompt', { sessionId: 'nope', prompt: [{ type: 'text', text: 'hi' }] });
    expect(turn.error.code).toBe(-32602);
    await agent.close();
  });
});

import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphDescriptor } from '../../../graph/types.js';
import { executableNode } from '../../../graph/__tests__/fixtures.js';
import { AgentHarness, expectNoError, type Message } from './helpers/agent-harness.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

const ENV = { OMC_ACP_AGENT: '1' };

/** One agent node: the graph of --graph, whose goal is replaced by each prompt. */
const draft: GraphDescriptor = {
  descriptor_version: 1,
  run_id: 'acp-draft',
  revision_id: 'rev-acp-draft',
  goal: 'draft goal',
  nodes: [executableNode('answer', 'agent')],
  edges: [],
  entry_node_ids: ['answer'],
  concurrency_limit: 1,
  terminal_verification_node_id: 'answer',
};

/** The prompts the SDK received, one per agent node attempt. */
let sdkPrompts: string[] = [];
let sdkResult: Message;

beforeEach(() => {
  sdkPrompts = [];
  sdkResult = { type: 'result', subtype: 'success', is_error: false, result: 'final answer' };
  vi.mocked(query).mockImplementation(((params: { prompt: unknown }) => {
    sdkPrompts.push(String(params.prompt));
    return replies();
  }) as typeof query);
});

async function* replies(): AsyncGenerator<Message, void> {
  yield { type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } };
  yield sdkResult;
}

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'omc-acp-graph-'));
}

async function openSession(agent: AgentHarness, cwd: string): Promise<string> {
  const created = await agent.request('session/new', { cwd, mcpServers: [] });
  expectNoError(created);
  return created.result.sessionId as string;
}

function runDirs(cwd: string): string[] {
  const root = join(cwd, '.omc', 'graph-runs');
  return existsSync(root) ? readdirSync(root) : [];
}

describe('graph mode of the ACP agent (E26b-07 step 7)', () => {
  it('runs the graph once per prompt and answers with the final node output', async () => {
    const cwd = workdir();
    const agent = new AgentHarness(ENV, { graph: draft });
    const sessionId = await openSession(agent, cwd);

    const response = await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    expectNoError(response);
    expect(response.result.stopReason).toBe('end_turn');
    expect(agent.updates()).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'final answer' },
    });
    expect(sdkPrompts).toHaveLength(1);
    expect(sdkPrompts[0]).toContain('Goal: hi');
    expect(runDirs(cwd)).toHaveLength(1);
    await agent.close();
  });

  it('starts a new run for every prompt of the session', async () => {
    const cwd = workdir();
    const agent = new AgentHarness(ENV, { graph: draft });
    const sessionId = await openSession(agent, cwd);

    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'one' }] }));
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'two' }] }));

    expect(sdkPrompts).toHaveLength(2);
    expect(sdkPrompts[0]).toContain('Goal: one');
    expect(sdkPrompts[1]).toContain('Goal: two');
    expect(runDirs(cwd)).toHaveLength(2);
    await agent.close();
  });

  it('answers the prompt with an error when the graph run fails', async () => {
    sdkResult = { type: 'result', subtype: 'error_during_execution', is_error: true, result: '' };
    const cwd = workdir();
    const agent = new AgentHarness(ENV, { graph: draft });
    const sessionId = await openSession(agent, cwd);

    const response = await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    expect(response.error?.message).toMatch(/failed/);
    expect(agent.updates().some((update) => update.sessionUpdate === 'agent_message_chunk')).toBe(false);
    await agent.close();
  });
});

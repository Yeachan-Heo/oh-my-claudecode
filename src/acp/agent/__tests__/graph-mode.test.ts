import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphDescriptor } from '../../../graph/types.js';
import { executableNode } from '../../../graph/__tests__/fixtures.js';
import { runAcpAgentCommand } from '../command.js';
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

/** The two-node graph of the cancel test: the first node must finish before the answer node starts. */
const twoNodes: GraphDescriptor = {
  ...draft,
  nodes: [executableNode('first', 'agent'), executableNode('answer', 'agent')],
  edges: [{ id: 'e-first-answer', kind: 'fixed', from: 'first', to: 'answer' }],
  entry_node_ids: ['first'],
};

/** The prompts the SDK received, one per agent node attempt, and the options of each query. */
let sdkPrompts: string[] = [];
let sdkOptions: Message[] = [];
let sdkResult: Message;
let sdkReplies: () => AsyncGenerator<Message, void>;

beforeEach(() => {
  sdkPrompts = [];
  sdkOptions = [];
  sdkResult = { type: 'result', subtype: 'success', is_error: false, result: 'final answer' };
  sdkReplies = replies;
  vi.mocked(query).mockImplementation(((params: { prompt: unknown; options: Message }) => {
    sdkPrompts.push(String(params.prompt));
    sdkOptions.push(params.options);
    return sdkReplies();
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
  it('advertises no mcpCapabilities and reports no modes, because a graph session has no conversation', async () => {
    const agent = new AgentHarness(ENV, { graph: draft });
    const init = await agent.request('initialize', { protocolVersion: 1 });
    expectNoError(init);
    expect(init.result.agentCapabilities.mcpCapabilities).toBeUndefined();

    const created = await agent.request('session/new', { cwd: workdir(), mcpServers: [] });
    expectNoError(created);
    expect(created.result.modes).toBeUndefined();
    await agent.close();
  });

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
    expect(sdkOptions[0]).toMatchObject({ cwd });
    await agent.close();
  });

  it('runs the agent nodes in dontAsk mode, so no prompt reaches the editor', async () => {
    const agent = new AgentHarness(ENV, { graph: draft });
    const sessionId = await openSession(agent, workdir());

    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] }));
    expect(sdkOptions[0].permissionMode).toBe('dontAsk');
    expect(agent.messages.some((message) => message.method === 'session/request_permission')).toBe(false);
    await agent.close();
  });

  it('session/cancel ends a running graph prompt as cancelled and starts no further node', async () => {
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    sdkReplies = async function* () {
      started();
      await blocked;
      yield sdkResult;
    };
    const agent = new AgentHarness(ENV, { graph: twoNodes });
    const sessionId = await openSession(agent, workdir());

    const pending = agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    await running;
    agent.notify('session/cancel', { sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();

    const response = await pending;
    expectNoError(response);
    expect(response.result.stopReason).toBe('cancelled');
    expect(sdkPrompts).toHaveLength(1);
    await agent.close();
  });

  it('advertises only close in graph mode, and everything in the default mode', async () => {
    const graphAgent = new AgentHarness(ENV, { graph: draft });
    const graphInit = await graphAgent.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    expectNoError(graphInit);
    expect(graphInit.result.agentCapabilities.loadSession).toBe(false);
    expect(graphInit.result.agentCapabilities.sessionCapabilities).toEqual({ close: {} });
    await graphAgent.close();

    const plainAgent = new AgentHarness(ENV);
    const plainInit = await plainAgent.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    expect(plainInit.result.agentCapabilities.sessionCapabilities).toEqual({ list: {}, fork: {}, resume: {}, close: {} });
    await plainAgent.close();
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

describe('omc acp agent --graph (command)', () => {
  it('refuses --graph while the ACP agent is off', async () => {
    await expect(runAcpAgentCommand({ graph: 'graph.json' }, { env: {}, cwd: workdir() })).rejects.toThrow(/OMC_ACP_AGENT/);
  });

  it('refuses a graph file that cannot be read', async () => {
    await expect(runAcpAgentCommand({ graph: 'missing.json' }, { env: ENV, cwd: workdir() })).rejects.toThrow(
      /cannot read the graph descriptor/,
    );
  });

  it('refuses a graph file that is not a valid descriptor', async () => {
    const cwd = workdir();
    writeFileSync(join(cwd, 'graph.json'), '{"not":"a graph"}');

    await expect(runAcpAgentCommand({ graph: 'graph.json' }, { env: ENV, cwd })).rejects.toThrow(/invalid graph descriptor/);
  });

  it('reads a relative --graph path against the given directory and returns when the input ends', async () => {
    const cwd = workdir();
    writeFileSync(join(cwd, 'graph.json'), JSON.stringify(draft));
    const input = new PassThrough();
    input.end();

    await expect(runAcpAgentCommand({ graph: 'graph.json' }, { env: ENV, cwd, input, output: new PassThrough() })).resolves.toBeUndefined();
  });
});

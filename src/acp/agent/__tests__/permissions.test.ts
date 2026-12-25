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

let respond: Responder;

beforeEach(() => {
  queryControls.length = 0;
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, (text, control) => respond(text, control))) as typeof query);
});

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'omc-acp-perm-'));
}

async function openSession(agent: AgentHarness): Promise<string> {
  const created = await agent.request('session/new', { cwd: workdir(), mcpServers: [] });
  expectNoError(created);
  return created.result.sessionId as string;
}

describe('permissions, cancel and modes (06.3)', () => {
  it('asks the client with allow_once and reject_once, and reject_once denies the tool', async () => {
    let verdict: Message | undefined;
    respond = async function* (_text: string, control: QueryControl) {
      verdict = await control.canUseTool('Bash', { command: 'ls' }, 't9');
      yield resultMessage('s5');
    };
    const agent = new AgentHarness(ENV);
    const requests: Message[] = [];
    agent.answer('session/request_permission', (params) => {
      requests.push(params);
      return { outcome: { outcome: 'selected', optionId: 'reject_once' } };
    });

    const sessionId = await openSession(agent);
    const turn = await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'run it' }] });
    expectNoError(turn);

    expect(requests).toHaveLength(1);
    expect(requests[0].sessionId).toBe(sessionId);
    expect(requests[0].toolCall.toolCallId).toBe('t9');
    expect(requests[0].options.map((option: Message) => option.kind)).toEqual([
      'allow_once',
      'reject_once',
      'allow_always',
      'reject_always',
    ]);
    expect(verdict).toMatchObject({ behavior: 'deny' });
    await agent.close();
  });

  it('pre-approves only reads, so Bash, Edit, Write and the OMC tools go through canUseTool', async () => {
    respond = async function* () {
      yield resultMessage('s11');
    };
    const agent = new AgentHarness(ENV);
    await openSession(agent);

    const [control] = queryControls;
    const allowed = control.options.allowedTools as string[];
    expect(control.options.permissionMode).toBe('default');
    expect(allowed).toEqual(['Read', 'Glob', 'Grep']);
    for (const tool of ['Bash', 'Edit', 'Write', 'Task']) expect(allowed).not.toContain(tool);
    expect(allowed.some(tool => tool.startsWith('mcp__t__'))).toBe(false);
    await agent.close();
  });

  it('a client that fails the permission request gets the tool denied', async () => {
    let verdict: Message | undefined;
    respond = async function* (_text: string, control: QueryControl) {
      verdict = await control.canUseTool('Bash', { command: 'ls' }, 't11');
      yield resultMessage('s12');
    };
    const agent = new AgentHarness(ENV);
    agent.answer('session/request_permission', () => {
      throw new Error('client error');
    });

    const sessionId = await openSession(agent);
    const turn = await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'run it' }] });
    expectNoError(turn);

    expect(verdict).toMatchObject({ behavior: 'deny' });
    await agent.close();
  });

  it('allow_once lets the tool run with its original input', async () => {
    let verdict: Message | undefined;
    respond = async function* (_text: string, control: QueryControl) {
      verdict = await control.canUseTool('Bash', { command: 'ls' }, 't10');
      yield resultMessage('s6');
    };
    const agent = new AgentHarness(ENV);
    agent.answer('session/request_permission', () => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } }));

    const sessionId = await openSession(agent);
    await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'run it' }] });

    expect(verdict).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    await agent.close();
  });

  it('session/cancel interrupts the running turn once and the prompt ends as cancelled', async () => {
    respond = async function* (_text: string, control: QueryControl) {
      yield assistantText('s7', 'working');
      await control.interrupted;
      yield resultMessage('s7', 'error_during_execution');
    };
    const agent = new AgentHarness(ENV);
    const sessionId = await openSession(agent);

    const pending = agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'long task' }] });
    await agent.waitForUpdate((update) => update.sessionUpdate === 'agent_message_chunk');
    agent.notify('session/cancel', { sessionId });

    const turn = await pending;
    expectNoError(turn);
    expect(turn.result).toEqual({ stopReason: 'cancelled' });
    expect(queryControls[0].interruptCalls).toBe(1);
    await agent.close();
  });

  it('session/set_mode maps onto setPermissionMode and rejects an unknown mode with -32602', async () => {
    respond = async function* () {
      yield resultMessage('s8');
    };
    const agent = new AgentHarness(ENV);
    const sessionId = await openSession(agent);

    const set = await agent.request('session/set_mode', { sessionId, modeId: 'plan' });
    expectNoError(set);
    expect(queryControls[0].modes).toEqual(['plan']);

    const rejected = await agent.request('session/set_mode', { sessionId, modeId: 'yolo' });
    expect(rejected.error.code).toBe(-32602);
    await agent.close();
  });
});

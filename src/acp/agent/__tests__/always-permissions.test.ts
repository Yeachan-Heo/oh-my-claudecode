import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentHarness,
  expectNoError,
  makeQuery,
  type Message,
  type QueryControl,
  queryControls,
  type Responder,
  resultMessage,
  waitFor,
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
  return mkdtempSync(join(tmpdir(), 'omc-acp-always-'));
}

async function openSession(agent: AgentHarness): Promise<string> {
  const created = await agent.request('session/new', { cwd: workdir(), mcpServers: [] });
  expectNoError(created);
  return created.result.sessionId as string;
}

/** Answers each permission request with the next entry, in order. */
function answerInOrder(agent: AgentHarness, results: Message[]): Message[] {
  const requests: Message[] = [];
  agent.answer('session/request_permission', (params) => {
    requests.push(params);
    return results.shift();
  });
  return requests;
}

describe('allow_always and reject_always (E26b-07 step 1)', () => {
  it('allow_always lets the same tool run again in this thread without asking', async () => {
    const verdicts: Message[] = [];
    respond = async function* (_text: string, control: QueryControl) {
      verdicts.push(await control.canUseTool('Read', { file_path: 'a.ts' }, 't1'));
      verdicts.push(await control.canUseTool('Read', { file_path: 'b.ts' }, 't2'));
      yield resultMessage('s1');
    };
    const agent = new AgentHarness(ENV);
    const requests = answerInOrder(agent, [{ outcome: { outcome: 'selected', optionId: 'allow_always' } }]);

    const sessionId = await openSession(agent);
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'read two' }] }));

    expect(requests).toHaveLength(1);
    expect(requests[0].options.map((option: Message) => option.kind)).toEqual([
      'allow_once',
      'reject_once',
      'allow_always',
      'reject_always',
    ]);
    expect(requests[0].options.map((option: Message) => option.name)).toEqual([
      'Allow once',
      'Reject once',
      'Always allow Read in this thread',
      'Always reject Read in this thread',
    ]);
    expect(verdicts).toEqual([
      { behavior: 'allow', updatedInput: { file_path: 'a.ts' } },
      { behavior: 'allow', updatedInput: { file_path: 'b.ts' } },
    ]);
    await agent.close();
  });

  it('a new thread asks the client again for the same tool', async () => {
    const verdicts: Message[] = [];
    respond = async function* (_text: string, control: QueryControl) {
      verdicts.push(await control.canUseTool('Read', { file_path: 'a.ts' }, `t${verdicts.length}`));
      yield resultMessage('s2');
    };
    const agent = new AgentHarness(ENV);
    const requests = answerInOrder(agent, [
      { outcome: { outcome: 'selected', optionId: 'allow_always' } },
      { outcome: { outcome: 'selected', optionId: 'reject_once' } },
    ]);

    const first = await openSession(agent);
    expectNoError(await agent.request('session/prompt', { sessionId: first, prompt: [{ type: 'text', text: 'one' }] }));
    const second = await openSession(agent);
    expectNoError(await agent.request('session/prompt', { sessionId: second, prompt: [{ type: 'text', text: 'two' }] }));

    expect(requests).toHaveLength(2);
    expect(requests[1].sessionId).toBe(second);
    expect(verdicts[1]).toMatchObject({ behavior: 'deny' });
    await agent.close();
  });

  it('reject_always denies later calls of the tool in this thread without asking', async () => {
    const verdicts: Message[] = [];
    respond = async function* (_text: string, control: QueryControl) {
      verdicts.push(await control.canUseTool('Bash', { command: 'ls' }, 't1'));
      verdicts.push(await control.canUseTool('Bash', { command: 'pwd' }, 't2'));
      yield resultMessage('s3');
    };
    const agent = new AgentHarness(ENV);
    const requests = answerInOrder(agent, [{ outcome: { outcome: 'selected', optionId: 'reject_always' } }]);

    const sessionId = await openSession(agent);
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'run' }] }));

    expect(requests).toHaveLength(1);
    expect(verdicts.map((verdict) => verdict.behavior)).toEqual(['deny', 'deny']);
    await agent.close();
  });

  it('a cancelled answer denies the tool and is not remembered', async () => {
    const verdicts: Message[] = [];
    respond = async function* (_text: string, control: QueryControl) {
      verdicts.push(await control.canUseTool('Edit', { file_path: 'a.ts' }, 't1'));
      verdicts.push(await control.canUseTool('Edit', { file_path: 'a.ts' }, 't2'));
      yield resultMessage('s4');
    };
    const agent = new AgentHarness(ENV);
    const requests = answerInOrder(agent, [
      { outcome: { outcome: 'cancelled' } },
      { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    ]);

    const sessionId = await openSession(agent);
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'edit' }] }));

    expect(requests).toHaveLength(2);
    expect(verdicts.map((verdict) => verdict.behavior)).toEqual(['deny', 'allow']);
    await agent.close();
  });

  it('closing the connection while the client decides denies the tool', async () => {
    let verdict: Message | undefined;
    respond = async function* (_text: string, control: QueryControl) {
      verdict = await control.canUseTool('Bash', { command: 'ls' }, 't9');
      yield resultMessage('s5');
    };
    const agent = new AgentHarness(ENV);
    const sessionId = await openSession(agent);

    // No answer is registered, so the request stays pending until the connection closes.
    agent.send({ id: 77, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'run' }] } });
    await waitFor(() => agent.messages.find((m) => m.method === 'session/request_permission'), 'permission request');
    await agent.close();

    await waitFor(() => verdict, 'verdict');
    expect(verdict).toMatchObject({ behavior: 'deny' });
  });
});

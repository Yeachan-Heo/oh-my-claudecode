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
  return mkdtempSync(join(tmpdir(), 'omc-acp-threads-'));
}

async function openSession(agent: AgentHarness, cwd: string): Promise<string> {
  const created = await agent.request('session/new', { cwd, mcpServers: [] });
  expectNoError(created);
  return created.result.sessionId as string;
}

function lastControl(): (typeof queryControls)[number] {
  const control = queryControls[queryControls.length - 1];
  if (control === undefined) throw new Error('no query was created');
  return control;
}

describe('session/list, close, resume and fork (E26b-07 step 2)', () => {
  it('session/list returns the sessions saved for the working directory', async () => {
    respond = async function* () {
      yield resultMessage('s1');
    };
    const agent = new AgentHarness(ENV);
    const cwd = workdir();
    const first = await openSession(agent, cwd);
    const second = await openSession(agent, cwd);

    const listed = await agent.request('session/list', { cwd });
    expectNoError(listed);
    const ids = (listed.result.sessions as Message[]).map((session) => session.sessionId);
    expect([...ids].sort()).toEqual([first, second].sort());
    expect((listed.result.sessions as Message[])[0].cwd).toBe(cwd);
    await agent.close();
  });

  it('session/close ends the live session: a prompt after it fails with -32602', async () => {
    respond = async function* () {
      yield resultMessage('s2');
    };
    const agent = new AgentHarness(ENV);
    const sessionId = await openSession(agent, workdir());

    expectNoError(await agent.request('session/close', { sessionId }));
    const after = await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    expect(after.error.code).toBe(-32602);
    await agent.close();
  });

  it('session/resume continues the saved Claude session and replays no history', async () => {
    respond = async function* () {
      yield resultMessage('s3');
    };
    const agent = new AgentHarness(ENV);
    const cwd = workdir();
    const sessionId = await openSession(agent, cwd);
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] }));
    expectNoError(await agent.request('session/close', { sessionId }));
    const updatesBefore = agent.updates().length;

    const resumed = await agent.request('session/resume', { sessionId, cwd, mcpServers: [] });
    expectNoError(resumed);
    expect(resumed.result).toEqual({});
    expect(lastControl().options.resume).toBe('s3');
    expect(lastControl().options.forkSession).toBeUndefined();
    expect(agent.updates()).toHaveLength(updatesBefore);

    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'again' }] }));
    await agent.close();
  });

  it('session/fork starts a new session from the saved Claude session with forkSession', async () => {
    respond = async function* () {
      yield resultMessage('s4');
    };
    const agent = new AgentHarness(ENV);
    const cwd = workdir();
    const sessionId = await openSession(agent, cwd);
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] }));

    const forked = await agent.request('session/fork', { sessionId, cwd, mcpServers: [] });
    expectNoError(forked);
    const forkedId = forked.result.sessionId as string;
    expect(forkedId).not.toBe(sessionId);
    expect(lastControl().options.resume).toBe('s4');
    expect(lastControl().options.forkSession).toBe(true);

    expectNoError(await agent.request('session/prompt', { sessionId: forkedId, prompt: [{ type: 'text', text: 'next' }] }));
    await agent.close();
  });

  it('session/fork of a session that never ran is refused with -32602', async () => {
    respond = async function* () {
      yield resultMessage('s5');
    };
    const agent = new AgentHarness(ENV);
    const cwd = workdir();
    const sessionId = await openSession(agent, cwd);

    const forked = await agent.request('session/fork', { sessionId, cwd, mcpServers: [] });
    expect(forked.error.code).toBe(-32602);
    await agent.close();
  });
});

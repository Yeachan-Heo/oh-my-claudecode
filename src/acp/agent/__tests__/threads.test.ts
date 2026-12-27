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
  waitFor,
} from './helpers/agent-harness.js';
import { findAgentSession } from '../sessions.js';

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
  it('session/list returns the sessions with a Claude session, most recently updated first', async () => {
    respond = async function* () {
      yield resultMessage('s1');
    };
    const agent = new AgentHarness(ENV);
    const cwd = workdir();
    const first = await openSession(agent, cwd);
    const second = await openSession(agent, cwd);
    const unused = await openSession(agent, cwd);

    expectNoError(await agent.request('session/prompt', { sessionId: second, prompt: [{ type: 'text', text: 'two' }] }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expectNoError(await agent.request('session/prompt', { sessionId: first, prompt: [{ type: 'text', text: 'one' }] }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expectNoError(await agent.request('session/prompt', { sessionId: second, prompt: [{ type: 'text', text: 'again' }] }));

    expect(findAgentSession(cwd, second)?.sdkSessionId).toBe('s1');
    expect(findAgentSession(cwd, first)?.sdkSessionId).toBe('s1');
    const listed = await agent.request('session/list', { cwd });
    expectNoError(listed);
    const sessions = listed.result.sessions as Message[];
    expect(sessions.map((session) => session.sessionId)).toEqual([second, first]);
    expect(sessions.map((session) => session.sessionId)).not.toContain(unused);
    expect(sessions[0].cwd).toBe(cwd);
    await agent.close();
  });

  it('session/list refuses a relative cwd and lists nothing for a directory without sessions', async () => {
    const agent = new AgentHarness(ENV);

    const relative = await agent.request('session/list', { cwd: 'relative/dir' });
    expect(relative.error.code).toBe(-32602);
    const other = await agent.request('session/list', { cwd: workdir() });
    expectNoError(other);
    expect(other.result.sessions).toEqual([]);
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
    expect(resumed.result.modes.currentModeId).toBe('default');
    expect(resumed.result.modes.availableModes.map((mode: { id: string }) => mode.id)).toEqual(['default', 'acceptEdits', 'plan']);
    expect(lastControl().options.resume).toBe('s3');
    expect(lastControl().options.forkSession).toBeUndefined();
    expect(agent.updates()).toHaveLength(updatesBefore);

    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'again' }] }));
    await agent.close();
  });

  it('session/resume refuses an unknown id and a working directory other than the saved one', async () => {
    respond = async function* () {
      yield resultMessage('s6');
    };
    const agent = new AgentHarness(ENV);
    const cwd = workdir();
    const sessionId = await openSession(agent, cwd);
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] }));
    expectNoError(await agent.request('session/close', { sessionId }));

    const unknown = await agent.request('session/resume', { sessionId: 'no-such-session', cwd, mcpServers: [] });
    expect(unknown.error.code).toBe(-32602);
    const otherDirectory = await agent.request('session/resume', { sessionId, cwd: workdir(), mcpServers: [] });
    expect(otherDirectory.error.code).toBe(-32602);
    await agent.close();
  });

  it('session/resume of a live session interrupts its running turn before the new conversation starts', async () => {
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    respond = async function* (text, control) {
      if (text === 'slow') {
        started();
        await control.interrupted;
      }
      yield resultMessage('s8');
    };
    const agent = new AgentHarness(ENV);
    const cwd = workdir();
    const sessionId = await openSession(agent, cwd);
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] }));
    const pending = agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'slow' }] });
    await running;

    expectNoError(await agent.request('session/resume', { sessionId, cwd, mcpServers: [] }));
    expect((await pending).result.stopReason).toBe('cancelled');
    expect(queryControls[0].interruptCalls).toBe(1);
    await agent.close();
  });

  it('session/close during a running prompt ends that prompt as cancelled', async () => {
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    respond = async function* (_text, control) {
      started();
      await control.interrupted;
      yield resultMessage('s10');
    };
    const agent = new AgentHarness(ENV);
    const sessionId = await openSession(agent, workdir());
    const pending = agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'long' }] });
    await running;

    expectNoError(await agent.request('session/close', { sessionId }));
    expect((await pending).result.stopReason).toBe('cancelled');
    await agent.close();
  });

  it('session/close ends the prompt input even when the cancel of the running turn fails', async () => {
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    respond = async function* (_text, control) {
      started();
      await control.interrupted;
      yield resultMessage('s11');
    };
    const agent = new AgentHarness(ENV);
    const sessionId = await openSession(agent, workdir());
    agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'long' }] }).catch(() => undefined);
    await running;
    const control = queryControls[queryControls.length - 1];
    control.interruptError = new Error('the SDK process is gone');

    const closed = await agent.request('session/close', { sessionId });
    expect(closed.error).toBeDefined();
    await waitFor(() => (control.inputClosed ? true : undefined), 'the prompt input to close');
    await agent.close();
  });

  it('session/fork leaves the original record as it was', async () => {
    respond = async function* () {
      yield resultMessage('s12');
    };
    const agent = new AgentHarness(ENV);
    const cwd = workdir();
    const sessionId = await openSession(agent, cwd);
    expectNoError(await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] }));
    const before = findAgentSession(cwd, sessionId);

    expectNoError(await agent.request('session/fork', { sessionId, cwd, mcpServers: [] }));
    expect(findAgentSession(cwd, sessionId)).toEqual(before);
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
    expect(forked.result.modes.currentModeId).toBe('default');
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

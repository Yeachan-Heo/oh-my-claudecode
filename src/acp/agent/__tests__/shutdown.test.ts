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

/** "slow" runs until interrupted, like a turn the editor leaves behind when it closes. */
const respond: Responder = async function* (text: string, control: QueryControl) {
  if (text === 'slow') {
    yield assistantText('s', 'working');
    await control.interrupted;
    yield resultMessage('s', 'error_during_execution');
    return;
  }
  yield resultMessage('s');
};

beforeEach(() => {
  queryControls.length = 0;
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, respond)) as typeof query);
});

describe('editor disconnect (06.4)', () => {
  it('interrupts a running turn when the editor closes its input', async () => {
    const agent = new AgentHarness(ENV);
    const created = await agent.request('session/new', { cwd: mkdtempSync(join(tmpdir(), 'omc-acp-close-')), mcpServers: [] });
    expectNoError(created);
    const sessionId = created.result.sessionId as string;
    agent.send({ id: 900, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'slow' }] } });
    await agent.waitForUpdate((update) => update.sessionUpdate === 'agent_message_chunk');

    await agent.close();
    expect(queryControls[0].interruptCalls).toBe(1);
  });
});

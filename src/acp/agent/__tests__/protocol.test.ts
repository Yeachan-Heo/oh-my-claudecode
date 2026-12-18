import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAcpAgentCommand } from '../command.js';
import { acpAgentStatus } from '../status.js';
import { ACP_MESSAGE_TOO_LARGE } from '../../jsonrpc.js';
import { AgentHarness, waitFor } from './helpers/agent-harness.js';

const ENV = { OMC_ACP_AGENT: '1' };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('omc acp agent: framing and initialize (06.1)', () => {
  it('--status --json prints the envelope with the real support values', async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      logged.push(String(line));
    });

    await runAcpAgentCommand({ status: true, json: true }, { env: ENV });

    const envelope = JSON.parse(logged.join('\n')) as Record<string, unknown>;
    expect(envelope).toMatchObject({
      schema_version: '1.0',
      kind: 'acp',
      supported: true,
      protocol: { json_rpc: true, serve_starts_daemon: false },
    });
    expect(acpAgentStatus(ENV)).toMatchObject({ kind: 'acp', supported: true });
  });

  it('answers initialize with protocolVersion 1 and no loadSession capability', async () => {
    const agent = new AgentHarness(ENV);
    agent.send({ id: 1, method: 'initialize', params: { protocolVersion: 1 } });

    const response = await waitForId(agent, 1);
    expect(response.result.protocolVersion).toBe(1);
    expect(response.result.agentCapabilities?.loadSession).toBeFalsy();

    await agent.close();
  });

  it('answers an unknown method with -32601', async () => {
    const agent = new AgentHarness(ENV);
    agent.send({ id: 2, method: 'session/unknown', params: {} });

    const response = await waitForId(agent, 2);
    expect(response.error.code).toBe(-32601);

    await agent.close();
  });

  it('fails with ACP_MESSAGE_TOO_LARGE for a line over OMC_ACP_MAX_MESSAGE_BYTES', async () => {
    const agent = new AgentHarness({ ...ENV, OMC_ACP_MAX_MESSAGE_BYTES: '64' });
    agent.input.write(`{"jsonrpc":"2.0","id":3,"method":"initialize","params":{"pad":"${'x'.repeat(200)}"}}\n`);

    await expect(agent.done).rejects.toMatchObject({ code: ACP_MESSAGE_TOO_LARGE });
  });
});

function waitForId(agent: AgentHarness, id: number): Promise<Record<string, any>> {
  return waitFor(() => agent.messages.find((m) => m.id === id && ('result' in m || 'error' in m)), `response ${id}`);
}

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readKeychainCredentials } from '../../../hud/usage-api.js';
import { runAcpAgentCommand } from '../command.js';
import { acpAgentChecks, acpAgentStatus } from '../status.js';
import { ACP_MESSAGE_TOO_LARGE } from '../../jsonrpc.js';
import { AgentHarness, waitFor } from './helpers/agent-harness.js';

vi.mock('../../../hud/usage-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hud/usage-api.js')>()),
  readKeychainCredentials: vi.fn(() => ({ status: 'missing' })),
}));

const ENV = { OMC_ACP_AGENT: '1' };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
      protocol: { json_rpc: true },
    });
    expect(acpAgentStatus(ENV)).toMatchObject({ kind: 'acp', supported: true });
  });

  it('answers initialize with protocolVersion 1 and declares loadSession', async () => {
    const agent = new AgentHarness(ENV);
    agent.send({ id: 1, method: 'initialize', params: { protocolVersion: 1 } });

    const response = await waitForId(agent, 1);
    expect(response.result.protocolVersion).toBe(1);
    expect(response.result.agentCapabilities?.loadSession).toBe(true);
    expect(response.result.agentCapabilities?.mcpCapabilities).toEqual({ http: true, sse: true });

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

describe('omc acp agent: login check (06.7)', () => {
  it('counts a macOS Keychain login when there is no API key or credentials file', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'omc-acp-login-')));
    vi.mocked(readKeychainCredentials).mockReturnValue({ status: 'found' } as never);

    const checks = await acpAgentChecks({});
    expect(checks.find((check) => check.name === 'login')).toMatchObject({ ok: true });
  });
});

function waitForId(agent: AgentHarness, id: number): Promise<Record<string, any>> {
  return waitFor(() => agent.messages.find((m) => m.id === id && ('result' in m || 'error' in m)), `response ${id}`);
}

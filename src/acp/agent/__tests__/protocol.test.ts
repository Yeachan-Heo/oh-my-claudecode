import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readKeychainCredentials } from '../../../hud/usage-api.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { runAcpAgentCommand } from '../command.js';
import { acpAgentChecks, acpAgentStatus } from '../status.js';
import { ACP_MESSAGE_TOO_LARGE } from '../../jsonrpc.js';
import { AgentHarness, assistantText, expectNoError, makeQuery, resultMessage, waitFor } from './helpers/agent-harness.js';

vi.mock('../../../hud/usage-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../hud/usage-api.js')>()),
  readKeychainCredentials: vi.fn(() => ({ status: 'missing' })),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

const ENV = { OMC_ACP_AGENT: '1' };

/** Each prompt is one SDK turn that reports the Claude session id sdk-1, which the agent saves with the record. */
const respond = async function* () {
  yield assistantText('sdk-1', 'hi');
  yield resultMessage('sdk-1');
};

beforeEach(() => {
  // A temp cwd has no state of its own; pin the state root so session records never land in the shared home.
  vi.stubEnv('OMC_STATE_DIR', mkdtempSync(join(tmpdir(), 'omc-acp-agent-state-')));
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, respond)) as typeof query);
});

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

  it('refuses to serve the editor unless OMC_ACP_AGENT is 1', async () => {
    await expect(runAcpAgentCommand({}, { env: {} })).rejects.toMatchObject({ code: 'ACP_AGENT_DISABLED' });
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

describe('omc acp agent: session working directory (06.4)', () => {
  it('a session created through a symlink loads under the real path', async () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'omc-acp-real-')));
    const link = join(mkdtempSync(join(tmpdir(), 'omc-acp-link-')), 'project');
    symlinkSync(real, link);

    const first = new AgentHarness(ENV);
    const created = await first.request('session/new', { cwd: link, mcpServers: [] });
    expectNoError(created);
    const sessionId = created.result.sessionId as string;
    expectNoError(await first.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] }));
    await first.close();

    const restarted = new AgentHarness(ENV);
    const loaded = await restarted.request('session/load', { sessionId, cwd: real, mcpServers: [] });
    expectNoError(loaded);
    await restarted.close();
  });

  it('a session store copied into another directory does not load its session there', async () => {
    const owner = realpathSync(mkdtempSync(join(tmpdir(), 'omc-acp-owner-')));
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'omc-acp-other-')));

    const first = new AgentHarness(ENV);
    const created = await first.request('session/new', { cwd: owner, mcpServers: [] });
    expectNoError(created);
    const sessionId = created.result.sessionId as string;
    expectNoError(await first.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] }));
    await first.close();

    const store = join(getOmcRoot(owner), 'state', 'acp', 'agent-sessions.json');
    const otherStore = join(getOmcRoot(other), 'state', 'acp', 'agent-sessions.json');
    mkdirSync(dirname(otherStore), { recursive: true });
    copyFileSync(store, otherStore);

    const restarted = new AgentHarness(ENV);
    const loaded = await restarted.request('session/load', { sessionId, cwd: other, mcpServers: [] });
    expect(loaded.error).toMatchObject({ code: -32602, message: 'the session was saved for another working directory' });
    await restarted.close();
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

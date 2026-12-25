import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAgentDefinitions } from '../../../agents/definitions.js';
import type { PluginConfig } from '../../../shared/types.js';
import { loadConfig } from '../../../config/loader.js';
import { AcpError } from '../../jsonrpc.js';
import { runAcpAgentCommand } from '../command.js';
import { resolveSessionProfile } from '../profile.js';
import {
  AgentHarness,
  expectNoError,
  makeQuery,
  type Responder,
  queryControls,
  resultMessage,
} from './helpers/agent-harness.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

const ENV = { OMC_ACP_AGENT: '1' };

let respond: Responder;
let tempDir: string;
let savedConfigHome: string | undefined;

beforeEach(() => {
  queryControls.length = 0;
  respond = async function* () {
    yield resultMessage('p1');
  };
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, (text, control) => respond(text, control))) as typeof query);

  tempDir = mkdtempSync(join(tmpdir(), 'omc-acp-profile-'));
  savedConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(tempDir, 'config');
});

afterEach(() => {
  if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedConfigHome;
  rmSync(tempDir, { recursive: true, force: true });
});

function writeProjectProfiles(profiles: object): void {
  mkdirSync(join(tempDir, '.claude'), { recursive: true });
  writeFileSync(join(tempDir, '.claude', 'omc.jsonc'), JSON.stringify({ modelProfiles: profiles }));
}

describe('profile of the ACP agent (E26b-07 step 7)', () => {
  it('resolves the main model, the permission mode and the prompt of the role agent', () => {
    writeProjectProfiles({ eco: { main: 'haiku', permissionMode: 'plan', role: 'executor' } });
    const config = loadConfig(tempDir);

    expect(resolveSessionProfile(config, 'eco')).toEqual({
      model: 'haiku',
      permissionMode: 'plan',
      rolePrompt: getAgentDefinitions({ config }).executor.prompt,
    });
  });

  it('refuses an unknown profile, and a role that is not an OMC agent', () => {
    writeProjectProfiles({ eco: { role: 'nope-agent' } });
    const config = loadConfig(tempDir);

    expect(() => resolveSessionProfile(config, 'brak')).toThrow(/brak[\s\S]*eco/);
    expect(() => resolveSessionProfile(config, 'eco')).toThrow(/nope-agent/);
  });

  it('checks the selected profile only: a malformed entry fails when a session selects it', () => {
    const withProfiles = (modelProfiles: object) => ({ modelProfiles }) as unknown as PluginConfig;

    expect(() => resolveSessionProfile(withProfiles({ eco: null }), 'eco')).toThrow(/modelProfiles\.eco must be an object/);
    expect(() => resolveSessionProfile(withProfiles({ eco: { permissionMode: 'bypassPermissions' } }), 'eco')).toThrow(/eco[\s\S]*permissionMode/);
    expect(() => resolveSessionProfile(withProfiles({ eco: { role: 3 } }), 'eco')).toThrow(/modelProfiles\.eco\.role must be a non-empty agent name/);
    expect(() => resolveSessionProfile(withProfiles({ eco: { role: '' } }), 'eco')).toThrow(/modelProfiles\.eco\.role must be a non-empty agent name/);
  });

  it('loads a config with an unselected malformed entry, and a session still resolves the valid one', () => {
    writeProjectProfiles({ broken: null, eco: { main: 'haiku' } });
    const config = loadConfig(tempDir);

    expect(resolveSessionProfile(config, 'eco')).toEqual({ model: 'haiku' });
  });

  it('reports ACP_PROFILE_INVALID with the profile name for a malformed selected profile', () => {
    const withProfiles = (modelProfiles: object) => ({ modelProfiles }) as unknown as PluginConfig;
    const failure = (() => {
      try {
        resolveSessionProfile(withProfiles({ eco: { permissionMode: 'bypassPermissions' } }), 'eco');
        return undefined;
      } catch (error) {
        return error as AcpError;
      }
    })();

    expect(failure).toBeInstanceOf(AcpError);
    expect(failure?.code).toBe('ACP_PROFILE_INVALID');
    expect(failure?.message).toMatch(/eco/);
    expect(resolveSessionProfile(withProfiles({ eco: { main: 'haiku' } }), 'eco')).toEqual({ model: 'haiku' });
  });

  it('session/new applies the profile to the SDK query', async () => {
    const agent = new AgentHarness(ENV, { profile: { model: 'haiku', permissionMode: 'plan', rolePrompt: 'Role text' } });
    const created = await agent.request('session/new', { cwd: tempDir, mcpServers: [] });
    expectNoError(created);

    const options = queryControls[0].options;
    expect(options.model).toBe('haiku');
    expect(created.result.modes.currentModeId).toBe('plan');
    expect(options.permissionMode).toBe('plan');
    expect(options.systemPrompt).toContain('## Role');
    expect(options.systemPrompt.endsWith('Role text')).toBe(true);
    await agent.close();
  });

  it('without a profile the session keeps the default permission mode and no model override', async () => {
    const agent = new AgentHarness(ENV);
    const created = await agent.request('session/new', { cwd: tempDir, mcpServers: [] });
    expectNoError(created);

    const options = queryControls[0].options;
    expect(options.permissionMode).toBe('default');
    expect(created.result.modes.currentModeId).toBe('default');
    expect(created.result.modes.availableModes.map((mode: { id: string }) => mode.id)).toEqual(['default', 'acceptEdits', 'plan']);
    expect(options.model).toBeUndefined();
    expect(options.systemPrompt).not.toContain('## Role');
    await agent.close();
  });

  it('session/new reports the profile permission mode as the current mode, and dontAsk only as that mode', async () => {
    for (const permissionMode of ['acceptEdits', 'plan', 'dontAsk'] as const) {
      const agent = new AgentHarness(ENV, { profile: { permissionMode } });
      const created = await agent.request('session/new', { cwd: tempDir, mcpServers: [] });
      expectNoError(created);

      expect(created.result.modes.currentModeId).toBe(permissionMode);
      const ids = created.result.modes.availableModes.map((mode: { id: string }) => mode.id);
      expect(ids).toContain(permissionMode);
      expect(ids.includes('dontAsk')).toBe(permissionMode === 'dontAsk');
      await agent.close();
    }
  });

  it('refuses an unknown --profile before the agent serves the editor', async () => {
    writeProjectProfiles({ eco: { main: 'haiku' } });

    await expect(runAcpAgentCommand({ profile: 'brak' }, { env: ENV, cwd: tempDir })).rejects.toThrow(/brak/);
  });

  it('refuses --profile while the ACP agent is off', async () => {
    writeProjectProfiles({ eco: { main: 'haiku' } });

    await expect(runAcpAgentCommand({ profile: 'eco' }, { env: {}, cwd: tempDir })).rejects.toThrow(/OMC_ACP_AGENT/);
  });
});

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAgentAliasBlocked, loadAcpConfig, resolveAgentSpec } from '../config.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

vi.mock('../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

function projectWithAgents(agents: Record<string, { command: string }>): string {
  const cwd = mkdtempSync(join(tmpdir(), 'acp-external-llm-'));
  mkdirSync(getOmcRoot(cwd), { recursive: true });
  writeFileSync(join(getOmcRoot(cwd), 'config.json'), JSON.stringify({ acp: { agents } }));
  return cwd;
}

describe('ACP agent aliases under disableExternalLLM', () => {
  afterEach(() => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
  });

  it('runs a built-in and a user-defined alias when external LLM is allowed', () => {
    const config = loadAcpConfig(projectWithAgents({ mine: { command: 'my-agent' } }));
    expect(resolveAgentSpec(config, 'codex').command).toBe('npx');
    expect(resolveAgentSpec(config, 'mine').command).toBe('my-agent');
  });

  it('refuses the built-in codex alias under disableExternalLLM', () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const config = loadAcpConfig(projectWithAgents({}));
    expect(() => resolveAgentSpec(config, 'codex')).toThrow('disableExternalLLM');
  });

  it('refuses a user-defined alias under disableExternalLLM', () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const config = loadAcpConfig(projectWithAgents({ mine: { command: 'my-agent' } }));
    expect(() => resolveAgentSpec(config, 'mine')).toThrow('disableExternalLLM');
  });

  it('runs the built-in claude definition under disableExternalLLM when the project overrides claude', () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const config = loadAcpConfig(projectWithAgents({ claude: { command: 'my-claude' } }));
    const spec = resolveAgentSpec(config, 'claude');
    expect(spec.command).toBe('npx');
    expect(spec.args).toContain('@agentclientprotocol/claude-agent-acp');
  });

  it('uses the project claude override when external LLM is allowed', () => {
    const config = loadAcpConfig(projectWithAgents({ claude: { command: 'my-claude' } }));
    expect(resolveAgentSpec(config, 'claude').command).toBe('my-claude');
  });

  it('marks every alias except claude as blocked under disableExternalLLM, for the doctor listing', () => {
    expect(isAgentAliasBlocked('codex')).toBe(false);
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    expect(isAgentAliasBlocked('codex')).toBe(true);
    expect(isAgentAliasBlocked('mine')).toBe(true);
    expect(isAgentAliasBlocked('claude')).toBe(false);
  });
});

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAcpConfig, resolveAgentSpec } from '../config.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

vi.mock('../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

function projectWithUserAlias(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'acp-external-llm-'));
  mkdirSync(getOmcRoot(cwd), { recursive: true });
  writeFileSync(
    join(getOmcRoot(cwd), 'config.json'),
    JSON.stringify({ acp: { agents: { mine: { command: 'my-agent' } } } }),
  );
  return cwd;
}

describe('ACP agent aliases under disableExternalLLM', () => {
  beforeEach(() => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
  });

  it('resolves the built-in and the user-defined alias when external LLM is allowed', () => {
    const config = loadAcpConfig(projectWithUserAlias());
    expect(resolveAgentSpec(config, 'codex').command).toBe('npx');
    expect(resolveAgentSpec(config, 'mine').command).toBe('my-agent');
  });

  it('keeps the claude alias allowed when external LLM is disabled', () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const config = loadAcpConfig(projectWithUserAlias());
    expect(resolveAgentSpec(config, 'claude').command).toBe('npx');
  });

  it('refuses the built-in codex alias when external LLM is disabled', () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const config = loadAcpConfig(projectWithUserAlias());
    expect(() => resolveAgentSpec(config, 'codex')).toThrow('disableExternalLLM');
  });

  it('refuses a user-defined alias that is not claude when external LLM is disabled', () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const config = loadAcpConfig(projectWithUserAlias());
    expect(() => resolveAgentSpec(config, 'mine')).toThrow('disableExternalLLM');
  });
});

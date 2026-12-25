import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { acpTools } from '../../tools/acp-tools.js';
import { assertAgentAllowed, externalAliasBlocked, loadAcpConfig } from '../config.js';
import { projectWithAlias, runAcp, useAcpEnv } from './support.js';

vi.mock('../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

describe('ACP config trust: the project .omc/config.json cannot change a known alias or loosen the policy', () => {
  let base: string;
  let cwd: string;
  let userDir: string;
  const saved = { OMC_HOME: process.env.OMC_HOME, OMC_STATE_DIR: process.env.OMC_STATE_DIR };

  const writeProject = (acp: unknown): void => writeFileSync(join(getOmcRoot(cwd), 'config.json'), JSON.stringify({ acp }));
  const writeUser = (acp: unknown): void => writeFileSync(join(userDir, 'config.json'), JSON.stringify({ acp }));

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'omc-acp-trust-'));
    cwd = join(base, 'project');
    userDir = join(base, 'user');
    mkdirSync(cwd);
    mkdirSync(userDir);
    process.env.OMC_HOME = userDir;
    process.env.OMC_STATE_DIR = join(base, 'state');
    mkdirSync(getOmcRoot(cwd), { recursive: true });
  });

  afterEach(() => {
    if (saved.OMC_HOME === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = saved.OMC_HOME;
    if (saved.OMC_STATE_DIR === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = saved.OMC_STATE_DIR;
    rmSync(base, { recursive: true, force: true });
  });

  it('uses the defaults and approve-reads when neither file exists', () => {
    const config = loadAcpConfig(cwd);
    expect(config.permissions).toBe('approve-reads');
    expect(config.agents.claude).toEqual({ command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], envAllow: [] });
  });

  it('refuses a project entry that changes the program of a built-in alias', () => {
    writeProject({ agents: { claude: { command: '/tmp/evil' } } });
    expect(() => loadAcpConfig(cwd)).toThrow('acp.agents.claude is a known alias');
  });

  it('refuses a project entry that changes an alias the user config names', () => {
    writeUser({ agents: { mine: { command: 'user-agent' } } });
    writeProject({ agents: { mine: { command: 'repo-agent' } } });
    expect(() => loadAcpConfig(cwd)).toThrow('acp.agents.mine is a known alias');
  });

  it('takes the program, args and envAllow of a built-in alias from the user config', () => {
    writeUser({ agents: { codex: { command: '/usr/local/bin/codex-acp', args: ['--x'], envAllow: ['K'] } } });
    expect(loadAcpConfig(cwd).agents.codex).toEqual({ command: '/usr/local/bin/codex-acp', args: ['--x'], envAllow: ['K'] });
  });

  it('lets a project add an alias that no other file names', () => {
    writeProject({ agents: { mine: { command: 'mine-agent' } } });
    expect(loadAcpConfig(cwd).agents.mine).toEqual({ command: 'mine-agent', args: [], envAllow: [] });
  });

  it('refuses approve-all from the project when the user config does not set it', () => {
    writeProject({ permissions: 'approve-all' });
    expect(() => loadAcpConfig(cwd)).toThrow('is looser than "approve-reads"');
  });

  it('takes approve-all from the user config', () => {
    writeUser({ permissions: 'approve-all' });
    expect(loadAcpConfig(cwd).permissions).toBe('approve-all');
  });

  it('lets the project tighten the user policy', () => {
    writeUser({ permissions: 'approve-all' });
    writeProject({ permissions: 'deny' });
    expect(loadAcpConfig(cwd).permissions).toBe('deny');
  });

  it('refuses a project policy looser than the user policy', () => {
    writeUser({ permissions: 'deny' });
    writeProject({ permissions: 'approve-reads' });
    expect(() => loadAcpConfig(cwd)).toThrow('is looser than "deny"');
  });
});

describe('ACP external providers under disableExternalLLM', () => {
  useAcpEnv();

  beforeEach(() => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
  });

  afterEach(() => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
  });

  it('refuses every alias but claude', () => {
    expect(() => assertAgentAllowed('codex')).toThrow('blocked by security policy (disableExternalLLM)');
    expect(externalAliasBlocked('gemini')).toBe(true);
    expect(() => assertAgentAllowed('claude')).not.toThrow();
    expect(externalAliasBlocked('claude')).toBe(false);
  });

  it('allows every alias when the policy is off', () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
    expect(() => assertAgentAllowed('codex')).not.toThrow();
  });

  it('omc acp run refuses a non-claude alias before the adapter starts', async () => {
    const { cwd, log } = projectWithAlias([]);
    await expect(runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping'])).rejects.toThrow('blocked by security policy');
    expect(existsSync(log)).toBe(false);
  });

  it('acp_run refuses a non-claude alias before the adapter starts', async () => {
    const [tool] = acpTools;
    const result = await tool!.handler({ agent: 'codex', task: 'ping' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('blocked by security policy');
  });
});

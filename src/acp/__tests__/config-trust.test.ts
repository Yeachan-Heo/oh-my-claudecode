import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { acpTools } from '../../tools/acp-tools.js';
import { assertAgentAllowed, externalAliasBlocked, loadAcpConfig, resolveAgentSpec } from '../config.js';
import { probeAdapter } from '../doctor.js';
import { projectWithAlias, runAcp, useAcpEnv } from './support.js';

vi.mock('../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

// No adapter is started: the probe only records which spec it was given.
vi.mock('../doctor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../doctor.js')>();
  return { ...actual, probeAdapter: vi.fn(async () => '1.0.0') };
});

describe('ACP config trust: the project .omc/config.json cannot change a known alias or loosen the policy', () => {
  let base: string;
  let cwd: string;
  let userDir: string;
  const saved = {
    OMC_HOME: process.env.OMC_HOME,
    OMC_STATE_DIR: process.env.OMC_STATE_DIR,
    OMC_TRUST_PROJECT_TOOLS: process.env.OMC_TRUST_PROJECT_TOOLS,
  };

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
    delete process.env.OMC_TRUST_PROJECT_TOOLS;
    mkdirSync(getOmcRoot(cwd), { recursive: true });
  });

  afterEach(() => {
    if (saved.OMC_HOME === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = saved.OMC_HOME;
    if (saved.OMC_STATE_DIR === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = saved.OMC_STATE_DIR;
    if (saved.OMC_TRUST_PROJECT_TOOLS === undefined) delete process.env.OMC_TRUST_PROJECT_TOOLS;
    else process.env.OMC_TRUST_PROJECT_TOOLS = saved.OMC_TRUST_PROJECT_TOOLS;
    rmSync(base, { recursive: true, force: true });
  });

  it('uses the defaults and approve-reads when neither file exists', () => {
    const config = loadAcpConfig(cwd);
    expect(config.permissions).toBe('approve-reads');
    expect(config.agents.claude).toEqual({ command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], envAllow: [], origin: 'default' });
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
    expect(loadAcpConfig(cwd).agents.codex).toEqual({ command: '/usr/local/bin/codex-acp', args: ['--x'], envAllow: ['K'], origin: 'user' });
  });

  it('keeps a project alias out of the config until OMC_TRUST_PROJECT_TOOLS=1', () => {
    writeProject({ agents: { mine: { command: 'mine-agent' } } });
    const config = loadAcpConfig(cwd);
    expect(config.agents.mine).toBeUndefined();
    expect(config.projectAliases).toEqual(['mine']);
    expect(() => resolveAgentSpec(config, 'mine')).toThrow('set OMC_TRUST_PROJECT_TOOLS=1 to run it');
  });

  it('lets a trusted project add an alias that no other file names', () => {
    process.env.OMC_TRUST_PROJECT_TOOLS = '1';
    writeProject({ agents: { mine: { command: 'mine-agent' } } });
    expect(loadAcpConfig(cwd).agents.mine).toEqual({ command: 'mine-agent', args: [], envAllow: [], origin: 'project' });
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

  it('refuses a non-claude alias when the project file of the --cwd directory sets disableExternalLLM', async () => {
    const actual = await vi.importActual<typeof import('../../lib/security-config.js')>('../../lib/security-config.js');
    vi.mocked(isExternalLLMDisabled).mockImplementation(actual.isExternalLLMDisabled);
    const dir = mkdtempSync(join(tmpdir(), 'omc-acp-security-'));
    try {
      mkdirSync(join(dir, '.claude'));
      writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
      expect(() => assertAgentAllowed('codex', dir)).toThrow('blocked by security policy');
      expect(() => assertAgentAllowed('claude', dir)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omc acp run refuses an alias that the --cwd project file blocks, before the adapter starts', async () => {
    const actual = await vi.importActual<typeof import('../../lib/security-config.js')>('../../lib/security-config.js');
    vi.mocked(isExternalLLMDisabled).mockImplementation(actual.isExternalLLMDisabled);
    const { cwd, log } = projectWithAlias([]);
    mkdirSync(join(cwd, '.claude'));
    writeFileSync(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    await expect(runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping'])).rejects.toThrow('blocked by security policy');
    expect(existsSync(log)).toBe(false);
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

describe('ACP config outside git: the user config is not read twice as the project config', () => {
  const saved = { HOME: process.env.HOME, OMC_HOME: process.env.OMC_HOME, OMC_STATE_DIR: process.env.OMC_STATE_DIR };
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'omc-acp-nogit-'));
    // Outside git the OMC root is HOME/.omc, and OMC_HOME points at the same directory: the user config is in the project root.
    process.env.HOME = join(base, 'home');
    process.env.OMC_HOME = join(base, 'home', '.omc');
    delete process.env.OMC_STATE_DIR;
    mkdirSync(process.env.OMC_HOME, { recursive: true });
    writeFileSync(join(process.env.OMC_HOME, 'config.json'), JSON.stringify({ acp: { agents: { mine: { command: 'user-agent' } } } }));
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });

  it('loads a user alias without a conflict when the directory is not a repository', () => {
    const cwd = join(base, 'plain');
    mkdirSync(cwd);
    const config = loadAcpConfig(cwd);
    expect(config.agents.mine).toEqual({ command: 'user-agent', args: [], envAllow: [], origin: 'user' });
    expect(config.projectAliases).toEqual([]);
  });
});

describe('ACP project aliases run only with OMC_TRUST_PROJECT_TOOLS=1', () => {
  useAcpEnv();

  beforeEach(() => {
    // useAcpEnv trusts the project; these tests run without that consent unless they set it.
    delete process.env.OMC_TRUST_PROJECT_TOOLS;
    vi.mocked(probeAdapter).mockClear();
  });

  it('run refuses an untrusted project alias before the adapter starts', async () => {
    const { cwd, log } = projectWithAlias([]);
    await expect(runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping'])).rejects.toThrow('set OMC_TRUST_PROJECT_TOOLS=1 to run it');
    expect(existsSync(log)).toBe(false);
  });

  it('doctor without a name probes no project alias', async () => {
    process.env.OMC_TRUST_PROJECT_TOOLS = '1';
    const { cwd } = projectWithAlias([]);
    await runAcp(['doctor', '--cwd', cwd]);
    expect(vi.mocked(probeAdapter).mock.calls.map(([spec]) => spec.command)).not.toContain(process.execPath);
  });

  it('doctor by name refuses an untrusted project alias', async () => {
    const { cwd } = projectWithAlias([]);
    await expect(runAcp(['doctor', 'stub', '--cwd', cwd])).rejects.toThrow('set OMC_TRUST_PROJECT_TOOLS=1 to run it');
    expect(probeAdapter).not.toHaveBeenCalled();
  });

  it('doctor by name probes a trusted project alias', async () => {
    process.env.OMC_TRUST_PROJECT_TOOLS = '1';
    const { cwd } = projectWithAlias([]);
    await runAcp(['doctor', 'stub', '--cwd', cwd]);
    expect(probeAdapter).toHaveBeenCalledWith(expect.objectContaining({ command: process.execPath }));
  });
});

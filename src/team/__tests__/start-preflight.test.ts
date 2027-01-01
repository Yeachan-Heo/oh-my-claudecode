import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { projectRequirementsNotice } from '../../../scripts/lib/project-requirements.mjs';
import {
  assertNoPreflightProblems,
  formatPreflight,
  localFindings,
  preflightInput,
  preflightWorkers,
  runTeamStartPreflight,
  TeamPreflightError,
  type PreflightFinding,
  type PreflightInput,
  type PreflightWorker,
} from '../start-preflight.js';
import { BUILTIN_EXTERNAL_MODEL_DEFAULTS } from '../../config/models.js';
import { launchSelection, type CliAgentType } from '../model-contract.js';
import { resolveTeamStartupPlan, type StartTeamV2Config, type TeamStartupPlan } from '../runtime-v2.js';
import type { CanonicalTeamRole } from '../../shared/types.js';
import type { CodexModelDiscovery } from '../../lib/codex-model-discovery.js';
import type { AgentCliUpdateState } from '../../features/agent-cli-updates/state.js';

// The Codex question starts the codex app-server; the tests answer it from this stub and count the calls.
const codexAccount = vi.hoisted(() => ({ readCodexAccount: vi.fn() }));
vi.mock('../codex-account-check.js', () => ({ readCodexAccount: codexAccount.readCodexAccount }));

// The push check runs git and gh; the tests answer it from this stub and count the calls.
const pushCheck = vi.hoisted(() => ({ checkPush: vi.fn() }));
vi.mock('../../../scripts/lib/push-check.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../scripts/lib/push-check.mjs')>();
  return { ...actual, checkPush: pushCheck.checkPush };
});

// Guarded claude workers read team.workerAllow from the loaded config; a fixed config keeps the test off the account.
vi.mock('../../config/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/loader.js')>();
  return { ...actual, loadConfig: vi.fn(() => ({ team: {} })) };
});

const made: string[] = [];
function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

const cwd = tempDir('omc-start-preflight-');
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function input(workers: PreflightInput['workers']): PreflightInput {
  return { teamName: 'team', cwd, worktrees: false, workers, missingBinaries: [] };
}

const claudeWorkers: PreflightInput['workers'] = [{ name: 'worker-1', agentType: 'claude' }];

function rootCheck(env: NodeJS.ProcessEnv, workers = claudeWorkers) {
  return localFindings(input(workers), { env, platform: 'linux', uid: 0, agentCliUpdating: false });
}

const SECRET = 'sekret-9d1c';
const claudeWorker: PreflightInput['workers'][number] = { name: 'worker-1', agentType: 'claude' };
const codexWorker: PreflightInput['workers'][number] = { name: 'worker-2', agentType: 'codex' };

/** A project directory holding the given files. Its Claude config dir is `config` inside it. */
function project(files: Record<string, string>): string {
  const dir = tempDir('omc-start-preflight-requires-');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const requiresEnv = (...names: string[]) => JSON.stringify({ requires: { env: names } });

/** Host facts for a check of `dir`: an empty PATH and a Claude config dir with no settings, unless the test adds some. */
function hostEnv(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { CLAUDE_CONFIG_DIR: join(dir, 'config'), PATH: '', ...extra };
}

function requiresCheck(
  dir: string,
  workers: PreflightInput['workers'],
  env: NodeJS.ProcessEnv,
  worktrees = false,
): PreflightFinding[] {
  return localFindings(
    { teamName: 'team', cwd: dir, worktrees, workers, missingBinaries: [] },
    { env, platform: 'linux', uid: 1000, agentCliUpdating: false },
  );
}

function codesOf(findings: PreflightFinding[]): string[] {
  return findings.map((finding) => finding.code);
}

describe('start preflight: requires section', () => {
  it('reports env_missing for a declared variable that no worker gets', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([
      expect.objectContaining({ level: 'problem', code: 'env_missing', message: 'A_KEY is not set.' }),
    ]);
  });

  it('reports env_not_passed with one paste-ready list when the leader sets the variable and the passthrough lacks it', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const env = hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'B' });
    const findings = requiresCheck(dir, [claudeWorker], env);
    expect(findings).toEqual([
      expect.objectContaining({
        level: 'problem',
        code: 'env_not_passed',
        message: 'A_KEY is set here, but these workers do not receive it: worker-1.',
        fix: 'Start with OMC_TEAM_WORKER_ENV_PASSTHROUGH=B,A_KEY.',
      }),
    ]);
    expect(JSON.stringify(findings)).not.toContain(SECRET);
  });

  it('reports nothing when the passthrough names the variable', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'A_KEY' }))).toEqual([]);
  });

  it('advises only the variable names, leaving out a list entry written as NAME=value', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const passthrough = hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'GOOD_NAME,OTHER_NAME=text' });
    expect(requiresCheck(dir, [claudeWorker], passthrough)).toEqual([
      expect.objectContaining({ code: 'env_not_passed', fix: 'Start with OMC_TEAM_WORKER_ENV_PASSTHROUGH=GOOD_NAME,A_KEY.' }),
    ]);
    const container = hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_EXECUTION_BACKEND: 'docker', OMC_TEAM_CONTAINER_ENV: 'GOOD_NAME,OTHER_NAME=text' });
    expect(requiresCheck(dir, [claudeWorker], container)).toEqual([
      expect.objectContaining({ code: 'env_not_passed', fix: 'Start with OMC_TEAM_CONTAINER_ENV=GOOD_NAME,A_KEY.' }),
    ]);
  });

  it('lets a Claude worker get a variable from its settings, and still reports a Codex worker', () => {
    const dir = project({
      '.claude/omc.jsonc': requiresEnv('A_KEY'),
      'config/settings.json': JSON.stringify({ env: { A_KEY: SECRET } }),
    });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { A_KEY: SECRET }))).toEqual([]);
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([]);
    const mixed = requiresCheck(dir, [claudeWorker, codexWorker], hostEnv(dir, { A_KEY: SECRET }));
    expect(codesOf(mixed)).toEqual(['env_not_passed']);
    expect(mixed[0].message).toContain('worker-2');
    expect(mixed[0].message).not.toContain('worker-1');
    expect(codesOf(requiresCheck(dir, [claudeWorker, codexWorker], hostEnv(dir)))).toEqual(['env_missing']);
  });

  it('counts settings.local only when there is no worktree', () => {
    const dir = project({
      '.claude/omc.jsonc': requiresEnv('A_KEY'),
      '.claude/settings.local.json': JSON.stringify({ env: { A_KEY: SECRET } }),
    });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([]);
    expect(codesOf(requiresCheck(dir, [claudeWorker], hostEnv(dir), true))).toEqual(['env_missing']);
  });

  it('warns, and does not block, when a Claude settings file is unreadable and only Claude workers lack the variable', () => {
    for (const broken of ['config/settings.json', '.mcp.json']) {
      const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY'), [broken]: '{ not json' });
      expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([
        expect.objectContaining({
          level: 'warning',
          code: 'env_missing',
          message: 'A_KEY is not set. Claude settings could not be read, so this is not certain.',
        }),
      ]);
    }
  });

  it('reports a problem beside an unreadable settings file when a Codex worker surely lacks the variable', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY'), 'config/settings.json': '{ not json' });
    expect(requiresCheck(dir, [claudeWorker, codexWorker], hostEnv(dir))).toEqual([
      expect.objectContaining({ level: 'problem', code: 'env_missing', message: 'A_KEY is not set.' }),
    ]);
  });

  it('warns about an unreadable omc.jsonc without printing its content, with the text of the notice', () => {
    const dir = project({ '.claude/omc.jsonc': `{"requires": {"env": ["A_KEY"]}, "note": "${SECRET}"` });
    const env = hostEnv(dir);
    const findings = requiresCheck(dir, [claudeWorker], env);
    expect(findings).toEqual([expect.objectContaining({ level: 'warning', code: 'project_config_unreadable' })]);
    expect(`${findings[0].message} ${findings[0].fix}`).toBe(projectRequirementsNotice(dir, env, 'linux'));
    expect(JSON.stringify(findings)).not.toContain(SECRET);
  });

  it('reports a problem for a requires section of the wrong shape, with the text of the notice', () => {
    const dir = project({ '.claude/omc.jsonc': JSON.stringify({ requires: { env: 'A_KEY' } }) });
    const env = hostEnv(dir);
    const findings = requiresCheck(dir, [claudeWorker], env);
    expect(findings).toEqual([expect.objectContaining({ level: 'problem', code: 'requires_invalid' })]);
    expect(`${findings[0].message} ${findings[0].fix}`).toBe(projectRequirementsNotice(dir, env, 'linux'));
  });

  it('checks programs on the host and leaves them out in a container', () => {
    const dir = project({ '.claude/omc.jsonc': JSON.stringify({ requires: { bin: ['ffmpeg'] } }) });
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir))).toEqual([
      expect.objectContaining({ level: 'problem', code: 'bin_missing', message: 'ffmpeg is not on PATH.' }),
    ]);
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { OMC_TEAM_EXECUTION_BACKEND: 'docker' }))).toEqual([]);
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { OMC_TEAM_PREFLIGHT_SKIP: 'bin_missing' }))).toEqual([]);
  });

  it('gives a container worker only the names listed in OMC_TEAM_CONTAINER_ENV', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const container = { OMC_TEAM_EXECUTION_BACKEND: 'docker', A_KEY: SECRET };
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { ...container, OMC_TEAM_CONTAINER_ENV: 'A_KEY' }))).toEqual([]);
    expect(requiresCheck(dir, [claudeWorker], hostEnv(dir, { ...container, OMC_TEAM_CONTAINER_ENV: 'B' }))).toEqual([
      expect.objectContaining({ code: 'env_not_passed', fix: 'Start with OMC_TEAM_CONTAINER_ENV=B,A_KEY.' }),
    ]);
  });

  it('removes a requires finding by its code in OMC_TEAM_PREFLIGHT_SKIP and keeps the root refusal', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const onRoot = (env: NodeJS.ProcessEnv) =>
      localFindings(
        { teamName: 'team', cwd: dir, worktrees: false, workers: [claudeWorker], missingBinaries: [] },
        { env: hostEnv(dir, env), platform: 'linux', uid: 0, agentCliUpdating: false },
      );
    expect(codesOf(onRoot({ OMC_TEAM_PREFLIGHT_SKIP: 'env_missing' }))).toEqual(['claude_root_bypass']);
    // Skipping the root refusal leaves the missing variable blocking the start.
    expect(onRoot({ OMC_TEAM_PREFLIGHT_SKIP: 'claude_root_bypass' })).toEqual([
      expect.objectContaining({ level: 'problem', code: 'env_missing' }),
    ]);
  });

  it('names the requires section once in the formatted check and never prints a value', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('A_KEY') });
    const env = hostEnv(dir, { A_KEY: SECRET, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'B' });
    const findings = requiresCheck(dir, [claudeWorker, codexWorker], env);
    const text = formatPreflight(2, findings, env);
    expect(text.match(/The list is the requires section/g)).toHaveLength(1);
    expect(text).toContain('To skip one check, set OMC_TEAM_PREFLIGHT_SKIP to its code: env_not_passed.');
    expect(text).not.toContain(SECRET);
    expect(JSON.stringify(findings)).not.toContain(SECRET);
  });

  it('does not report a variable the worker gets from its own account, when the leader does not set it', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('CODEX_HOME') });
    const env = hostEnv(dir);
    const account: PreflightInput['workers'][number] = {
      name: 'worker-2',
      agentType: 'codex',
      cliHome: { account: 'work', variable: 'CODEX_HOME', dir: join(dir, 'codex-work') },
    };
    expect(requiresCheck(dir, [account], env)).toEqual([]);
  });

  it('reads the Claude settings of a CLAUDE_CONFIG_DIR written with a leading ~ in the worker home', () => {
    const dir = project({
      '.claude/omc.jsonc': requiresEnv('A_KEY'),
      'home/claude-alt/settings.json': JSON.stringify({ env: { A_KEY: SECRET } }),
    });
    const env = hostEnv(dir, { CLAUDE_CONFIG_DIR: '~/claude-alt', HOME: join(dir, 'home') });
    expect(requiresCheck(dir, [claudeWorker], env)).toEqual([]);
  });

  it('does not ask a container worker to receive PATH or HOME, which its image and the launch set', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('PATH', 'HOME') });
    const env = hostEnv(dir, { OMC_TEAM_EXECUTION_BACKEND: 'docker', PATH: '/usr/bin:/bin', HOME: join(dir, 'home') });
    expect(requiresCheck(dir, [claudeWorker], env)).toEqual([]);
  });

  it('counts SystemRoot as reaching a Windows host worker when the leader sets it', () => {
    const dir = project({ '.claude/omc.jsonc': requiresEnv('SystemRoot') });
    const env = hostEnv(dir, { SystemRoot: 'C:\\Windows' });
    const findings = localFindings(
      { teamName: 'team', cwd: dir, worktrees: false, workers: [claudeWorker], missingBinaries: [] },
      { env, platform: 'win32', uid: 1000 },
    );
    expect(findings).toEqual([]);
  });
});

describe('start preflight: claude as root', () => {
  it('reports one claude_root_bypass for a claude worker on root', () => {
    const findings = rootCheck({});
    expect(findings.map((finding) => finding.code)).toEqual(['claude_root_bypass']);
    expect(findings[0].level).toBe('problem');
  });

  it('reports nothing for the same worker on a regular user', () => {
    expect(localFindings(input(claudeWorkers), { env: {}, platform: 'linux', uid: 1000, agentCliUpdating: false })).toEqual([]);
  });

  it('reports nothing on root when the workers run under the guarded profile', () => {
    expect(rootCheck({ OMC_TEAM_WORKER_PERMISSIONS: 'guarded' })).toEqual([]);
  });

  it('reports nothing on root when the team only has codex workers', () => {
    expect(rootCheck({}, [{ name: 'worker-1', agentType: 'codex' }])).toEqual([]);
  });

  it('reports nothing on root when the sandbox variable reaches the workers', () => {
    expect(rootCheck({ IS_SANDBOX: '1', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'IS_SANDBOX' })).toEqual([]);
  });

  it('gives the passthrough line that names the sandbox variable when it does not reach the workers', () => {
    const findings = rootCheck({ IS_SANDBOX: '1', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'B' });
    expect(findings.map((finding) => finding.code)).toEqual(['claude_root_bypass']);
    expect(findings[0].fix).toContain('OMC_TEAM_WORKER_ENV_PASSTHROUGH=B,IS_SANDBOX');
  });

  it('advises only the variable names of the passthrough list, not NAME=value entries', () => {
    const findings = rootCheck({ IS_SANDBOX: '1', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'GOOD_NAME,OTHER_NAME=text' });
    expect(findings[0].fix).toContain('OMC_TEAM_WORKER_ENV_PASSTHROUGH=GOOD_NAME,IS_SANDBOX.');
    expect(findings[0].fix).not.toContain('text');
    expect(findings[0].fix).not.toContain('OTHER_NAME=');
  });

  it('reports nothing on root when OMC_TEAM_PREFLIGHT_SKIP names the check', () => {
    expect(rootCheck({ OMC_TEAM_PREFLIGHT_SKIP: 'claude_root_bypass' })).toEqual([]);
  });

  it('keeps the refusal and adds preflight_skip_unknown for a code that cannot be skipped', () => {
    const findings = rootCheck({ OMC_TEAM_PREFLIGHT_SKIP: 'nope' });
    expect(findings.map((finding) => finding.code)).toEqual(['claude_root_bypass', 'preflight_skip_unknown']);
    expect(findings[0].level).toBe('problem');
    expect(findings[1].level).toBe('warning');
  });
});

interface LaunchWorker {
  agentType: CliAgentType;
  role?: CanonicalTeamRole;
  model?: string;
  reasoningEffort?: string;
}

/**
 * A plan of the given workers from the real plan resolver. Each assignment then takes the agent, role, model and effort the test
 * names: the routing that would set them is not what these tests check.
 */
function launchPlan(
  dir: string,
  workers: LaunchWorker[],
  workerHosts?: StartTeamV2Config['workerHosts'],
): { config: StartTeamV2Config; plan: TeamStartupPlan } {
  const config: StartTeamV2Config = {
    teamName: 'team',
    workerCount: workers.length,
    agentTypes: workers.map((worker) => worker.agentType),
    tasks: [{ subject: 'Work', description: 'Work.' }],
    cwd: dir,
    ...(workerHosts === undefined ? {} : { workerHosts }),
  };
  const base = resolveTeamStartupPlan(config, {
    pluginConfig: {},
    env: {},
    resolveBinaryPath: (agentType) => `/fake/bin/${agentType}`,
    resolveLeaderBranch: () => 'feature/launch',
  });
  const startupAssignments = new Map(base.startupAssignments);
  base.workerNames.forEach((name, index) => {
    const worker = workers[index]!;
    startupAssignments.set(name, {
      ...base.startupAssignments.get(name)!,
      agentType: worker.agentType,
      role: worker.role,
      model: worker.model,
      reasoningEffort: worker.reasoningEffort,
    });
  });
  return { config, plan: { ...base, startupAssignments } };
}

function launchWorkers(
  dir: string,
  workers: LaunchWorker[],
  env: NodeJS.ProcessEnv,
  workerHosts?: StartTeamV2Config['workerHosts'],
): PreflightWorker[] {
  const { config, plan } = launchPlan(dir, workers, workerHosts);
  return preflightWorkers(config, plan, { env, platform: 'linux', uid: 1000 });
}

describe('start preflight: model and effort of each worker', () => {
  it('gives the model and the role effort a codex worker launches with', () => {
    const dir = project({});
    const env = hostEnv(dir);
    const workers = launchWorkers(dir, [{ agentType: 'codex', role: 'executor', model: 'gpt-5.5', reasoningEffort: 'high' }], env);
    expect(workers).toEqual([
      { name: 'worker-1', agent_type: 'codex', role: 'executor', model: 'gpt-5.5', effort: 'high', effort_source: 'role' },
    ]);
    expect(formatPreflight(1, [], env, workers)).toBe('Team check: 1 worker, ok\n  worker-1: codex executor, model gpt-5.5, effort high');
  });

  it('reports the CLI default for an effort the CLI does not take', () => {
    const dir = project({});
    const env = hostEnv(dir);
    const workers = launchWorkers(dir, [{ agentType: 'gemini', role: 'executor', model: 'gemini-2.5-pro', reasoningEffort: 'high' }], env);
    expect(workers[0]).toMatchObject({ model: 'gemini-2.5-pro', effort: null, effort_source: null });
    expect(formatPreflight(1, [], env, workers)).toContain('  worker-1: gemini executor, model gemini-2.5-pro, effort default of the CLI');
  });

  it('gives CLAUDE_CODE_EFFORT_LEVEL over the role effort, and the model default when no model is set', () => {
    const dir = project({});
    const env = hostEnv(dir, { CLAUDE_CODE_EFFORT_LEVEL: 'low' });
    const workers = launchWorkers(dir, [{ agentType: 'claude', role: 'critic', reasoningEffort: 'high' }], env);
    expect(workers).toEqual([
      { name: 'worker-1', agent_type: 'claude', role: 'critic', model: null, effort: 'low', effort_source: 'CLAUDE_CODE_EFFORT_LEVEL' },
    ]);
    expect(formatPreflight(1, [], env, workers)).toBe(
      'Team check: 1 worker, ok\n  worker-1: claude critic, model default of the CLI, effort low (CLAUDE_CODE_EFFORT_LEVEL)',
    );
  });

  it('lets the Claude settings value win over the value in the leader environment', () => {
    const dir = project({ 'config/settings.json': JSON.stringify({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'max' } }) });
    const env = hostEnv(dir, { CLAUDE_CODE_EFFORT_LEVEL: 'low' });
    expect(launchWorkers(dir, [{ agentType: 'claude', reasoningEffort: 'high' }], env)[0]).toMatchObject({
      effort: 'max',
      effort_source: 'CLAUDE_CODE_EFFORT_LEVEL',
    });
  });

  it('reads auto and unset as no level sent, and an empty variable as not set', () => {
    const dir = project({});
    for (const value of ['auto', 'unset']) {
      const env = hostEnv(dir, { CLAUDE_CODE_EFFORT_LEVEL: value });
      const workers = launchWorkers(dir, [{ agentType: 'claude' }], env);
      expect(workers[0]).toMatchObject({ effort: 'auto', effort_source: 'CLAUDE_CODE_EFFORT_LEVEL' });
      expect(formatPreflight(1, [], env, workers)).toContain('effort API default (CLAUDE_CODE_EFFORT_LEVEL)');
    }
    expect(launchWorkers(dir, [{ agentType: 'claude', reasoningEffort: 'high' }], hostEnv(dir, { CLAUDE_CODE_EFFORT_LEVEL: '' }))[0]).toMatchObject({
      effort: 'high',
      effort_source: 'role',
    });
  });

  it('never prints a CLAUDE_CODE_EFFORT_LEVEL value it does not know', () => {
    const dir = project({});
    const env = hostEnv(dir, { CLAUDE_CODE_EFFORT_LEVEL: SECRET });
    const workers = launchWorkers(dir, [{ agentType: 'claude', reasoningEffort: 'high' }], env);
    expect(workers[0]).toMatchObject({ effort: null, effort_source: 'CLAUDE_CODE_EFFORT_LEVEL' });
    expect(formatPreflight(1, [], env, workers)).toContain('effort unknown value in CLAUDE_CODE_EFFORT_LEVEL');
    expect(formatPreflight(1, [], env, workers)).not.toContain(SECRET);
    expect(JSON.stringify(workers)).not.toContain(SECRET);
  });

  it('prints the check unchanged when no worker list is given', () => {
    const findings: PreflightFinding[] = [
      { level: 'problem', code: 'cli_missing', message: 'codex: not found', fix: 'Install it.' },
      { level: 'warning', code: 'preflight_skip_unknown', message: 'Entry 2 is unknown.', fix: 'Use one of: a.' },
    ];
    expect(formatPreflight(2, findings, {})).toBe(
      'Team check: 2 workers, 1 problem, 1 warning\nproblem: codex: not found\n  fix: Install it.\nwarning: Entry 2 is unknown.\n  fix: Use one of: a.',
    );
    expect(formatPreflight(2, [], {})).toBe('Team check: 2 workers, ok');
  });

  it('puts the worker lines between the header and the problems', () => {
    const findings: PreflightFinding[] = [{ level: 'problem', code: 'cli_missing', message: 'codex: not found', fix: 'Install it.' }];
    const workers: PreflightWorker[] = [
      { name: 'worker-1', agent_type: 'codex', role: 'executor', model: null, effort: null, effort_source: null },
    ];
    expect(formatPreflight(1, findings, {}, workers)).toBe(
      'Team check: 1 worker, 1 problem\n  worker-1: codex executor, model default of the CLI, effort default of the CLI\nproblem: codex: not found\n  fix: Install it.',
    );
  });

  it('carries the worker lines into the error that blocks the start', () => {
    const blocked: PreflightInput = { ...input([codexWorker]), missingBinaries: [{ agentType: 'codex', reason: 'not on PATH.' }] };
    const findings = localFindings(blocked, { env: {}, platform: 'linux', uid: 1000, agentCliUpdating: false });
    const workers: PreflightWorker[] = [
      { name: 'worker-2', agent_type: 'codex', role: 'executor', model: 'gpt-5.5', effort: 'high', effort_source: 'role' },
    ];
    const text = 'Team check: 1 worker, 1 problem\n  worker-2: codex executor, model gpt-5.5, effort high\nproblem: codex: not on PATH.\n  fix: Install Codex CLI: npm install -g @openai/codex';
    expect(() => assertNoPreflightProblems(blocked, findings, {}, workers)).toThrow(TeamPreflightError);
    expect(() => assertNoPreflightProblems(blocked, findings, {}, workers)).toThrow(text);
    expect(() => assertNoPreflightProblems(blocked, findings, {})).toThrow(
      'Team check: 1 worker, 1 problem\nproblem: codex: not on PATH.\n  fix: Install Codex CLI: npm install -g @openai/codex',
    );
  });
});

describe('start preflight: effort of an ACP worker', () => {
  const ENV_NAMES = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;
  const saved: Record<string, string | undefined> = {};
  const acpCodex = (dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv =>
    hostEnv(dir, { OMC_TEAM_ACP: 'codex', OMC_TEAM_WORKER_PERMISSIONS: 'bypass', ...extra });

  beforeEach(() => {
    // The ACP transport reads the user's ACP config from the account's Omc home, so the home is isolated.
    for (const name of ENV_NAMES) saved[name] = process.env[name];
    const root = tempDir('omc-start-preflight-acp-');
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.OMC_HOME = join(root, 'omc-home');
  });

  afterEach(() => {
    for (const name of ENV_NAMES) {
      const value = saved[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('shows no effort for a Codex worker on the built-in model, which the ACP launch does not name', () => {
    const dir = project({});
    const env = acpCodex(dir);
    const workers = launchWorkers(dir, [{ agentType: 'codex', role: 'executor', model: BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel, reasoningEffort: 'high' }], env);
    expect(workers).toEqual([
      { name: 'worker-1', agent_type: 'codex', role: 'executor', model: null, effort: null, effort_source: null },
    ]);
    expect(formatPreflight(1, [], env, workers)).toBe(
      'Team check: 1 worker, ok\n  worker-1: codex executor, model default of the CLI, effort default of the CLI',
    );
  });

  it('shows the model and effort of a Codex worker that names its own model', () => {
    const dir = project({});
    const workers = launchWorkers(dir, [{ agentType: 'codex', role: 'executor', model: 'gpt-5.5', reasoningEffort: 'high' }], acpCodex(dir));
    expect(workers[0]).toMatchObject({ model: 'gpt-5.5', effort: 'high', effort_source: 'role' });
  });

  it('keeps the native launch unchanged: the built-in model and the role effort', () => {
    const dir = project({});
    const workers = launchWorkers(dir, [{ agentType: 'codex', role: 'executor', model: BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel, reasoningEffort: 'high' }], hostEnv(dir));
    expect(workers[0]).toMatchObject({ model: BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel, effort: 'high', effort_source: 'role' });
  });

  it('warns that the effort is not passed to an ACP Codex worker without a model name to carry it', () => {
    const dir = project({});
    const blocked = (worker: PreflightInput['workers'][number]): PreflightInput => ({
      teamName: 'team',
      cwd: dir,
      worktrees: false,
      workers: [worker],
      missingBinaries: [],
    });
    const findings = localFindings(
      blocked({ name: 'worker-1', agentType: 'codex', model: BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel, reasoningEffort: 'high' }),
      { env: acpCodex(dir), platform: 'linux', uid: 1000, agentCliUpdating: false },
    );
    expect(findings).toEqual([
      {
        level: 'warning',
        code: 'acp_effort_not_passed',
        message: 'worker-1: the codex ACP launch passes no effort (high) without a model name to carry it.',
        fix: 'Name a model other than the built-in default for this worker, or leave codex out of OMC_TEAM_ACP to pass the effort.',
      },
    ]);
    expect(() => assertNoPreflightProblems(blocked(codexWorker), findings, {})).not.toThrow();
  });

  it('warns nothing for an ACP Codex worker that names a model, or for a native Codex worker', () => {
    const dir = project({});
    const withModel = localFindings(
      { teamName: 'team', cwd: dir, worktrees: false, workers: [{ name: 'worker-1', agentType: 'codex', model: 'gpt-5.5', reasoningEffort: 'high' }], missingBinaries: [] },
      { env: acpCodex(dir), platform: 'linux', uid: 1000, agentCliUpdating: false },
    );
    expect(withModel).toEqual([]);
    const native = localFindings(
      { teamName: 'team', cwd: dir, worktrees: false, workers: [{ name: 'worker-1', agentType: 'codex', reasoningEffort: 'high' }], missingBinaries: [] },
      { env: hostEnv(dir), platform: 'linux', uid: 1000, agentCliUpdating: false },
    );
    expect(native).toEqual([]);
  });
});

describe('start preflight: effort of a Claude worker by backend', () => {
  const highRole: LaunchWorker[] = [{ agentType: 'claude', role: 'critic', reasoningEffort: 'high' }];

  it('gives a container worker the role effort when the leader shell level is not named in OMC_TEAM_CONTAINER_ENV', () => {
    const dir = project({});
    const env = hostEnv(dir, { OMC_TEAM_EXECUTION_BACKEND: 'docker', CLAUDE_CODE_EFFORT_LEVEL: 'low' });
    const workers = launchWorkers(dir, highRole, env);
    expect(workers[0]).toMatchObject({ effort: 'high', effort_source: 'role' });
    expect(formatPreflight(1, [], env, workers)).toBe(
      'Team check: 1 worker, ok\n  worker-1: claude critic, model default of the CLI, effort high',
    );
  });

  it('gives a container worker the leader shell level when OMC_TEAM_CONTAINER_ENV names it', () => {
    const dir = project({});
    const env = hostEnv(dir, {
      OMC_TEAM_EXECUTION_BACKEND: 'docker',
      CLAUDE_CODE_EFFORT_LEVEL: 'low',
      OMC_TEAM_CONTAINER_ENV: 'OTHER_NAME,CLAUDE_CODE_EFFORT_LEVEL',
    });
    expect(launchWorkers(dir, highRole, env)[0]).toMatchObject({ effort: 'low', effort_source: 'CLAUDE_CODE_EFFORT_LEVEL' });
  });

  it('does not give a container worker the user Claude settings level, which does not reach the container', () => {
    const dir = project({ 'config/settings.json': JSON.stringify({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'max' } }) });
    const env = hostEnv(dir, { OMC_TEAM_EXECUTION_BACKEND: 'docker' });
    expect(launchWorkers(dir, highRole, env)[0]).toMatchObject({ effort: 'high', effort_source: 'role' });
  });

  it('reports an unknown effort for a Claude worker under an invalid backend, without throwing', () => {
    const dir = project({});
    const env = hostEnv(dir, { OMC_TEAM_EXECUTION_BACKEND: 'kubernetes', CLAUDE_CODE_EFFORT_LEVEL: 'low' });
    const workers = launchWorkers(dir, [...highRole, { agentType: 'codex', role: 'executor', model: 'gpt-5.5', reasoningEffort: 'high' }], env);
    expect(workers).toMatchObject([
      { agent_type: 'claude', effort: null, effort_source: 'unknown' },
      { agent_type: 'codex', effort: 'high', effort_source: 'role' },
    ]);
    expect(formatPreflight(2, [], env, workers)).toContain('  worker-1: claude critic, model default of the CLI, effort unknown, because OMC_TEAM_EXECUTION_BACKEND is invalid');
    expect(JSON.stringify(workers)).not.toContain('low');
  });
});

describe('start preflight: remote workers', () => {
  // The plan resolver checks the host against the user registry under OMC_HOME, so the tests name one host there.
  let omcHome: string;
  beforeEach(() => {
    omcHome = tempDir('omc-start-preflight-home-');
    writeFileSync(join(omcHome, 'ssh-hosts.json'), JSON.stringify([{ name: 'build', host: 'build.example.com', root: '/srv/app' }]));
    vi.stubEnv('OMC_HOME', omcHome);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('leaves the remote worker out of the local input, and gives an all-remote team an empty input', () => {
    const dir = project({});
    const mixed = launchPlan(dir, [
      { agentType: 'claude', role: 'executor' },
      { agentType: 'codex', role: 'executor', model: 'gpt-5.5', reasoningEffort: 'high' },
    ], [undefined, { name: 'build', workspace: '/srv/app' }]);
    expect(preflightInput(mixed.plan).workers.map((worker) => worker.name)).toEqual(['worker-1']);

    const allRemote = launchPlan(dir, [{ agentType: 'codex', role: 'executor' }], [{ name: 'build', workspace: '/srv/app' }]);
    expect(preflightInput(allRemote.plan).workers).toEqual([]);
  });

  it('checks the requires bin list on this host only when a local worker runs here', () => {
    const dir = project({ '.claude/omc.jsonc': JSON.stringify({ requires: { bin: ['ffmpeg'] } }) });
    const env = hostEnv(dir);
    const host = { env, platform: 'linux' as const, uid: 1000, agentCliUpdating: false };
    const allRemote = launchPlan(dir, [{ agentType: 'codex', role: 'executor' }], [{ name: 'build', workspace: '/srv/app' }]);
    expect(localFindings(preflightInput(allRemote.plan), host)).toEqual([]);

    const mixed = launchPlan(
      dir,
      [
        { agentType: 'claude', role: 'executor' },
        { agentType: 'codex', role: 'executor' },
      ],
      [undefined, { name: 'build', workspace: '/srv/app' }],
    );
    expect(localFindings(preflightInput(mixed.plan), host)).toEqual([
      expect.objectContaining({ level: 'problem', code: 'bin_missing', message: 'ffmpeg is not on PATH.' }),
    ]);
  });

  it('lists every worker, the remote one with its host, and counts all of them in the header', () => {
    const dir = project({});
    const env = hostEnv(dir);
    const { config, plan } = launchPlan(dir, [
      { agentType: 'claude', role: 'executor' },
      { agentType: 'codex', role: 'executor', model: 'gpt-5.5', reasoningEffort: 'high' },
    ], [undefined, { name: 'build', workspace: '/srv/app' }]);
    const workers = preflightWorkers(config, plan, { env, platform: 'linux', uid: 1000 });
    expect(workers).toHaveLength(2);
    expect(workers[0]).not.toHaveProperty('host');
    expect(workers[1]).toEqual({
      name: 'worker-2',
      agent_type: 'codex',
      role: 'executor',
      model: 'gpt-5.5',
      effort: 'high',
      effort_source: 'role',
      host: 'build',
    });
    expect(formatPreflight(1, [], env, workers)).toBe(
      'Team check: 2 workers, ok\n  worker-1: claude executor, model default of the CLI, effort default of the CLI\n  worker-2: codex executor @build, model gpt-5.5, effort high',
    );
  });

  it('gives a remote Claude worker its role effort, and not the leader level or the Claude settings level', () => {
    const dir = project({ 'config/settings.json': JSON.stringify({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'max' } }) });
    const env = hostEnv(dir, { CLAUDE_CODE_EFFORT_LEVEL: 'low' });
    const remote = launchWorkers(dir, [{ agentType: 'claude', role: 'critic', reasoningEffort: 'high' }], env, [{ name: 'build' }]);
    expect(remote[0]).toMatchObject({ effort: 'high', effort_source: 'role', host: 'build' });
    // The same worker on this host still takes the leader level.
    expect(launchWorkers(dir, [{ agentType: 'claude', role: 'critic', reasoningEffort: 'high' }], env)[0]).toMatchObject({
      effort: 'max',
      effort_source: 'CLAUDE_CODE_EFFORT_LEVEL',
    });
  });

  it('gives a remote worker no effort when its role passes none', () => {
    const dir = project({});
    const env = hostEnv(dir, { CLAUDE_CODE_EFFORT_LEVEL: 'low' });
    expect(launchWorkers(dir, [{ agentType: 'claude', role: 'critic' }], env, [{ name: 'build' }])[0]).toMatchObject({
      effort: null,
      effort_source: null,
      host: 'build',
    });
  });

  it('does not ask the Codex account for a remote Codex worker', async () => {
    codexAccount.readCodexAccount.mockReset();
    const dir = project({});
    const { config, plan } = launchPlan(dir, [{ agentType: 'codex', role: 'executor', model: 'gpt-9', reasoningEffort: 'high' }], [{ name: 'build' }]);
    const selections = preflightWorkers(config, plan, { env: {}, platform: 'linux', uid: 1000 });
    const { findings } = await runTeamStartPreflight(
      preflightInput(plan),
      { env: { PATH: '', OMC_CODEX_DISCOVERY: '1' }, platform: 'linux', uid: 1000, agentCliUpdating: false },
      { selections, binaries: new Map<CliAgentType, string>([['codex', '/fake/bin/codex']]) },
    );
    expect(codexAccount.readCodexAccount).not.toHaveBeenCalled();
    expect(findings).toEqual([]);
  });

  it('keeps a remote Codex worker on its host even when the leader runs Codex over ACP', async () => {
    codexAccount.readCodexAccount.mockReset();
    const dir = project({});
    const { config, plan } = launchPlan(
      dir,
      [{ agentType: 'codex', role: 'executor', model: 'gpt-5.5', reasoningEffort: 'high' }],
      [{ name: 'build' }],
    );
    // The leader's OMC_TEAM_ACP does not reach the host: the remote worker is checked and launched as a native one.
    const selections = preflightWorkers(config, plan, { env: { OMC_TEAM_ACP: 'codex' }, platform: 'linux', uid: 1000 });
    expect(selections).toEqual([
      { name: 'worker-1', agent_type: 'codex', role: 'executor', model: 'gpt-5.5', effort: 'high', effort_source: 'role', host: 'build' },
    ]);
    const { findings } = await runTeamStartPreflight(
      preflightInput(plan),
      { env: { PATH: '', OMC_CODEX_DISCOVERY: '1', OMC_TEAM_ACP: 'codex' }, platform: 'linux', uid: 1000, agentCliUpdating: false },
      { selections, binaries: new Map<CliAgentType, string>([['codex', '/fake/bin/codex']]) },
    );
    expect(codexAccount.readCodexAccount).not.toHaveBeenCalled();
    expect(findings).toEqual([]);
  });
});

describe('start preflight: agent CLI update', () => {
  const updating = { env: {}, platform: 'linux' as const, uid: 1000, agentCliUpdating: true };

  it('warns with the update lines while an agent CLI update holds the lock, and does not block the start', () => {
    const findings = localFindings(input(claudeWorkers), updating);
    expect(findings).toEqual([
      {
        level: 'warning',
        code: 'agent_cli_updating',
        message: 'An agent CLI update is running.',
        fix: 'Wait until omc update --agents finishes.',
      },
    ]);
    expect(() => assertNoPreflightProblems(input(claudeWorkers), findings, {})).not.toThrow();
  });

  it('removes the warning when OMC_TEAM_PREFLIGHT_SKIP names agent_cli_updating', () => {
    const env = { OMC_TEAM_PREFLIGHT_SKIP: 'agent_cli_updating' };
    expect(localFindings(input(claudeWorkers), { ...updating, env })).toEqual([]);
  });

  it('reports nothing when no agent CLI update holds the lock', () => {
    expect(localFindings(input(claudeWorkers), { ...updating, agentCliUpdating: false })).toEqual([]);
  });
});

describe('start preflight: agent CLI versions behind', () => {
  const CHECK_ON = { OMC_AGENT_CLI_UPDATE_CHECK: '1' };
  const behindCodex: AgentCliUpdateState = {
    used: { codex: '2026-12-30T10:00:00.000Z' },
    checkedAgents: ['codex'],
    agents: { codex: { installed: '0.177.0', latest: '0.180.0' } },
    tried: {},
  };
  const outdated = (state: AgentCliUpdateState, env: NodeJS.ProcessEnv, workers = [codexWorker]) =>
    localFindings(input(workers), { env, platform: 'linux', uid: 1000, agentCliUpdating: false, agentCliState: state });

  it('warns once with the behind version of a team agent, and does not block the start', () => {
    const findings = outdated(behindCodex, CHECK_ON);
    expect(findings).toEqual([
      {
        level: 'warning',
        code: 'agent_cli_outdated',
        message: 'codex 0.180.0 (installed 0.177.0)',
        fix: 'Run omc update --agents.',
      },
    ]);
    expect(() => assertNoPreflightProblems(input([codexWorker]), findings, {})).not.toThrow();
  });

  it('reports nothing while OMC_AGENT_CLI_UPDATE_CHECK is not 1', () => {
    expect(outdated(behindCodex, {})).toEqual([]);
    expect(outdated(behindCodex, { OMC_AGENT_CLI_UPDATE_CHECK: '0' })).toEqual([]);
  });

  it('reports nothing for an agent that is not in the team', () => {
    expect(outdated(behindCodex, CHECK_ON, claudeWorkers)).toEqual([]);
  });

  it('reports nothing for a version the user already tried', () => {
    const tried = { ...behindCodex, tried: { codex: '0.180.0' } };
    expect(outdated(tried, CHECK_ON)).toEqual([]);
  });

  it('removes the warning when OMC_TEAM_PREFLIGHT_SKIP names agent_cli_outdated', () => {
    expect(outdated(behindCodex, { ...CHECK_ON, OMC_TEAM_PREFLIGHT_SKIP: 'agent_cli_outdated' })).toEqual([]);
  });
});

describe('launchSelection', () => {
  it('gives the model and effort the contract passes, and null for those it does not pass', () => {
    expect(launchSelection('codex', 'gpt-5.5', 'high')).toEqual({ model: 'gpt-5.5', effort: 'high' });
    expect(launchSelection('gemini', 'gemini-2.5-pro', 'high')).toEqual({ model: 'gemini-2.5-pro', effort: null });
    expect(launchSelection('codex')).toEqual({ model: null, effort: null });
  });

  it('gives null for a contract that refuses the model', () => {
    expect(launchSelection('blackbox', 'some-model', 'high')).toEqual({ model: null, effort: null });
  });
});

describe('start preflight: Codex account of the Codex workers', () => {
  const LISTED = [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }];
  const FIX_LIMIT = 'Wait for the reset or give these tasks to another agent.';

  /** A Unix time in seconds an hour ahead, so the window is still in force when the check runs. */
  function futureReset(): number {
    return Math.floor(Date.now() / 1000) + 3600;
  }

  function codexAnswer(overrides: Partial<CodexModelDiscovery> = {}): CodexModelDiscovery {
    return { models: LISTED, entitlement: 'unverified', ...overrides };
  }

  /** Runs the start check on a host with a Codex worker per entry, all of them on the account in `dir/codex-home`. */
  function codexCheck(
    dir: string,
    workers: Array<{ name: string; model: string | null }>,
    env: NodeJS.ProcessEnv = {},
    withExtra = true,
  ) {
    const cliHome = { account: 'work', variable: 'CODEX_HOME', dir: join(dir, 'codex-home') };
    const input: PreflightInput = {
      teamName: 'team',
      cwd: dir,
      worktrees: false,
      workers: workers.map((worker): PreflightInput['workers'][number] => ({ name: worker.name, agentType: 'codex', cliHome })),
      missingBinaries: [],
    };
    const selections: PreflightWorker[] = workers.map((worker) => ({
      name: worker.name,
      agent_type: 'codex',
      role: 'executor',
      model: worker.model,
      effort: null,
      effort_source: null,
    }));
    const extra = withExtra ? { selections, binaries: new Map<CliAgentType, string>([['codex', '/fake/bin/codex']]) } : {};
    return runTeamStartPreflight(input, { env: { PATH: '', OMC_CODEX_DISCOVERY: '1', ...env }, platform: 'linux', uid: 1000 }, extra);
  }

  const one = (model: string | null) => [{ name: 'worker-1', model }];

  beforeEach(() => {
    codexAccount.readCodexAccount.mockReset();
    codexAccount.readCodexAccount.mockResolvedValue(codexAnswer());
  });

  it('warns once when codex does not list the model, and names the listed models', async () => {
    const { findings } = await codexCheck(project({}), one('gpt-9'));
    expect(findings).toEqual([
      {
        level: 'warning',
        code: 'codex_model_not_listed',
        message: 'worker-1: codex does not list the model gpt-9.',
        fix: 'Listed models: gpt-5.5, gpt-5.3-codex. Change it in team.roleRouting or externalModels.defaults.codexModel.',
      },
    ]);
  });

  it('reports nothing when the list names the model', async () => {
    expect((await codexCheck(project({}), one('gpt-5.5'))).findings).toEqual([]);
  });

  it('warns at 90 percent of a usage window and not at 89', async () => {
    const dir = project({});
    codexAccount.readCodexAccount.mockResolvedValue(codexAnswer({ rateLimits: [{ minutes: 300, usedPercent: 89, resetsAt: futureReset() }] }));
    expect((await codexCheck(dir, one('gpt-5.5'))).findings).toEqual([]);

    codexAccount.readCodexAccount.mockResolvedValue(codexAnswer({ rateLimits: [{ minutes: 300, usedPercent: 90, resetsAt: futureReset() }] }));
    const { findings } = await codexCheck(dir, one('gpt-5.5'));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ level: 'warning', code: 'codex_limit_low', fix: FIX_LIMIT });
    expect(findings[0].message).toMatch(/^worker-1: the codex 5 hour limit is 90% used and resets at \d{4}-\d{2}-\d{2} \d{2}:\d{2}\.$/);
  });

  it('says the limit is used up at 100 percent, and leaves out the reset when codex gives no time', async () => {
    codexAccount.readCodexAccount.mockResolvedValue(codexAnswer({ rateLimits: [{ minutes: 10080, usedPercent: 100, resetsAt: null }] }));
    const { findings } = await codexCheck(project({}), one('gpt-5.5'));
    expect(findings).toEqual([
      { level: 'warning', code: 'codex_limit_low', message: 'worker-1: the codex weekly limit is used up.', fix: FIX_LIMIT },
    ]);
  });

  it('does not warn about a usage window whose reset time has passed', async () => {
    const dir = project({});
    const past = Math.floor(Date.now() / 1000) - 60;
    codexAccount.readCodexAccount.mockResolvedValue(codexAnswer({ rateLimits: [{ minutes: 300, usedPercent: 100, resetsAt: past }] }));
    expect((await codexCheck(dir, one('gpt-5.5'))).findings).toEqual([]);

    codexAccount.readCodexAccount.mockResolvedValue(
      codexAnswer({
        rateLimits: [
          { minutes: 300, usedPercent: 100, resetsAt: past },
          { minutes: 10080, usedPercent: 95, resetsAt: futureReset() },
        ],
      }),
    );
    const { findings } = await codexCheck(dir, one('gpt-5.5'));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ level: 'warning', code: 'codex_limit_low' });
    expect(findings[0].message).toMatch(/^worker-1: the codex weekly limit is 95% used and resets at /);
  });

  it('reports nothing when codex does not answer in time', async () => {
    codexAccount.readCodexAccount.mockResolvedValue({ models: [], entitlement: 'unverified', reason: 'timeout', message: 'timed out' });
    expect((await codexCheck(project({}), one('gpt-9'))).findings).toEqual([]);
  });

  it('asks the Codex home of the worker account, with the environment that points at that home', async () => {
    const dir = project({});
    await codexCheck(dir, one('gpt-5.5'));
    expect(codexAccount.readCodexAccount).toHaveBeenCalledWith({
      binary: '/fake/bin/codex',
      home: join(dir, 'codex-home'),
      env: expect.objectContaining({ CODEX_HOME: join(dir, 'codex-home') }),
    });
  });

  it('asks each Codex home once for all the workers on it', async () => {
    const { findings } = await codexCheck(project({}), [
      { name: 'worker-1', model: 'gpt-9' },
      { name: 'worker-2', model: 'gpt-5.5' },
    ]);
    expect(codexAccount.readCodexAccount).toHaveBeenCalledTimes(1);
    expect(findings.map((finding) => finding.message)).toEqual(['worker-1: codex does not list the model gpt-9.']);
  });

  it('does not ask codex unless OMC_CODEX_DISCOVERY is 1, or when the start passes no launch', async () => {
    const dir = project({});
    await codexCheck(dir, one('gpt-9'), { OMC_CODEX_DISCOVERY: undefined });
    await codexCheck(dir, one('gpt-9'), { OMC_CODEX_DISCOVERY: '0' });
    await codexCheck(dir, one('gpt-9'), {}, false);
    expect(codexAccount.readCodexAccount).not.toHaveBeenCalled();
  });

  it('does not ask codex when a local check already finds a problem', async () => {
    const dir = project({});
    const input: PreflightInput = {
      teamName: 'team',
      cwd: dir,
      worktrees: false,
      workers: [{ name: 'worker-1', agentType: 'codex' }],
      missingBinaries: [{ agentType: 'codex', reason: 'not on PATH.' }],
    };
    const selections: PreflightWorker[] = [{ name: 'worker-1', agent_type: 'codex', role: 'executor', model: 'gpt-9', effort: null, effort_source: null }];
    const { findings } = await runTeamStartPreflight(
      input,
      { env: { PATH: '', OMC_CODEX_DISCOVERY: '1' }, platform: 'linux', uid: 1000 },
      { selections, binaries: new Map<CliAgentType, string>([['codex', '/fake/bin/codex']]) },
    );
    expect(codesOf(findings)).toEqual(['cli_missing']);
    expect(codexAccount.readCodexAccount).not.toHaveBeenCalled();
  });

  it('asks nothing when both codes are skipped, and drops only the code that is skipped', async () => {
    const dir = project({});
    await codexCheck(dir, one('gpt-9'), { OMC_TEAM_PREFLIGHT_SKIP: 'codex_model_not_listed,codex_limit_low' });
    expect(codexAccount.readCodexAccount).not.toHaveBeenCalled();

    codexAccount.readCodexAccount.mockResolvedValue(codexAnswer({ rateLimits: [{ minutes: 300, usedPercent: 96, resetsAt: futureReset() }] }));
    const { findings } = await codexCheck(dir, one('gpt-9'), { OMC_TEAM_PREFLIGHT_SKIP: 'codex_model_not_listed' });
    expect(codesOf(findings)).toEqual(['codex_limit_low']);
  });
});

describe('start preflight: push check', () => {
  beforeEach(() => {
    pushCheck.checkPush.mockReset();
    pushCheck.checkPush.mockResolvedValue({ push: 'ok', gh: 'skipped', reason: null, remote: 'origin', host: null });
  });

  /** A start check that asks the push question for a leader folder of its own, on a Linux host. */
  function pushRun(
    workers: PreflightInput['workers'],
    env: NodeJS.ProcessEnv = {},
    extra: { prFlow?: boolean; needed?: boolean } = {},
    missingBinaries: PreflightInput['missingBinaries'] = [],
  ) {
    const dir = project({});
    return runTeamStartPreflight(
      { teamName: 'team', cwd: dir, worktrees: false, workers, missingBinaries },
      { env: { PATH: '', OMC_PUSH_CHECK: '1', ...env }, platform: 'linux', uid: 1000, agentCliUpdating: false },
      { push: { cwd: dir, prFlow: extra.prFlow ?? false, needed: extra.needed ?? true } },
    );
  }

  const failedAuth = { push: 'failed', gh: 'skipped', reason: 'auth', remote: 'origin', host: null };

  it('warns that git refuses the pushes of codex workers after a successful check, and keeps the start going', async () => {
    const { findings } = await pushRun([claudeWorker, codexWorker]);
    expect(findings).toEqual([
      {
        level: 'warning',
        code: 'push_refused_by_guard',
        message: 'worker-2: git refuses git push from these workers.',
        fix: 'Push from the leader session at the end, or start the team with OMC_TEAM_PR_FLOW=1 so that each worker opens its own pull request.',
      },
    ]);
    expect(pushCheck.checkPush).toHaveBeenCalledWith(expect.objectContaining({ pr: true, timeoutMs: 5000 }));
  });

  it('does not warn about the guard for claude workers alone, when the run opens pull requests, or on a container backend', async () => {
    expect((await pushRun([claudeWorker])).findings).toEqual([]);
    expect((await pushRun([codexWorker], {}, { prFlow: true })).findings).toEqual([]);
    expect((await pushRun([codexWorker], { OMC_TEAM_EXECUTION_BACKEND: 'docker' })).findings).toEqual([]);
  });

  it('warns about the guard after a failed check too, and the failed push as push_unavailable', async () => {
    pushCheck.checkPush.mockResolvedValue(failedAuth);
    const { findings } = await pushRun([codexWorker]);
    expect(codesOf(findings)).toEqual(['push_unavailable', 'push_refused_by_guard']);
  });

  it('splits a failed push into the sentence as message and the rest as advice, and does not block the start', async () => {
    pushCheck.checkPush.mockResolvedValue(failedAuth);
    const { findings } = await pushRun([claudeWorker]);
    expect(findings).toEqual([
      {
        level: 'warning',
        code: 'push_unavailable',
        message: 'git push to origin would fail (not logged in).',
        fix: 'Run gh auth login and gh auth setup-git, or save a login for this remote.',
      },
    ]);
    expect(() => assertNoPreflightProblems(input([claudeWorker]), findings, {})).not.toThrow();
  });

  it('gives the advice of the other failure row, and the recheck advice when the check has no reply', async () => {
    pushCheck.checkPush.mockResolvedValue({ push: 'failed', gh: 'skipped', reason: 'other', remote: 'origin', host: null });
    expect((await pushRun([claudeWorker])).findings).toEqual([
      {
        level: 'warning',
        code: 'push_unavailable',
        message: 'git push to origin would fail.',
        fix: 'Run omc doctor push to check it again, or git push --dry-run to see the git message.',
      },
    ]);

    pushCheck.checkPush.mockResolvedValue({ push: 'timeout', gh: 'skipped', reason: null, remote: 'origin', host: null });
    expect((await pushRun([claudeWorker])).findings).toEqual([
      {
        level: 'warning',
        code: 'push_unavailable',
        message: 'no answer from origin in time, so push access is unknown.',
        fix: 'Run omc doctor push to check it again.',
      },
    ]);
  });

  it('gives the gh sentence and its login advice when gh is not logged in', async () => {
    pushCheck.checkPush.mockResolvedValue({ push: 'ok', gh: 'failed', reason: null, remote: 'origin', host: 'github.com' });
    expect((await pushRun([claudeWorker])).findings).toEqual([
      {
        level: 'warning',
        code: 'push_unavailable',
        message: 'gh is not logged in on github.com, so a pull request cannot be opened.',
        fix: 'Run gh auth login.',
      },
    ]);
  });

  it('asks nothing without OMC_PUSH_CHECK=1, when the goal needs no push, or when a local check finds a problem', async () => {
    pushCheck.checkPush.mockResolvedValue(failedAuth);
    expect((await pushRun([codexWorker], { OMC_PUSH_CHECK: undefined })).findings).toEqual([]);
    expect((await pushRun([codexWorker], { OMC_PUSH_CHECK: '0' })).findings).toEqual([]);
    expect((await pushRun([codexWorker], {}, { needed: false })).findings).toEqual([]);
    const blocked = await pushRun([codexWorker], {}, {}, [{ agentType: 'codex', reason: 'not on PATH.' }]);
    expect(codesOf(blocked.findings)).toEqual(['cli_missing']);
    expect(pushCheck.checkPush).not.toHaveBeenCalled();
  });

  it('does not run git when OMC_TEAM_PREFLIGHT_SKIP names push_unavailable, and keeps the guard warning', async () => {
    pushCheck.checkPush.mockResolvedValue(failedAuth);
    const { findings } = await pushRun([codexWorker], { OMC_TEAM_PREFLIGHT_SKIP: 'push_unavailable' });
    expect(pushCheck.checkPush).not.toHaveBeenCalled();
    expect(codesOf(findings)).toEqual(['push_refused_by_guard']);
  });

  it('drops the guard warning when OMC_TEAM_PREFLIGHT_SKIP names push_refused_by_guard, and keeps the check', async () => {
    pushCheck.checkPush.mockResolvedValue(failedAuth);
    const { findings } = await pushRun([codexWorker], { OMC_TEAM_PREFLIGHT_SKIP: 'push_refused_by_guard' });
    expect(pushCheck.checkPush).toHaveBeenCalledTimes(1);
    expect(codesOf(findings)).toEqual(['push_unavailable']);
  });

  it('keeps the guard warning when the git guardrail is off', async () => {
    const { findings } = await pushRun([codexWorker], { OMC_GIT_GUARDRAILS: '0' });
    expect(codesOf(findings)).toEqual(['push_refused_by_guard']);
  });
});

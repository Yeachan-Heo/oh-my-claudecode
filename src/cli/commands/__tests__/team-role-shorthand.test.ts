import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { CodexModelDiscovery } from '../../../lib/codex-model-discovery.js';
import { WORKSPACE_MARKER } from '../../../lib/worktree-paths.js';

const runtimeV2Mocks = vi.hoisted(() => ({
  isRuntimeV2Enabled: vi.fn(() => true),
  startTeamV2: vi.fn(),
  monitorTeamV2: vi.fn(),
  findActiveTeamsV2: vi.fn(async () => []),
}));

const agentUtilsMocks = vi.hoisted(() => ({
  loadAgentPrompt: vi.fn((role: string) => `prompt:${role}`),
}));

const monitorMocks = vi.hoisted(() => ({
  readTeamConfig: vi.fn(async () => ({
    instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  })),
}));

vi.mock('../../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/runtime-v2.js')>();
  return {
    ...actual,
    isRuntimeV2Enabled: runtimeV2Mocks.isRuntimeV2Enabled,
    startTeamV2: runtimeV2Mocks.startTeamV2,
    monitorTeamV2: runtimeV2Mocks.monitorTeamV2,
    findActiveTeamsV2: runtimeV2Mocks.findActiveTeamsV2,
  };
});

const localTeamsMocks = vi.hoisted(() => ({
  readLocalTeams: vi.fn(async () => ({ teams: [], unreadable: [] })),
}));

vi.mock('../../../team/local-teams.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/local-teams.js')>();
  return {
    ...actual,
    readLocalTeams: localTeamsMocks.readLocalTeams,
  };
});

vi.mock('../../../agents/utils.js', () => ({
  loadAgentPrompt: agentUtilsMocks.loadAgentPrompt,
  // Reached from getWorkerEnv -> isReadRoleGuarded -> readOnlyAgentRoles, even under the bypass switch. No role is reported
  // read-only: that matches the real result for `executor`, the role the start-preflight test uses. `architect` is read-only in
  // the real agents, but it only starts here under bypass, where read-only has no effect on the assertions.
  listAgentNames: () => [],
  parseDisallowedTools: () => undefined,
}));

vi.mock('../../../team/monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/monitor.js')>();
  return {
    ...actual,
    readTeamConfig: monitorMocks.readTeamConfig,
  };
});

// The Codex question starts the codex app-server; the start test answers it from this stub.
const codexAccountMocks = vi.hoisted(() => ({
  readCodexAccount: vi.fn(async (): Promise<CodexModelDiscovery> => ({ models: [{ id: 'gpt-5.5' }], entitlement: 'unverified' })),
}));

vi.mock('../../../team/codex-account-check.js', () => ({ readCodexAccount: codexAccountMocks.readCodexAccount }));

// The start resolves each worker's CLI on this host. A fake path keeps the start independent of which programs the machine has.
vi.mock('../../../team/cli-detection.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../team/cli-detection.js')>(),
  resolvePreflightBinaryPath: (agentType: string) => ({ path: `/fake/bin/${agentType}` }),
}));

// The start hands its push input to the preflight as an option; the spy keeps the real check and records the call.
vi.mock('../../../team/start-preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/start-preflight.js')>();
  return { ...actual, runTeamStartPreflight: vi.fn(actual.runTeamStartPreflight) };
});

describe('teamCommand role-only shorthand', () => {
  const originalCwd = process.cwd();
  const workerFolder = '/fake/workspace/worker-1';
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let gitIsolationDir: string;

  beforeEach(() => {
    // Git reads no host or global configuration here, and stops at the temp folder when it walks up from a test folder.
    gitIsolationDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-role-git-')));
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(gitIsolationDir, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_SYSTEM', join(gitIsolationDir, 'gitconfig-system'));
    vi.stubEnv('GIT_CEILING_DIRECTORIES', realpathSync.native(tmpdir()));
    // Home and OMC state point into the same temporary folder, so no host configuration is read.
    vi.stubEnv('HOME', join(gitIsolationDir, 'home'));
    vi.stubEnv('USERPROFILE', join(gitIsolationDir, 'home'));
    vi.stubEnv('OMC_HOME', join(gitIsolationDir, 'omc-home'));
    runtimeV2Mocks.isRuntimeV2Enabled.mockReturnValue(true);
    runtimeV2Mocks.findActiveTeamsV2.mockResolvedValue([]);
    runtimeV2Mocks.startTeamV2.mockResolvedValue({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 2 },
      startupFailures: [],
    });
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue({
      teamName: 'fix-the-bug',
      phase: 'team-exec',
      workers: [],
      nonReportingWorkers: [],
      tasks: { total: 2, pending: 0, blocked: 0, in_progress: 2, completed: 0, failed: 0, items: [] },
    });
    agentUtilsMocks.loadAgentPrompt.mockImplementation((role: string) => `prompt:${role}`);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    rmSync(gitIsolationDir, { recursive: true, force: true });
    logSpy.mockRestore();
    errorSpy.mockRestore();
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  it('starts `N:claude:executor` without falling through to generic usage', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledWith(expect.objectContaining({
      workerCount: 1,
      agentTypes: ['claude'],
      workerRoles: ['executor'],
      roleName: 'executor',
      rolePrompt: 'prompt:executor',
      tasks: [
        {
          subject: 'reply with exactly: PONG',
          description: 'reply with exactly: PONG',
          owner: 'worker-1',
          role: 'executor',
        },
      ],
    }));
    expect(logSpy).toHaveBeenCalledWith('Team started: fix-the-bug');
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('Usage: omc team');
  });

  it('lists teams with `list` instead of rejecting it, without starting a team', async () => {
    const { teamCommand } = await import('../team.js');
    process.exitCode = 0;

    await teamCommand(['list']);

    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
    expect(localTeamsMocks.readLocalTeams).toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('Unsupported team command'));
    expect(process.exitCode).not.toBe(1);
  });

  it.each([['ls'], ['ls', '--json'], ['ls', '--all']])(
    'lists teams with `%s` as an alias of list, without starting a team',
    async (...tokens: string[]) => {
      const { teamCommand } = await import('../team.js');
      process.exitCode = 0;

      await teamCommand(tokens);

      expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
      expect(localTeamsMocks.readLocalTeams).toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('Unsupported team command'));
      expect(process.exitCode).not.toBe(1);
    },
  );

  it.each([['-a'], ['--bogus']])(
    'rejects `ls %s` as an unknown list option without starting a team',
    async (option: string) => {
      const { teamCommand } = await import('../team.js');
      process.exitCode = 0;

      await teamCommand(['ls', option]);

      expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown option'));
      expect(process.exitCode).toBe(1);
    },
  );

  it.each(['resume', 'logs', 'attach'])(
    'rejects `%s` instead of starting a team',
    async (subcommand) => {
      const { teamCommand } = await import('../team.js');
      process.exitCode = 0;

      await teamCommand([subcommand]);

      expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unsupported team command'));
      expect(logSpy.mock.calls.flat().join('\n')).toContain('Usage: omc team');
      expect(process.exitCode).toBe(1);
    },
  );

  it('rejects an unknown bare word instead of treating it as a task', async () => {
    const { teamCommand } = await import('../team.js');
    process.exitCode = 0;

    await teamCommand(['unknown-word']);

    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Usage: omc team'));
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Usage: omc team');
    expect(process.exitCode).toBe(1);
  });

  it('starts an unquoted multi-word task without a worker spec', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['fix', 'the', 'login', 'bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledWith(expect.objectContaining({
      workerCount: 3,
      tasks: expect.arrayContaining([
        expect.objectContaining({ subject: 'Worker 1: fix the login bug', description: 'fix the login bug', owner: 'worker-1' }),
        expect.objectContaining({ subject: 'Worker 2: fix the login bug', description: 'fix the login bug', owner: 'worker-2' }),
        expect.objectContaining({ subject: 'Worker 3: fix the login bug', description: 'fix the login bug', owner: 'worker-3' }),
      ]),
    }));
  });

  it('treats --help anywhere as help instead of task text', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['resume', '--help']);

    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.flat().join('\n')).toContain('Usage: omc team');
    expect(process.exitCode).toBe(0);
  });

  it('starts a single-word task when --task makes it explicit', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['--task', 'review']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledWith(expect.objectContaining({
      workerCount: 3,
      tasks: [
        { subject: 'Worker 1: review', description: 'review', owner: 'worker-1' },
        { subject: 'Worker 2: review', description: 'review', owner: 'worker-2' },
        { subject: 'Worker 3: review', description: 'review', owner: 'worker-3' },
      ],
    }));
  });

  it('loads per-role prompts for mixed worker specs', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor,1:claude:architect', 'fix the bug']);

    expect(agentUtilsMocks.loadAgentPrompt).toHaveBeenCalledWith('executor');
    expect(agentUtilsMocks.loadAgentPrompt).toHaveBeenCalledWith('architect');
    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledWith(expect.objectContaining({
      workerCount: 2,
      agentTypes: ['claude', 'claude'],
      workerRoles: ['executor', 'architect'],
      rolePromptByRole: {
        executor: 'prompt:executor',
        architect: 'prompt:architect',
      },
    }));
    const startArgs = runtimeV2Mocks.startTeamV2.mock.calls[0]?.[0] as {
      roleName?: string;
      rolePrompt?: string;
    };
    expect(startArgs.roleName).toBeUndefined();
    expect(startArgs.rolePrompt).toBeUndefined();
  });

  it('refuses a success line when workers fail startup evidence', async () => {
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1 },
      startupFailures: [{ worker: 'worker-1', reason: 'worker_startup_evidence_missing' }],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('Team started:');
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('Team start incomplete: fix-the-bug');
    expect(errorSpy.mock.calls.flat().join('\n')).toContain(
      'startup_failure worker=worker-1 reason=worker_startup_evidence_missing',
    );
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('Usage: omc team');
    expect(process.exitCode).toBe(1);
  });

  it('tells the user how to accept Claude Code’s Bypass Permissions warning once', async () => {
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1, workers: [{ name: 'worker-1', working_dir: workerFolder }] },
      startupFailures: [{ worker: 'worker-1', reason: 'worker_notify_failed:claude_bypass_permissions_consent_required' }],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

    const stderr = errorSpy.mock.calls.flat().join('\n');
    expect(stderr).toContain('startup_failure worker=worker-1 reason=worker_notify_failed:claude_bypass_permissions_consent_required');
    expect(stderr).toContain('claude --dangerously-skip-permissions');
    expect(stderr).toContain('Yes, I accept');
    expect(process.exitCode).toBe(1);
  });

  it('tells the user to finish Claude Code onboarding once, in the same message', async () => {
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1, workers: [{ name: 'worker-1', working_dir: workerFolder }] },
      startupFailures: [{ worker: 'worker-1', reason: 'worker_notify_failed:claude_onboarding_required' }],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

    const stderr = errorSpy.mock.calls.flat().join('\n');
    expect(stderr).toContain('startup_failure worker=worker-1 reason=worker_notify_failed:claude_onboarding_required');
    expect(stderr).toContain('claude --dangerously-skip-permissions');
    expect(stderr).toContain('first-run setup');
    expect(stderr).toContain('Yes, I accept');
    expect(process.exitCode).toBe(1);
  });

  it('says once that Claude workers use their saved login when the leader key is not passed through', async () => {
    const previousKey = process.env.ANTHROPIC_API_KEY;
    const previousPassthrough = process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH;
    process.env.ANTHROPIC_API_KEY = 'sk-leader-key-not-printed';
    delete process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH;
    try {
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

      const stdout = logSpy.mock.calls.flat().join('\n');
      expect(stdout.match(/Claude workers use their saved login/g)).toHaveLength(1);
      expect(stdout).toContain('add ANTHROPIC_API_KEY to OMC_TEAM_WORKER_ENV_PASSTHROUGH');
      expect(stdout).not.toContain('sk-leader-key-not-printed');
    } finally {
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
      if (previousPassthrough === undefined) delete process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH;
      else process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH = previousPassthrough;
    }
  });

  it('does not mention the saved login for a team without a Claude worker, and never prints the key', async () => {
    const previousKey = process.env.ANTHROPIC_API_KEY;
    const previousPassthrough = process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH;
    process.env.ANTHROPIC_API_KEY = 'sk-leader-key-not-printed';
    delete process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH;
    try {
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:codex:executor', 'reply with exactly: PONG']);

      const stdout = logSpy.mock.calls.flat().join('\n');
      expect(stdout).not.toContain('Claude workers use their saved login');
      expect(stdout).not.toContain('sk-leader-key-not-printed');
    } finally {
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
      if (previousPassthrough === undefined) delete process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH;
      else process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH = previousPassthrough;
    }
  });

  it('tells the user which folder to trust and how to rerun after the Claude directory trust dialog', async () => {
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1, workers: [{ name: 'worker-1', working_dir: workerFolder }] },
      startupFailures: [{ worker: 'worker-1', reason: 'worker_notify_failed:claude_directory_consent_required' }],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

    const stderr = errorSpy.mock.calls.flat().join('\n');
    expect(stderr).toContain('startup_failure worker=worker-1 reason=worker_notify_failed:claude_directory_consent_required');
    expect(stderr).toContain('git worktree list');
    expect(stderr).toContain(`The worker folder is ${workerFolder}.`);
    expect(stderr).toContain("Run `claude` once in the repository's main folder");
    expect(stderr).toContain('choose "Yes, I trust this folder"');
    expect(stderr).toContain("run `claude` once in that submodule's folder");
    expect(stderr).toContain('run omc team shutdown fix-the-bug --force, which stops every worker of this start and removes the team\'s tasks. Then run omc team.');
    expect(process.exitCode).toBe(1);
  });

  it('tells the user which folder to trust and how to rerun after the Codex workspace trust prompt', async () => {
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1, workers: [{ name: 'worker-1', working_dir: workerFolder }] },
      startupFailures: [{ worker: 'worker-1', reason: 'worker_notify_failed:codex_workspace_untrusted' }],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:codex:executor', 'reply with exactly: PONG']);

    const stderr = errorSpy.mock.calls.flat().join('\n');
    expect(stderr).toContain('startup_failure worker=worker-1 reason=worker_notify_failed:codex_workspace_untrusted');
    expect(stderr).toContain(`The worker folder is ${workerFolder}.`);
    expect(stderr).toContain('Run `codex` once in the project folder');
    expect(stderr).toContain('git worktree list');
    expect(stderr).toContain('run omc team shutdown fix-the-bug --force, which stops every worker of this start and removes the team\'s tasks. Then run omc team.');
    expect(stderr).not.toContain('Claude Code');
    expect(process.exitCode).toBe(1);
  });

  it('names the workspace root and the command to run in the start hints when the team has workspace copies', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-workspace-trust-')));
    const marker = join(root, 'workspace');
    mkdirSync(marker);
    writeFileSync(join(marker, WORKSPACE_MARKER), '');
    const folder = join(marker, 'api', 'worker-1');
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(marker);
    try {
      runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
        teamName: 'fix-the-bug',
        sessionName: 'team-session',
        instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        config: {
          worker_count: 1,
          workers: [{ name: 'worker-1', working_dir: folder }],
          workspace_repos: [{ name: 'api', repo_root: join(marker, 'api') }],
        },
        startupFailures: [{ worker: 'worker-1', reason: 'worker_notify_failed:claude_directory_consent_required' }],
      });
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

      const stderr = errorSpy.mock.calls.flat().join('\n');
      expect(stderr).toContain(
        `Worker folder: ${folder}. \`git worktree list\` does not show it. Run \`claude\` once in ${marker}, `
        + 'which holds the worker folders of every team here, choose "Yes, I trust this folder", exit Claude Code.',
      );
      expect(stderr).not.toContain('Accept the question');
      expect(process.exitCode).toBe(1);
    } finally {
      cwdSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('adds hints to the --json result only when a startup failure has one', async () => {
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1, workers: [{ name: 'worker-1', working_dir: workerFolder }] },
      startupFailures: [{ worker: 'worker-1', reason: 'worker_notify_failed:codex_workspace_untrusted' }],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:codex:executor', 'reply with exactly: PONG', '--json']);

    const withHint = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(withHint.hints).toEqual([
      expect.stringContaining(`The worker folder is ${workerFolder}. Run \`codex\` once in the project folder`),
      expect.stringContaining('run omc team shutdown fix-the-bug --force, which stops every worker of this start and removes the team\'s tasks. Then run omc team.'),
    ]);
    expect(process.exitCode).toBe(1);

    logSpy.mockClear();
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1 },
      startupFailures: [{ worker: 'worker-1', reason: 'worker_startup_evidence_missing' }],
    });

    await teamCommand(['1:codex:executor', 'reply with exactly: PONG', '--json']);

    const withoutHint = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(withoutHint).not.toHaveProperty('hints');
    expect(withoutHint.startupFailures).toEqual([{ worker: 'worker-1', reason: 'worker_startup_evidence_missing' }]);
  });

  it('prints a claim error line beside a pane-busy startup failure', async () => {
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1 },
      startupFailures: [{
        worker: 'worker-1',
        reason: 'worker_startup_evidence_missing_pane_busy',
        claimError: '{"ok":false,"error":"claim_conflict"}',
      }],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

    expect(errorSpy.mock.calls.flat().join('\n')).toContain(
      'startup_failure worker=worker-1 reason=worker_startup_evidence_missing_pane_busy claim_error={"ok":false,"error":"claim_conflict"}',
    );
    expect(errorSpy.mock.calls.flat().join('\n')).not.toContain('claude --dangerously-skip-permissions');
    expect(process.exitCode).toBe(1);
  });

  it('reports startup failures in the JSON start envelope', async () => {
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1 },
      startupFailures: [{ worker: 'worker-1', reason: 'worker_startup_evidence_missing' }],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', '--json', 'reply with exactly: PONG']);

    const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      ok: boolean;
      startupFailures: Array<{ worker: string; reason: string }>;
    };
    expect(payload.ok).toBe(false);
    expect(payload.startupFailures).toEqual([
      { worker: 'worker-1', reason: 'worker_startup_evidence_missing' },
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('gives the leader one next step after a successful start with --json', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', '--json', 'reply with exactly: PONG']);

    const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { ok: boolean; next?: string };
    expect(payload.ok).toBe(true);
    expect(payload.next).toContain('team wait fix-the-bug');
  });

  it('prints the wait step as leader_next_action and leader_guidance after a successful start', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

    const lines = logSpy.mock.calls.flat() as string[];
    expect(lines).toContain('leader_next_action=wait-for-team');
    expect(lines.find((line) => line.startsWith('leader_guidance='))).toContain('team wait fix-the-bug');
  });

  it('gives no next step after a failed start with --json', async () => {
    runtimeV2Mocks.startTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1 },
      startupFailures: [{ worker: 'worker-1', reason: 'worker_startup_evidence_missing' }],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', '--json', 'reply with exactly: PONG']);

    const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(payload.ok).toBe(false);
    expect(payload).not.toHaveProperty('next');
    expect(process.exitCode).toBe(1);
  });

  it('prints observed instance_id on name-only status', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    expect(runtimeV2Mocks.monitorTeamV2).toHaveBeenCalledWith('fix-the-bug', process.cwd());
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'team=fix-the-bug instance_id=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa phase=team-exec',
    );
  });

  it('prints worker attention lines with the reason and since time on name-only status', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValueOnce({
      teamName: 'fix-the-bug',
      phase: 'team-exec',
      workers: [{
        name: 'worker-1',
        alive: false,
        liveness: 'dead',
        providerLiveness: 'dead',
        status: { state: 'working', updated_at: '' },
        heartbeat: null,
        assignedTasks: ['1'],
        turnsWithoutProgress: 0,
      }],
      nonReportingWorkers: [],
      tasks: {
        total: 1,
        pending: 0,
        blocked: 0,
        in_progress: 1,
        completed: 0,
        failed: 0,
        items: [{ id: '1', status: 'in_progress', owner: 'worker-1' }],
      },
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'attention worker=worker-1 kind=dead tasks=1 since=unknown reason="the worker process has exited"',
    );
  });

  it('surfaces startup failures without appending the generic team usage block', async () => {
    runtimeV2Mocks.startTeamV2.mockRejectedValueOnce(new Error('leader_worktree_dirty: commit or stash changes before launch'));
    const { teamCommand } = await import('../team.js');

    await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

    expect(errorSpy).toHaveBeenCalledWith('leader_worktree_dirty: commit or stash changes before launch');
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('Usage: omc team');
    expect(process.exitCode).toBe(1);
  });

  it('refuses the start before any worker when the requires section names a variable no worker gets', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-requires-start-'));
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({ requires: { env: ['OMC_TEST_REQUIRED_KEY'] } }));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '1');
    vi.stubEnv('OMC_TEAM_PREFLIGHT_SKIP', '');
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', '');
    vi.stubEnv('OMC_TEAM_WORKER_PERMISSIONS', '');
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', '');
    vi.stubEnv('OMC_TEST_REQUIRED_KEY', '');
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(cwd, 'claude-config'));
    // process.getuid does not exist on Windows; the spy is only needed where it does.
    const getuid = typeof process.getuid === 'function' ? vi.spyOn(process, 'getuid').mockReturnValue(1000) : undefined;
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    try {
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:claude:executor', 'reply with exactly: PONG']);

      expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('OMC_TEST_REQUIRED_KEY is not set.');
      expect(process.exitCode).toBe(1);
    } finally {
      getuid?.mockRestore();
      cwdSpy.mockRestore();
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('lists the workers in the JSON start result when OMC_TEAM_PREFLIGHT=1', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-team-workers-json-'));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '1');
    vi.stubEnv('OMC_TEAM_PREFLIGHT_SKIP', '');
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', '');
    vi.stubEnv('OMC_TEAM_WORKER_PERMISSIONS', '');
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', '');
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(cwd, 'claude-config'));
    // process.getuid does not exist on Windows; the spy is only needed where it does.
    const getuid = typeof process.getuid === 'function' ? vi.spyOn(process, 'getuid').mockReturnValue(1000) : undefined;
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    try {
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:claude:executor', '--json', 'reply with exactly: PONG']);

      const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { ok: boolean; workers?: Array<Record<string, unknown>> };
      expect(payload.ok).toBe(true);
      expect(payload.workers).toEqual([expect.objectContaining({ name: 'worker-1', agent_type: 'claude', role: 'executor' })]);
      expect(process.exitCode).toBe(0);
    } finally {
      getuid?.mockRestore();
      cwdSpy.mockRestore();
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('leaves the workers and preflight keys out of the JSON start result without OMC_TEAM_PREFLIGHT=1', async () => {
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '0');
    try {
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:claude:executor', '--json', 'reply with exactly: PONG']);

      const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(payload.ok).toBe(true);
      expect(payload).not.toHaveProperty('workers');
      expect(payload).not.toHaveProperty('preflight');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('lists a Codex limit warning in the JSON start result when OMC_CODEX_DISCOVERY=1 and the account is near its limit', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-codex-limit-')));
    vi.stubEnv('OMC_TEAM_PREFLIGHT', '1');
    vi.stubEnv('OMC_TEAM_PREFLIGHT_SKIP', '');
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', '');
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', '');
    vi.stubEnv('OMC_CODEX_DISCOVERY', '1');
    codexAccountMocks.readCodexAccount.mockResolvedValueOnce({
      models: [{ id: 'gpt-5.5' }],
      entitlement: 'unverified',
      rateLimits: [{ minutes: 300, usedPercent: 96, resetsAt: Math.floor(Date.now() / 1000) + 3600 }],
    });
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    try {
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:codex:executor', '--json', 'reply with exactly: PONG']);

      const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
        ok: boolean;
        preflight: { findings: Array<Record<string, unknown>> };
      };
      expect(payload.ok).toBe(true);
      expect(payload.preflight.findings).toContainEqual(expect.objectContaining({ level: 'warning', code: 'codex_limit_low' }));
      expect(process.exitCode).toBe(0);
    } finally {
      cwdSpy.mockRestore();
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  describe('push check in the start preflight', () => {
    // Starts one Codex worker with the JSON result and returns the preflight findings of the start.
    async function startFindings(task: string, pushCheck: string): Promise<Array<Record<string, unknown>>> {
      const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-push-check-')));
      vi.stubEnv('OMC_TEAM_PREFLIGHT', '1');
      vi.stubEnv('OMC_TEAM_PREFLIGHT_SKIP', '');
      vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', '');
      vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', '');
      vi.stubEnv('OMC_TEAM_PR_FLOW', '');
      vi.stubEnv('OMC_PUSH_CHECK', pushCheck);
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
      try {
        const { teamCommand } = await import('../team.js');

        await teamCommand(['1:codex:executor', '--json', task]);

        const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
          ok: boolean;
          preflight: { findings: Array<Record<string, unknown>> };
        };
        expect(payload.ok).toBe(true);
        return payload.preflight.findings;
      } finally {
        cwdSpy.mockRestore();
        vi.unstubAllEnvs();
        rmSync(cwd, { recursive: true, force: true });
      }
    }

    it('warns that git refuses the worker pushes when OMC_PUSH_CHECK=1 and the task asks for a pull request', async () => {
      const findings = await startFindings('Fix login and open a PR', '1');

      expect(findings).toContainEqual(expect.objectContaining({ level: 'warning', code: 'push_refused_by_guard' }));
    });

    it('asks no push question without OMC_PUSH_CHECK=1', async () => {
      const findings = await startFindings('Fix login and open a PR', '');

      expect(findings.filter((finding) => String(finding.code).startsWith('push_'))).toEqual([]);
    });

    it('gives the start preflight no push key without OMC_PUSH_CHECK=1, not even one with an undefined value', async () => {
      await startFindings('Fix login and open a PR', '');

      const { runTeamStartPreflight } = await import('../../../team/start-preflight.js');
      expect(runTeamStartPreflight).toHaveBeenCalledTimes(1);
      const [, , extra] = vi.mocked(runTeamStartPreflight).mock.calls[0]!;
      expect(extra).toBeDefined();
      expect(Object.keys(extra ?? {})).not.toContain('push');
    });

    it('asks no push question when the task names no push and no pull request', async () => {
      const findings = await startFindings('Fix login', '1');

      expect(findings.filter((finding) => String(finding.code).startsWith('push_'))).toEqual([]);
    });
  });

  describe('grok provider error hints', () => {
    const notSignedInHint = 'The grok CLI is not signed in for the worker shell.';
    const modelUnavailableHint = 'The grok CLI rejected the worker model.';
    const providerCases = [
      {
        code: 'grok_not_signed_in',
        hint: notSignedInHint,
        otherHint: modelUnavailableHint,
        actions: ['`grok login`', 'XAI_API_KEY', 'omc team shutdown ', '--force, which stops every worker of this start and removes the team\'s tasks. Then run omc team.'],
      },
      {
        code: 'grok_model_unavailable',
        hint: modelUnavailableHint,
        otherHint: notSignedInHint,
        actions: ['`grok models`', 'OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL', 'OMC_GROK_DEFAULT_MODEL'],
      },
    ] as const;

    const stderrLines = (): string[] => errorSpy.mock.calls.map((call: unknown[]) => call.map(String).join(' '));
    const countLinesContaining = (needle: string): number =>
      stderrLines().filter((line) => line.includes(needle)).length;

    const incompleteStart = (startupFailures: Array<Record<string, string>>) => ({
      teamName: 'fix-the-bug',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: startupFailures.length },
      startupFailures,
    });

    describe.each(providerCases)('$code', ({ code, hint, otherHint, actions }) => {
      it('prints the thrown provider error and its fix hint once, then fails the start', async () => {
        const message = `worker_start_provider_failed:worker-1:%5:abcdef012345 provider_error=${code}`;
        runtimeV2Mocks.startTeamV2.mockRejectedValueOnce(new Error(message));
        const { teamCommand } = await import('../team.js');

        await teamCommand(['1:grok', 'reply with exactly: PONG']);

        expect(errorSpy).toHaveBeenCalledWith(message);
        expect(countLinesContaining(hint)).toBe(1);
        const stderr = stderrLines().join('\n');
        for (const action of actions) expect(stderr).toContain(action);
        expect(stderr).not.toContain(otherHint);
        expect(logSpy.mock.calls.flat().join('\n')).not.toContain('Team started:');
        expect(process.exitCode).toBe(1);
      });

      it('finds the code in a thrown error that wraps the provider failure', async () => {
        runtimeV2Mocks.startTeamV2.mockRejectedValueOnce(
          new Error(`team_start_failed: worker_start_provider_failed:worker-2:%7:0123456789ab provider_error=${code}`),
        );
        const { teamCommand } = await import('../team.js');

        await teamCommand(['2:grok', 'reply with exactly: PONG']);

        expect(countLinesContaining(hint)).toBe(1);
        expect(process.exitCode).toBe(1);
      });

      it('prints a provider_error diagnostic per failed worker and its fix hint once', async () => {
        runtimeV2Mocks.startTeamV2.mockResolvedValueOnce(incompleteStart([
          { worker: 'worker-1', reason: `worker_startup_not_ready:provider_exited:${code}`, providerError: code },
          { worker: 'worker-2', reason: `worker_startup_not_ready:provider_exited:${code}`, providerError: code },
        ]));
        const { teamCommand } = await import('../team.js');

        await teamCommand(['2:grok', 'reply with exactly: PONG']);

        const stderr = stderrLines().join('\n');
        expect(stderr).toContain('Team start incomplete: fix-the-bug');
        expect(stderr).toContain(
          `startup_failure worker=worker-1 reason=worker_startup_not_ready:provider_exited:${code} provider_error=${code}`,
        );
        expect(stderr).toContain(
          `startup_failure worker=worker-2 reason=worker_startup_not_ready:provider_exited:${code} provider_error=${code}`,
        );
        expect(countLinesContaining(hint)).toBe(1);
        for (const action of actions) expect(stderr).toContain(action);
        expect(stderr).not.toContain(otherHint);
        expect(logSpy.mock.calls.flat().join('\n')).not.toContain('Team started:');
        expect(process.exitCode).toBe(1);
      });
    });

    it('prints one hint per distinct provider error code across startup failures', async () => {
      runtimeV2Mocks.startTeamV2.mockResolvedValueOnce(incompleteStart([
        { worker: 'worker-1', reason: 'worker_startup_not_ready:provider_exited:grok_not_signed_in', providerError: 'grok_not_signed_in' },
        { worker: 'worker-2', reason: 'worker_startup_not_ready:provider_exited:grok_model_unavailable', providerError: 'grok_model_unavailable' },
        { worker: 'worker-3', reason: 'worker_startup_not_ready:provider_exited:grok_not_signed_in', providerError: 'grok_not_signed_in' },
        { worker: 'worker-4', reason: 'worker_startup_evidence_missing' },
      ]));
      const { teamCommand } = await import('../team.js');

      await teamCommand(['4:grok', 'reply with exactly: PONG']);

      expect(countLinesContaining(notSignedInHint)).toBe(1);
      expect(countLinesContaining(modelUnavailableHint)).toBe(1);
      expect(stderrLines()).toContain('startup_failure worker=worker-4 reason=worker_startup_evidence_missing');
      expect(process.exitCode).toBe(1);
    });

    it('prints no provider hint when startup failures carry no provider error', async () => {
      runtimeV2Mocks.startTeamV2.mockResolvedValueOnce(incompleteStart([
        { worker: 'worker-1', reason: 'worker_startup_evidence_missing' },
      ]));
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:grok', 'reply with exactly: PONG']);

      const stderr = stderrLines().join('\n');
      expect(stderr).toContain('startup_failure worker=worker-1 reason=worker_startup_evidence_missing');
      expect(stderr).not.toContain('provider_error=');
      expect(stderr).not.toContain(notSignedInHint);
      expect(stderr).not.toContain(modelUnavailableHint);
      expect(process.exitCode).toBe(1);
    });

    it('prints no provider hint when a thrown startup error carries no provider error', async () => {
      const message = 'worker_start_provider_failed:worker-1:%5:abcdef012345';
      runtimeV2Mocks.startTeamV2.mockRejectedValueOnce(new Error(message));
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:grok', 'reply with exactly: PONG']);

      expect(errorSpy).toHaveBeenCalledWith(message);
      const stderr = stderrLines().join('\n');
      expect(stderr).not.toContain(notSignedInHint);
      expect(stderr).not.toContain(modelUnavailableHint);
      expect(process.exitCode).toBe(1);
    });

    it('prints no provider hint for an unknown provider error code', async () => {
      runtimeV2Mocks.startTeamV2.mockResolvedValueOnce(incompleteStart([
        { worker: 'worker-1', reason: 'worker_startup_not_ready:provider_exited:grok_unknown', providerError: 'grok_unknown' },
      ]));
      const { teamCommand } = await import('../team.js');

      await teamCommand(['1:grok', 'reply with exactly: PONG']);

      const stderr = stderrLines().join('\n');
      expect(stderr).toContain(
        'startup_failure worker=worker-1 reason=worker_startup_not_ready:provider_exited:grok_unknown provider_error=grok_unknown',
      );
      expect(stderr).not.toContain(notSignedInHint);
      expect(stderr).not.toContain(modelUnavailableHint);
      expect(process.exitCode).toBe(1);
    });
  });

  it('routes `N:executor` through claude agent types plus executor worker roles', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:executor', 'fix the bug']);

    expect(agentUtilsMocks.loadAgentPrompt).toHaveBeenCalledWith('executor');
    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledWith(expect.objectContaining({
      workerCount: 2,
      agentTypes: ['claude', 'claude'],
      workerRoles: ['executor', 'executor'],
      roleName: 'executor',
      rolePrompt: 'prompt:executor',
      tasks: [
        { subject: 'Worker 1 (executor): fix the bug', description: 'fix the bug', owner: 'worker-1', role: 'executor' },
        { subject: 'Worker 2 (executor): fix the bug', description: 'fix the bug', owner: 'worker-2', role: 'executor' },
      ],
    }));
  });

  it('threads broad-task delegation evidence guards through teamCommand startup', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['2:codex', 'investigate flaky runtime behavior']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledWith(expect.objectContaining({
      workerCount: 2,
      agentTypes: ['codex', 'codex'],
      tasks: [
        expect.objectContaining({
          subject: 'Worker 1: investigate flaky runtime behavior',
          description: 'investigate flaky runtime behavior',
          owner: 'worker-1',
          delegation: expect.objectContaining({
            mode: 'auto',
            required_parallel_probe: true,
            skip_allowed_reason_required: true,
          }),
        }),
        expect.objectContaining({
          subject: 'Worker 2: investigate flaky runtime behavior',
          description: 'investigate flaky runtime behavior',
          owner: 'worker-2',
          delegation: expect.objectContaining({
            mode: 'auto',
            required_parallel_probe: true,
            skip_allowed_reason_required: true,
          }),
        }),
      ],
    }));
  });
});

describe('startupFailureHints', () => {
  it('names the host and the workspace for a remote Claude worker whose folder is not trusted', async () => {
    const { startupFailureHints } = await import('../team.js');

    const hints = startupFailureHints(
      'api',
      [{ worker: 'worker-1', reason: 'worker_startup_not_ready:claude_directory_consent_required' }],
      [{ name: 'worker-1', remote: { host: 'build', workspace: '/srv/app' } }],
    );

    expect(hints).toHaveLength(2);
    expect(hints[0]).toContain('On build, run `claude` once in /srv/app');
    expect(hints[0]).not.toContain('main folder');
  });

  it('names the host and the workspace for a remote Codex worker whose folder is not trusted', async () => {
    const { startupFailureHints } = await import('../team.js');

    const hints = startupFailureHints(
      'api',
      [{ worker: 'worker-1', reason: 'worker_startup_not_ready:codex_workspace_untrusted' }],
      [{ name: 'worker-1', remote: { host: 'build', workspace: '/srv/app' } }],
    );

    expect(hints).toHaveLength(2);
    expect(hints[0]).toContain('On build, run `codex` once in /srv/app, choose to trust it, exit Codex.');
  });

  it('keeps the local trust hint for a local worker and names no host', async () => {
    const { startupFailureHints } = await import('../team.js');

    const hints = startupFailureHints(
      'api',
      [{ worker: 'worker-1', reason: 'worker_startup_not_ready:claude_directory_consent_required' }],
      [{ name: 'worker-1', working_dir: '/fake/workspace/worker-1' }],
    );

    expect(hints).toHaveLength(2);
    expect(hints[0]).toContain('The worker folder is /fake/workspace/worker-1.');
    expect(hints[0]).toContain('main folder');
    expect(hints[0]).not.toContain('On ');
  });

  it('gives one hint per remote host and workspace, however many of its workers failed', async () => {
    const { startupFailureHints } = await import('../team.js');

    const hints = startupFailureHints(
      'api',
      [
        { worker: 'worker-1', reason: 'worker_startup_not_ready:claude_directory_consent_required' },
        { worker: 'worker-2', reason: 'worker_startup_not_ready:claude_directory_consent_required' },
      ],
      [
        { name: 'worker-1', remote: { host: 'build', workspace: '/srv/app' } },
        { name: 'worker-2', remote: { host: 'build', workspace: '/srv/app' } },
      ],
    );

    expect(hints).toHaveLength(2);
  });

  it('names the worker folder, and for Claude the workspace root, instead of the main folder when the team has workspace copies', async () => {
    const { startupFailureHints } = await import('../team.js');
    const workers = [{ name: 'worker-1', working_dir: '/fake/workspace/api/worker-1' }];
    const trustFolder = 'Worker folder: /fake/workspace/api/worker-1. `git worktree list` does not show it. ';

    const claude = startupFailureHints(
      'api',
      [{ worker: 'worker-1', reason: 'worker_startup_not_ready:claude_directory_consent_required' }],
      workers,
      '/fake/workspace',
    );
    expect(claude).toHaveLength(2);
    expect(claude[0]).toContain(`${trustFolder}Run \`claude\` once in /fake/workspace, which holds the worker folders of every team here, `);
    expect(claude[0]).toContain('choose "Yes, I trust this folder", exit Claude Code');
    expect(claude[0]).not.toContain('main folder');

    const codex = startupFailureHints(
      'api',
      [{ worker: 'worker-1', reason: 'worker_startup_not_ready:codex_workspace_untrusted' }],
      workers,
      '/fake/workspace',
    );
    expect(codex).toHaveLength(2);
    expect(codex[0]).toContain(`${trustFolder}Run \`codex\` once in this folder, choose to trust it, exit Codex. A worker without an account uses ~/.codex as CODEX_HOME, unless your login shell sets CODEX_HOME or OMC_TEAM_WORKER_ENV_PASSTHROUGH names it.`);
    expect(codex[0]).not.toContain('which holds the worker folders');
    expect(codex[0]).not.toContain('project folder');
  });

  it('names the worker folders in the plural when several workers share a trust question, with or without workspace copies', async () => {
    const { startupFailureHints } = await import('../team.js');
    const workers = [
      { name: 'worker-1', working_dir: '/fake/workspace/api/worker-1' },
      { name: 'worker-2', working_dir: '/fake/workspace/api/worker-2' },
    ];
    const failures = [
      { worker: 'worker-1', reason: 'worker_startup_not_ready:codex_workspace_untrusted' },
      { worker: 'worker-2', reason: 'worker_startup_not_ready:codex_workspace_untrusted' },
    ];

    const withRoot = startupFailureHints('api', failures, workers, '/fake/workspace');
    expect(withRoot).toEqual([
      expect.stringContaining(
        'Worker folders: /fake/workspace/api/worker-1, /fake/workspace/api/worker-2. `git worktree list` does not show them. '
        + 'Run `codex` once in each of these folders, choose to trust it, exit Codex. A worker without an account uses ~/.codex as CODEX_HOME, unless your login shell sets CODEX_HOME or OMC_TEAM_WORKER_ENV_PASSTHROUGH names it.',
      ),
      expect.stringContaining('omc team shutdown api --force'),
    ]);

    const withoutRoot = startupFailureHints('api', failures, workers);
    expect(withoutRoot).toEqual([
      expect.stringContaining('The worker folders are /fake/workspace/api/worker-1, /fake/workspace/api/worker-2. Run `codex` once in the project folder'),
      expect.stringContaining('omc team shutdown api --force'),
    ]);
  });

  it('names the CODEX_HOME of a Codex worker\'s account in the run that answers its trust question', async () => {
    const { startupFailureHints } = await import('../team.js');
    const failure = [{ worker: 'worker-1', reason: 'worker_startup_not_ready:codex_workspace_untrusted' }];

    const account = startupFailureHints('api', failure, [
      { name: 'worker-1', working_dir: '/fake/workspace/worker-1', cli_home: { dir: '/fake/codex-2' } },
    ]);
    expect(account[0]).toContain('Run `codex` once in the project folder (with worktrees on, also in the worker worktree listed by `git worktree list`) with CODEX_HOME=/fake/codex-2 set, choose to trust it, exit Codex.');
    expect(account[0]).not.toContain('without an account');

    const mixed = startupFailureHints('api', [
      ...failure,
      { worker: 'worker-2', reason: 'worker_startup_not_ready:codex_workspace_untrusted' },
    ], [
      { name: 'worker-1', working_dir: '/fake/workspace/worker-1', cli_home: { dir: '/fake/codex-2' } },
      { name: 'worker-2', working_dir: '/fake/workspace/worker-2' },
    ]);
    expect(mixed[0]).toContain('with CODEX_HOME=/fake/codex-2 set, choose to trust it, exit Codex. A worker without an account uses ~/.codex as CODEX_HOME, unless your login shell sets CODEX_HOME or OMC_TEAM_WORKER_ENV_PASSTHROUGH names it.');
  });

  it('ends the trust hints with the shutdown that removes the team\'s tasks, and gives no shutdown when no trust question failed', async () => {
    const { startupFailureHints } = await import('../team.js');
    const workers = [
      { name: 'worker-1', working_dir: '/fake/workspace/worker-1' },
      { name: 'worker-2', working_dir: '/fake/workspace/worker-2' },
    ];

    const hints = startupFailureHints('api', [
      { worker: 'worker-1', reason: 'worker_startup_not_ready:claude_directory_consent_required' },
      { worker: 'worker-2', reason: 'worker_startup_not_ready:codex_workspace_untrusted' },
    ], workers);
    expect(hints).toHaveLength(3);
    expect(hints.at(-1)).toBe('Once each answer above is given, run omc team shutdown api --force, which stops every worker of this start and removes the team\'s tasks. Then run omc team.');
    expect(hints.slice(0, -1).some((hint) => hint.includes('--force'))).toBe(false);

    expect(startupFailureHints('api', [{ worker: 'worker-1', reason: 'worker_startup_not_ready:grok_not_signed_in' }], workers)).toEqual([]);
  });

  it('trusts the marker folder when every worker folder is inside it, and the team folder otherwise', async () => {
    const { workspaceTrustRootOf } = await import('../team.js');
    const { teamOmcRoot } = await import('../../../team/state-paths.js');
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-trust-root-')));
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('USERPROFILE', join(root, 'home'));
    vi.stubEnv('OMC_STATE_DIR', join(root, 'state'));
    try {
      const marker = join(root, 'workspace');
      mkdirSync(marker, { recursive: true });
      writeFileSync(join(marker, WORKSPACE_MARKER), '');
      expect(workspaceTrustRootOf(marker, [{ name: 'worker-1', working_dir: join(marker, 'api', 'worker-1') }])).toBe(marker);
      expect(workspaceTrustRootOf(marker, [{ name: 'worker-1', working_dir: join(root, 'elsewhere', 'worker-1') }]))
        .toBe(join(teamOmcRoot(marker), 'team'));
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

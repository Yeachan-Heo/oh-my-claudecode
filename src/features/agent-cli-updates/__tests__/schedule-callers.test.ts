import { execFileSync, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentCliUpdateStatePath, readAgentCliUpdateState } from '../state.js';

const runtimeV2Mocks = vi.hoisted(() => ({
  isRuntimeV2Enabled: vi.fn(() => true),
  startTeamV2: vi.fn(),
  monitorTeamV2: vi.fn(),
  findActiveTeamsV2: vi.fn(async () => []),
}));

const checkChildren = vi.hoisted(() => ({ spawns: [] as string[][] }));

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

// The detached version check is recorded instead of started; every other spawn is the real one.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: SpawnOptions) => {
      if (!args.includes('--input-type=module')) return actual.spawn(command, args, options);
      checkChildren.spawns.push(args);
      return { on: () => undefined, unref: () => undefined };
    },
  };
});

// The callers schedule the check without a module path. This path stands in for the built module: the detached child is a
// fake spawn, so the path is never imported.
vi.mock('../check.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../check.js')>();
  return {
    ...actual,
    scheduleAgentCliCheck: (options: Parameters<typeof actual.scheduleAgentCliCheck>[0] = {}) =>
      actual.scheduleAgentCliCheck({ checkPath: '/fake/dist/features/agent-cli-updates/check.js', ...options }),
  };
});

const ENV_NAMES = ['CLAUDE_CONFIG_DIR', 'OMC_AGENT_CLI_UPDATE_CHECK', 'OMC_HOOK_BACKGROUND_CHILD'] as const;

describe('agent CLI version check scheduled by omc team start', () => {
  const originalCwd = process.cwd();
  const saved: Record<string, string | undefined> = {};
  const dirs: string[] = [];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    const configDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-cli-callers-config-')));
    const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-cli-callers-team-')));
    dirs.push(configDir, workspace);
    execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'ignore' });
    process.chdir(workspace);
    process.env.CLAUDE_CONFIG_DIR = configDir;

    runtimeV2Mocks.isRuntimeV2Enabled.mockReturnValue(true);
    runtimeV2Mocks.findActiveTeamsV2.mockResolvedValue([]);
    runtimeV2Mocks.startTeamV2.mockResolvedValue({
      teamName: 'version-team',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 2 },
      startupFailures: [],
    });
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(null);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    checkChildren.spawns.splice(0);
    logSpy.mockRestore();
    errorSpy.mockRestore();
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  it('records the agents of a started team and starts the check when the switch is on', async () => {
    process.env.OMC_AGENT_CLI_UPDATE_CHECK = '1';
    const { teamCommand } = await import('../../../cli/commands/team.js');

    await teamCommand(['2:codex', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    const state = readAgentCliUpdateState();
    expect(Object.keys(state.used)).toEqual(['codex']);
    expect(state.checkedAt).toEqual(expect.any(Number));
    expect(checkChildren.spawns).toHaveLength(1);
  });

  it('records a team of claude only and starts no check, as claude has no release source', async () => {
    process.env.OMC_AGENT_CLI_UPDATE_CHECK = '1';
    const { teamCommand } = await import('../../../cli/commands/team.js');

    await teamCommand(['2:claude', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    const state = readAgentCliUpdateState();
    expect(Object.keys(state.used)).toEqual(['claude']);
    expect(state.checkedAt).toBeUndefined();
    expect(checkChildren.spawns).toEqual([]);
  });

  it('records nothing and starts no check when the switch is off', async () => {
    const { teamCommand } = await import('../../../cli/commands/team.js');

    await teamCommand(['2:claude', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(existsSync(agentCliUpdateStatePath())).toBe(false);
    expect(checkChildren.spawns).toEqual([]);
  });

  it('records nothing for a dry run, even with the switch on', async () => {
    process.env.OMC_AGENT_CLI_UPDATE_CHECK = '1';
    const { teamCommand } = await import('../../../cli/commands/team.js');

    await teamCommand(['2:claude', '--dry-run', '--json', '--task', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
    expect(existsSync(agentCliUpdateStatePath())).toBe(false);
    expect(checkChildren.spawns).toEqual([]);
  });
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeV2Mocks = vi.hoisted(() => ({
  isRuntimeV2Enabled: vi.fn(() => true),
  startTeamV2: vi.fn(),
  monitorTeamV2: vi.fn(),
  findActiveTeamsV2: vi.fn(async () => []),
}));

vi.mock('../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../team/runtime-v2.js')>();
  return {
    ...actual,
    isRuntimeV2Enabled: runtimeV2Mocks.isRuntimeV2Enabled,
    startTeamV2: runtimeV2Mocks.startTeamV2,
    monitorTeamV2: runtimeV2Mocks.monitorTeamV2,
    findActiveTeamsV2: runtimeV2Mocks.findActiveTeamsV2,
  };
});

import { teamCommand } from '../../cli/commands/team.js';

// Auto-merge runs in a detached service that merges into the leader's branch, so a checkout without a branch has nothing to
// merge into: the start must be refused before startTeamV2 runs.
describe('[D215-N1][D212-N1] --auto-merge without a leader branch is refused before the team starts', () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = mkdtempSync(join(tmpdir(), 'omc-automerge-'));
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    runtimeV2Mocks.isRuntimeV2Enabled.mockReturnValue(true);
    runtimeV2Mocks.findActiveTeamsV2.mockResolvedValue([]);
    runtimeV2Mocks.startTeamV2.mockResolvedValue({
      teamName: 'powiad',
      sessionName: 'powiad-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1 },
      startupFailures: [],
    });
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue({
      teamName: 'powiad',
      phase: 'complete',
      workers: [],
      nonReportingWorkers: [],
      tasks: { total: 0, pending: 0, blocked: 0, in_progress: 0, completed: 0, failed: 0 },
    });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
  });

  it.each([
    ['[D215-N1] the --auto-merge flag', ['1:claude', '--auto-merge', 'zadanie'], ''],
    ['[D212-N1] OMC_TEAMS_AUTO_MERGE=1', ['1:claude', 'zadanie'], '1'],
  ])('%s does not call startTeamV2 on a detached HEAD', async (_name, args, env) => {
    vi.stubEnv('OMC_TEAMS_AUTO_MERGE', env);
    git('checkout', '-q', '--detach');
    await teamCommand(args);
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('a non-detached leader branch is required');
  });
});

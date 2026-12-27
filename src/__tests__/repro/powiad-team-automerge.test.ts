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

// Expected behaviour (doradca-sonnet, 2026-12-25): with claude workers the merge orchestrator dies with the
// starting process, so `--auto-merge` must be refused before startTeamV2 runs, not start a team that never merges.
describe('[D215-N1][D212-N1] --auto-merge with claude workers is refused before the team starts', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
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
  });

  it('[D215-N1] the --auto-merge flag with a claude worker does not call startTeamV2', async () => {
    await teamCommand(['1:claude', '--auto-merge', 'zadanie']);
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('[D212-N1] OMC_TEAMS_AUTO_MERGE=1 with a claude worker does not call startTeamV2', async () => {
    vi.stubEnv('OMC_TEAMS_AUTO_MERGE', '1');
    await teamCommand(['1:claude', 'zadanie']);
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });
});

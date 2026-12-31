import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalTeam } from '../../../team/local-teams.js';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { TeamConfig, TeamTask } from '../../../team/types.js';
import { writeTeamHistory } from '../../../team/team-history.js';
import type { TeamHistoryRecord } from '../../../team/team-history.js';

const mocks = vi.hoisted(() => ({
  readLocalTeams: vi.fn(),
  listTeamHistory: vi.fn(),
  readTeamHistory: vi.fn(),
}));

vi.mock('../../../team/local-teams.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../team/local-teams.js')>()),
  readLocalTeams: mocks.readLocalTeams,
}));

vi.mock('../../../team/team-history.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../team/team-history.js')>()),
  listTeamHistory: mocks.listTeamHistory,
  readTeamHistory: mocks.readTeamHistory,
}));

function closed(overrides: Partial<TeamHistoryRecord> = {}): TeamHistoryRecord {
  return {
    schema_version: 1,
    instance_id: 'iid-closed',
    team_name: 'add-search',
    cwd: process.cwd(),
    created_at: '2026-12-29T20:00:00.000Z',
    closed_at: '2026-12-29T21:10:00.000Z',
    closed_by: 'command',
    forced: false,
    workers: [],
    tasks: [],
    tasks_omitted: 0,
    ...overrides,
  };
}

function open(overrides: Partial<Pick<LocalTeam, 'instance_id' | 'team_name' | 'cwd'>> = {}): LocalTeam {
  return {
    instance_id: 'iid-open',
    team_name: 'fix-login',
    cwd: process.cwd(),
    team_state_root: `${process.cwd()}/.omc/state/team/fix-login`,
    created_at: '2026-12-30T09:02:00.000Z',
    config: { worker_count: 3 },
    ...overrides,
  } as unknown as LocalTeam;
}

describe('omc team list and show', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const output = (): string => logSpy.mock.calls.flat().join('\n');

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.readLocalTeams.mockResolvedValue({ teams: [], unreadable: [] });
    mocks.listTeamHistory.mockReturnValue([]);
    mocks.readTeamHistory.mockReturnValue([]);
    process.exitCode = 0;
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  it('lists a team once, as open, when its closed record has the same instance id', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readLocalTeams.mockResolvedValue({ teams: [open({ instance_id: 'iid-1' })], unreadable: [] });
    mocks.listTeamHistory.mockReturnValue([
      closed({ instance_id: 'iid-1', team_name: 'fix-login' }),
      closed({ instance_id: 'iid-2', team_name: 'add-search' }),
    ]);

    await teamCommand(['list']);

    expect(output().split('fix-login').length - 1).toBe(1);
    expect(output()).toContain('closed (1)');
    expect(output()).toContain('add-search');
  });

  it('prints no closed section when nothing was recorded', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readLocalTeams.mockResolvedValue({ teams: [open()], unreadable: [] });

    await teamCommand(['list']);

    expect(output()).toContain('fix-login');
    expect(output()).not.toContain('closed');
  });

  it('shows the 10 newest closed teams, and all of them with --all', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.listTeamHistory.mockReturnValue(
      Array.from({ length: 14 }, (_, i) => closed({ instance_id: `iid-${i}`, team_name: `team-${i}` })),
    );

    await teamCommand(['list']);
    expect(output()).toContain('closed (10 of 14, --all shows the rest)');
    expect(output()).not.toContain('team-13');

    logSpy.mockClear();
    await teamCommand(['list', '--all']);
    expect(output()).toContain('closed (14)');
    expect(output()).toContain('team-13');
  });

  it('prints an unreadable team with its reason', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readLocalTeams.mockResolvedValue({
      teams: [],
      unreadable: [{ team_name: 'old', cwd: '/home/me/shop', reason: 'the team state is damaged' }],
    });

    await teamCommand(['list']);

    expect(output()).toContain('unreadable');
    expect(output()).toContain('the team state is damaged');
  });

  it('prints names from disk with terminal controls escaped', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.listTeamHistory.mockReturnValue([closed({ team_name: 'evil\x1b[2Jname' })]);

    await teamCommand(['list']);

    expect(output()).not.toContain('\x1b');
    expect(output()).toContain('evil\\x1b[2Jname');
  });

  it('prints the list as JSON with the closed total', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.listTeamHistory.mockReturnValue([closed()]);

    await teamCommand(['list', '--json']);

    const parsed = JSON.parse(output());
    expect(parsed.open).toEqual([]);
    expect(parsed.closed).toHaveLength(1);
    expect(parsed.closed_total).toBe(1);
  });

  it('rejects an unknown option for list with exit code 1', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['list', '--bogus']);

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown option'));
    expect(process.exitCode).toBe(1);
  });

  it('shows the record of a closed team', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readTeamHistory.mockReturnValue([closed({ instance_id: 'iid-c', team_name: 'add-search', closed_by: 'command' })]);

    await teamCommand(['show', 'add-search']);

    expect(mocks.readTeamHistory).toHaveBeenCalledWith(process.cwd(), 'add-search');
    expect(output()).toContain('team=add-search instance_id=iid-c');
    expect(output()).toContain('closed_by=command');
    expect(output()).not.toContain('older teams');
    expect(process.exitCode).toBe(0);
  });

  it('shows the status and the quoted title of each task of a closed team', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readTeamHistory.mockReturnValue([closed({
      team_name: 'add-search',
      tasks: [{ id: '1', title: 'say "hi" in the box', status: 'completed', worker: 'worker-1', branch: null, commit: null, completed_at: null, outcome: null }],
      tasks_omitted: 0,
    })]);

    await teamCommand(['show', 'add-search']);

    expect(output()).toContain('  task=1 status=completed title="say \\"hi\\" in the box" worker=worker-1');
    expect(output()).not.toContain('more tasks are not in the record');
  });

  it('says how many tasks a closed team record leaves out', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readTeamHistory.mockReturnValue([closed({
      team_name: 'add-search',
      tasks: [{ id: '1', title: 'add search box', status: 'completed', worker: 'worker-1', branch: null, commit: null, completed_at: null, outcome: null }],
      tasks_omitted: 3,
    })]);

    await teamCommand(['show', 'add-search']);

    expect(output()).toContain('  task=1 status=completed title="add search box"');
    expect(output()).toContain('  3 more tasks are not in the record');
  });

  it('points a live team to its status command instead of a record', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readLocalTeams.mockResolvedValue({ teams: [open()], unreadable: [] });

    await teamCommand(['show', 'fix-login']);

    expect(output()).toContain('The team is still open: omc team status fix-login');
    expect(mocks.readTeamHistory).not.toHaveBeenCalled();
  });

  it('shows the newest of several teams with one name and lists the older ids', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readTeamHistory.mockReturnValue([
      closed({ instance_id: 'iid-3', team_name: 'add-search' }),
      closed({ instance_id: 'iid-2', team_name: 'add-search' }),
      closed({ instance_id: 'iid-1', team_name: 'add-search' }),
    ]);

    await teamCommand(['show', 'add-search']);

    expect(output()).toContain('team=add-search instance_id=iid-3');
    expect(output()).toContain('2 older teams with this name: iid-2, iid-1');
  });

  it('shows the closed record of this project before an open team of another project with the same name', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readLocalTeams.mockResolvedValue({
      teams: [open({ instance_id: 'iid-open', team_name: 'add-search', cwd: '/elsewhere/shop' })],
      unreadable: [],
    });
    mocks.readTeamHistory.mockReturnValue([closed({ instance_id: 'iid-closed-here', team_name: 'add-search' })]);

    await teamCommand(['show', 'add-search']);

    expect(output()).toContain('team=add-search instance_id=iid-closed-here');
    expect(output()).not.toContain('still open');
    expect(process.exitCode).toBe(0);
  });

  it('points to the other project when the only team of that name is open there', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readLocalTeams.mockResolvedValue({
      teams: [open({ instance_id: 'iid-open', team_name: 'add-search', cwd: '/elsewhere/shop' })],
      unreadable: [],
    });

    await teamCommand(['show', 'add-search']);

    expect(output()).toContain('The team is still open: omc team status add-search (run it in /elsewhere/shop)');
    expect(process.exitCode).toBe(0);
  });

  it('rejects a second positional argument to show with Usage and exit code 1', async () => {
    const { teamCommand } = await import('../team.js');
    mocks.readTeamHistory.mockReturnValue([closed({ team_name: 'add-search' })]);

    await teamCommand(['show', 'add-search', 'fix-login']);

    expect(errorSpy).toHaveBeenCalledWith('Usage: omc team show <team-name|instance-id> [--json]');
    expect(mocks.readTeamHistory).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('reports a team that is neither open nor closed with exit code 1', async () => {
    const { teamCommand } = await import('../team.js');

    await teamCommand(['show', 'ghost']);

    expect(errorSpy).toHaveBeenCalledWith('No open or closed team named ghost in this project.');
    expect(process.exitCode).toBe(1);
  });
});

describe('team history title masking', () => {
  it('masks a secret in a task title before the record is written', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-title-mask-'));
    const previousStateDir = process.env.OMC_STATE_DIR;
    const previousHistory = process.env.OMC_TEAM_HISTORY;
    process.env.OMC_STATE_DIR = join(root, 'state');
    process.env.OMC_TEAM_HISTORY = '1';
    try {
      const path = writeTeamHistory({
        cwd: root,
        instanceId: '11111111-1111-4111-8111-111111111111',
        config: { name: 'add-search', created_at: '2026-12-30T10:00:00.000Z', workers: [] } as unknown as TeamConfig,
        tasks: [{
          id: '1',
          subject: 'Rotate sk-AbCdEfGh1Jk2Lm3Np4Qr5St6Uv7Wx8 in the search box',
          status: 'completed',
          created_at: '2026-12-30T10:00:00.000Z',
        } as unknown as TeamTask],
        closedBy: 'command',
        forced: false,
      });
      expect(path).not.toBeNull();
      const record = JSON.parse(readFileSync(path as string, 'utf-8'));
      expect(record.tasks[0].title).not.toContain('AbCdEfGh1Jk2Lm3Np4Qr5St6Uv7Wx8');
    } finally {
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      if (previousHistory === undefined) delete process.env.OMC_TEAM_HISTORY;
      else process.env.OMC_TEAM_HISTORY = previousHistory;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

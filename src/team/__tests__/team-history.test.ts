import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { reserveTeamInstance } from '../team-instance.js';
import { canonicalTeamOmcRoot, teamStateRoot } from '../state-paths.js';
import {
  listTeamHistory,
  readTeamHistory,
  recordRetiredWorker,
  teamHistoryEnabled,
  writeTeamHistory,
} from '../team-history.js';
import type { TeamConfig, TeamTask, WorkerInfo } from '../types.js';

const TEAM_INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const RETIRED_BRANCH = 'omc/shutdown-history/worker1';
const tmuxServerIdentity = {
  socket_path: '/tmp/omc-test-tmux.sock',
  server_pid: 4242,
  process_started_at: 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
};

const tmuxMocks = vi.hoisted(() => ({
  killTeamSession: vi.fn(async () => true),
  killWorkerPanes: vi.fn(async () => undefined),
  killOwnedWorkerPane: vi.fn(async () => undefined),
  observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
  getOwnedWorkerLiveness: vi.fn(async () => 'dead' as const),
  verifyTeamTargetOwnership: vi.fn(async () => ({ kind: 'owned' as const })),
  observeTeamSessionTargetPresence: vi.fn(async () => ({ kind: 'owned' as const })),
}));

vi.mock('../tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tmux-session.js')>();
  return { ...actual, ...tmuxMocks };
});

async function shutdownTeam(teamName: string, cwd: string, closedBy?: 'command' | 'api') {
  const { shutdownTeamV2 } = await import('../runtime-v2.js');
  return shutdownTeamV2(teamName, cwd, { timeoutMs: 0, closedBy });
}

function teamConfig(teamName: string, workers: WorkerInfo[] = []): TeamConfig {
  return {
    name: teamName,
    instance_id: TEAM_INSTANCE_ID,
    task: 'demo',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: workers.length,
    max_workers: 20,
    workers,
    created_at: '2026-12-30T10:00:00.000Z',
    tmux_session: `${teamName}:0`,
    tmux_server_identity: tmuxServerIdentity,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    next_task_id: 1,
  } as TeamConfig;
}

function worker(name: string, patch: Partial<WorkerInfo> = {}): WorkerInfo {
  return { name, index: 1, role: 'claude', assigned_tasks: [], worker_cli: 'claude', ...patch } as WorkerInfo;
}

function task(id: string, patch: Partial<TeamTask> = {}): TeamTask {
  return {
    id,
    subject: `task ${id}`,
    description: 'SECRET-BODY',
    status: 'completed',
    created_at: '2026-12-30T10:00:00.000Z',
    completed_at: '2026-12-30T10:30:00.000Z',
    result: `result of ${id}`,
    ...patch,
  } as TeamTask;
}

function historyDir(cwd: string): string {
  return join(canonicalTeamOmcRoot(cwd), 'state', 'team-history');
}

describe('teamHistoryEnabled', () => {
  it.each([
    ['1', true],
    ['0', false],
    ['true', false],
    [' 1', false],
    ['', false],
  ])('OMC_TEAM_HISTORY=%j enables the history: %s', (value, enabled) => {
    expect(teamHistoryEnabled({ OMC_TEAM_HISTORY: value })).toBe(enabled);
  });

  it('is off when the variable is unset', () => {
    expect(teamHistoryEnabled({})).toBe(false);
  });
});

describe('team history record', () => {
  let repoDir: string;
  let previousStateDir: string | undefined;
  let previousHistory: string | undefined;

  beforeEach(() => {
    previousStateDir = process.env.OMC_STATE_DIR;
    previousHistory = process.env.OMC_TEAM_HISTORY;
    repoDir = mkdtempSync(join(homedir(), 'omc-team-history-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
    process.env.OMC_STATE_DIR = join(repoDir, '.omc-state');
    delete process.env.OMC_TEAM_HISTORY;
    tmuxMocks.killTeamSession.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    if (previousHistory === undefined) delete process.env.OMC_TEAM_HISTORY;
    else process.env.OMC_TEAM_HISTORY = previousHistory;
    rmSync(repoDir, { recursive: true, force: true });
  });

  /** Reserves the instance and writes the config of a team with no workers left, as a shutdown finds it. */
  async function openTeam(teamName: string): Promise<string> {
    await reserveTeamInstance({ teamName, cwd: repoDir, instanceId: TEAM_INSTANCE_ID });
    const teamRoot = teamStateRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify(teamConfig(teamName)), 'utf-8');
    return teamRoot;
  }

  function writeTaskFiles(teamRoot: string, tasks: TeamTask[]): void {
    mkdirSync(join(teamRoot, 'tasks'), { recursive: true });
    for (const t of tasks) writeFileSync(join(teamRoot, 'tasks', `${t.id}.json`), JSON.stringify(t), 'utf-8');
  }

  it('writes the record of a closed team: its tasks, its retired worker and the closing reason', async () => {
    process.env.OMC_TEAM_HISTORY = '1';
    const teamName = 'shutdown-history';
    const teamRoot = await openTeam(teamName);
    recordRetiredWorker(teamName, repoDir, worker('worker1', { worktree_branch: RETIRED_BRANCH }));
    writeTaskFiles(teamRoot, [
      task('1', { owner: 'worker1', metadata: { worktree_completion_commit: 'abc1234' } }),
      task('2'),
    ]);

    await expect(shutdownTeam(teamName, repoDir, 'command')).resolves.toEqual({ outcome: 'cleaned' });

    expect(existsSync(teamRoot)).toBe(false);
    const [record] = readTeamHistory(repoDir, teamName);
    expect(record).toMatchObject({
      schema_version: 1,
      instance_id: TEAM_INSTANCE_ID,
      team_name: teamName,
      closed_by: 'command',
      forced: false,
      tasks_omitted: 0,
    });
    expect(record.workers).toEqual([
      expect.objectContaining({ name: 'worker1', branch: RETIRED_BRANCH, retired_at: expect.any(String) }),
    ]);
    expect(record.tasks[0]).toMatchObject({
      id: '1', title: 'task 1', status: 'completed', worker: 'worker1',
      branch: RETIRED_BRANCH, commit: 'abc1234', outcome: 'result of 1',
    });
    expect(record.tasks[1]).toMatchObject({ id: '2', worker: null, branch: null, commit: null });
    expect(existsSync(join(historyDir(repoDir), `${TEAM_INSTANCE_ID}.json`))).toBe(true);
  });

  it('names a task owner branch from its retired record and gives an owner with no record no branch', () => {
    process.env.OMC_TEAM_HISTORY = '1';
    recordRetiredWorker('branch-team', repoDir, worker('worker-b', { worktree_branch: 'omc/branch-team/worker-b' }));
    const path = writeTeamHistory({
      cwd: repoDir,
      instanceId: TEAM_INSTANCE_ID,
      config: teamConfig('branch-team'),
      tasks: [task('1', { owner: 'worker-a' }), task('2', { owner: 'worker-b' })],
      closedBy: 'unknown',
      forced: true,
    });

    expect(path).toBe(join(historyDir(repoDir), `${TEAM_INSTANCE_ID}.json`));
    const [record] = readTeamHistory(repoDir, 'branch-team');
    expect(record.tasks.map((t) => t.branch)).toEqual([null, 'omc/branch-team/worker-b']);
    expect(record.workers).toEqual([
      expect.objectContaining({ name: 'worker-b', provider: 'claude', branch: 'omc/branch-team/worker-b' }),
    ]);
    expect(record.forced).toBe(true);
  });

  it('takes the branch of a name that is both retired and present from the retired worker only for a task finished before its retirement', () => {
    process.env.OMC_TEAM_HISTORY = '1';
    recordRetiredWorker('reuse-team', repoDir, worker('worker-b', { worktree_branch: 'omc/old' }));
    const retiredRecord = JSON.parse(
      readFileSync(join(teamStateRoot(repoDir, 'reuse-team'), 'retired-workers', 'worker-b.json'), 'utf-8'),
    );
    const retiredAt = Date.parse(retiredRecord.retired_at);
    writeTeamHistory({
      cwd: repoDir,
      instanceId: TEAM_INSTANCE_ID,
      config: teamConfig('reuse-team', [worker('worker-b', { worktree_branch: 'omc/new' })]),
      tasks: [
        task('1', { owner: 'worker-b', completed_at: new Date(retiredAt - 1000).toISOString() }),
        task('2', { owner: 'worker-b', completed_at: new Date(retiredAt + 1000).toISOString() }),
      ],
      closedBy: 'unknown',
      forced: false,
    });

    const [record] = readTeamHistory(repoDir, 'reuse-team');
    expect(record.tasks.map((t) => t.branch)).toEqual(['omc/old', 'omc/new']);
  });

  it('keeps the description out of the record and cuts the title and the outcome to their limits', () => {
    process.env.OMC_TEAM_HISTORY = '1';
    writeTeamHistory({
      cwd: repoDir,
      instanceId: TEAM_INSTANCE_ID,
      config: teamConfig('body-team'),
      tasks: [task('1', { description: 'SECRET-BODY', subject: 'y'.repeat(250), result: 'x'.repeat(600) })],
      closedBy: 'unknown',
      forced: false,
    });

    const raw = readFileSync(join(historyDir(repoDir), `${TEAM_INSTANCE_ID}.json`), 'utf-8');
    expect(raw).not.toContain('SECRET-BODY');
    const [record] = readTeamHistory(repoDir, 'body-team');
    expect(record.tasks[0].title).toHaveLength(200);
    expect(record.tasks[0].outcome).toHaveLength(500);
  });

  it('keeps the 50 newest records of the project', () => {
    process.env.OMC_TEAM_HISTORY = '1';
    vi.useFakeTimers({ toFake: ['Date'] });
    const base = Date.UTC(2026, 11, 1);
    const ids = Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    ids.forEach((id, i) => {
      vi.setSystemTime(base + i * 60_000);
      writeTeamHistory({ cwd: repoDir, instanceId: id, config: teamConfig('prune-team'), tasks: [], closedBy: 'unknown', forced: false });
    });

    const kept = listTeamHistory(repoDir).map((r) => r.instance_id);
    expect(kept).toHaveLength(50);
    expect(kept).not.toContain(ids[0]);
    expect(kept).toContain(ids[50]);
    expect(readdirSync(historyDir(repoDir))).toHaveLength(50);
  });

  it.each([['unset', undefined], ['0', '0'], ['true', 'true']])(
    'writes no file when OMC_TEAM_HISTORY is %s, and the team still closes',
    async (_label, value) => {
      if (value === undefined) delete process.env.OMC_TEAM_HISTORY;
      else process.env.OMC_TEAM_HISTORY = value;
      const teamName = 'gated-team';
      const teamRoot = await openTeam(teamName);
      writeTaskFiles(teamRoot, [task('1', { owner: 'worker1' })]);
      recordRetiredWorker(teamName, repoDir, worker('worker1', { worktree_branch: RETIRED_BRANCH }));
      expect(writeTeamHistory({
        cwd: repoDir, instanceId: TEAM_INSTANCE_ID, config: teamConfig(teamName), tasks: [], closedBy: 'unknown', forced: false,
      })).toBeNull();
      expect(existsSync(join(teamStateRoot(repoDir, teamName), 'retired-workers'))).toBe(false);

      await expect(shutdownTeam(teamName, repoDir)).resolves.toEqual({ outcome: 'cleaned' });

      expect(existsSync(teamRoot)).toBe(false);
      expect(existsSync(historyDir(repoDir))).toBe(false);
      expect(listTeamHistory(repoDir)).toEqual([]);
    },
  );

  it('closes the team and reports it when the record cannot be written', async () => {
    process.env.OMC_TEAM_HISTORY = '1';
    const teamName = 'blocked-history';
    const teamRoot = await openTeam(teamName);
    writeTaskFiles(teamRoot, [task('1')]);
    mkdirSync(join(canonicalTeamOmcRoot(repoDir), 'state'), { recursive: true });
    writeFileSync(historyDir(repoDir), 'not a directory', 'utf-8');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await expect(shutdownTeam(teamName, repoDir)).resolves.toEqual({ outcome: 'cleaned' });

    expect(existsSync(teamRoot)).toBe(false);
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(
      '[team/runtime-v2] team history not written:',
    );
  });
});

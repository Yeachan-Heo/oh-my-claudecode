import { vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { reserveTeamInstance } from '../../team-instance.js';
import { teamStateRoot } from '../../state-paths.js';

export const TEAM_INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
export const REPLACEMENT_INSTANCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const FINAL_DISPOSAL_AUTHORIZATION = {
  protocol: 'caller-owned-final-state-v1' as const,
  providers: 'disposed' as const,
  panes: 'disposed' as const,
  worktrees: 'disposed' as const,
};

export function fixtureProcessStartIdentity(): string {
  if (process.platform === 'darwin') return 'darwin:1:0';
  if (process.platform === 'linux') return 'linux:1';
  if (process.platform === 'win32') return 'win32:1';
  return `${process.platform}:fixture`;
}

const mocks = vi.hoisted(() => {
  const tmuxServerIdentity = {
    socket_path: '/tmp/omc-test-tmux.sock',
    server_pid: 4242,
    process_started_at: process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
  };
  const getWorkerLiveness = vi.fn(async (_paneId?: string): Promise<'alive' | 'dead' | 'unknown'> => 'alive');
  return {
    tmuxServerIdentity,
    getWorkerLiveness,
    getOwnedWorkerLiveness: vi.fn(async (ownership: { provider: string; tmuxServerIdentity?: typeof tmuxServerIdentity }) => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown' as const;
      return getWorkerLiveness();
    }),
    captureOwnedTeamPane: vi.fn(async () => '> \n'),
    execFile: vi.fn(),
    tmuxExecAsync: vi.fn(),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: mocks.execFile,
  };
});

vi.mock('../../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExecAsync: mocks.tmuxExecAsync,
  };
});

vi.mock('../../tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tmux-session.js')>();
  return {
    ...actual,
    getWorkerLiveness: mocks.getWorkerLiveness,
    getOwnedWorkerLiveness: mocks.getOwnedWorkerLiveness,
    captureOwnedTeamPane: mocks.captureOwnedTeamPane,
  };
});

/**
 * Makes `cwd` a git repository before any team state is written there. Outside a repository the state goes to the HOME that the
 * whole test run shares, so one test's reservation or config is seen by the next test.
 */
function initTeamRepo(cwd: string): void {
  if (!existsSync(join(cwd, '.git'))) execFileSync('git', ['init', '-q'], { cwd, stdio: 'ignore' });
  clearWorktreeCache();
}

export function createMonitorFixture(getCwd: () => string) {
  let restoreFixtureEnv: (() => void) | undefined;

  function isolateFixtureRoot(root: string): void {
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousOmcStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    delete process.env.OMC_STATE_DIR;
    restoreFixtureEnv = () => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousOmcStateDir;
    };
  }

  const beforeEachSetup = () => {
    vi.resetModules();
    mocks.getWorkerLiveness.mockReset();
    mocks.getOwnedWorkerLiveness.mockReset();
    mocks.captureOwnedTeamPane.mockReset();
    mocks.execFile.mockReset();
    mocks.tmuxExecAsync.mockReset();
    mocks.getWorkerLiveness.mockResolvedValue('alive');
    mocks.getOwnedWorkerLiveness.mockImplementation(async (ownership: {
      provider: string;
      tmuxServerIdentity?: typeof mocks.tmuxServerIdentity;
    }) => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return mocks.getWorkerLiveness();
    });
    mocks.captureOwnedTeamPane.mockImplementation(async () => {
      const captured = await mocks.tmuxExecAsync(['capture-pane']);
      return typeof captured?.stdout === 'string' ? captured.stdout : '';
    });
    mocks.execFile.mockImplementation((_cmd: string, args: string[], cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      if (args[0] === 'capture-pane') {
        cb(null, '> \n', '');
        return;
      }
      cb(null, '', '');
    });
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => {
      if (args[0] === 'capture-pane') {
        return { stdout: '> \n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
  };

  const afterEachCleanup = async () => {
    restoreFixtureEnv?.();
    restoreFixtureEnv = undefined;
    const cwd = getCwd();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  };

  async function writeConfigAndTask(
    taskStatus: 'pending' | 'in_progress' = 'pending',
    instanceId = TEAM_INSTANCE_ID,
    reserve = true,
    workerCli?: string,
  ): Promise<void> {
    const cwd = getCwd();
    initTeamRepo(cwd);
    if (reserve) await reserveTeamInstance({ teamName: 'demo-team', cwd, instanceId });
    const teamRoot = teamStateRoot(cwd, 'demo-team');
    await mkdir(join(teamRoot, 'tasks'), { recursive: true });
    await mkdir(join(teamRoot, 'workers', 'worker-1'), { recursive: true });
    await writeFile(join(teamRoot, 'config.json'), JSON.stringify({
      name: 'demo-team',
      instance_id: instanceId,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-1',
        index: 1,
        role: 'claude',
        assigned_tasks: ['1'],
        pane_id: '%2',
        working_dir: cwd,
        ...(workerCli ? { worker_cli: workerCli } : {}),
      }],
      created_at: new Date().toISOString(),
      tmux_session: 'demo-session:0',
      tmux_server_identity: mocks.tmuxServerIdentity,
      leader_pane_id: '%1',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 2,
      team_state_root: teamRoot,
      workspace_mode: 'single',
    }, null, 2), 'utf-8');
    await writeFile(join(teamRoot, 'tasks', '1.json'), JSON.stringify({
      id: '1',
      subject: 'Demo task',
      description: 'Investigate a worker stall',
      status: taskStatus,
      owner: taskStatus === 'in_progress' ? 'worker-1' : undefined,
      created_at: new Date().toISOString(),
    }, null, 2), 'utf-8');
  }

  return {
    mocks,
    isolateFixtureRoot,
    writeConfigAndTask,
    beforeEach: beforeEachSetup,
    afterEach: afterEachCleanup,
  };
}

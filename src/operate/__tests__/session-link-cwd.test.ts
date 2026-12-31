import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { operateStart } from '../../cli/commands/operate.js';
import { tmuxExec } from '../../cli/tmux-utils.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { runOperate } from '../loop.js';
import { callerTmuxSocket, findSessionForPane, respawnPane } from '../session-link.js';
import { createOperateState, saveOperateState } from '../state.js';
import { makeRepo, TEST_TMUX_SOCKET } from './helpers.js';

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return { ...actual, tmuxExec: vi.fn(), tmuxSpawn: vi.fn() };
});

vi.mock('../loop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../loop.js')>()),
  runOperate: vi.fn(),
}));

const tmuxExecMock = vi.mocked(tmuxExec);

describe('session link: respawn resumes in the directory the session ran in', () => {
  let repo: string;
  let omcRoot: string;

  beforeEach(() => {
    repo = makeRepo('session-link-cwd');
    omcRoot = getOmcRoot(repo);
    tmuxExecMock.mockReset().mockImplementation((args: string[]) => (args.includes('display-message') ? '4242\n' : ''));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('takes the cwd from the session start marker and restarts the pane there with respawn-pane -c', () => {
    // A marker as scripts/session-start.mjs writes it: the session's directory is recorded next to its pane.
    const dir = join(omcRoot, 'state', 'sessions', 'sess-cwd');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'session-started.json'),
      JSON.stringify({
        session_id: 'sess-cwd',
        started_at: '2026-06-01T10:00:00.000Z',
        cwd: '/work/projekt',
        tmux_pane: '%7',
        tmux_socket: TEST_TMUX_SOCKET,
      }),
    );
    const found = findSessionForPane(omcRoot, '%7', TEST_TMUX_SOCKET, { programStartedAt: () => null });
    if (!found.ok) throw new Error(found.reason);
    expect(found.link.cwd).toBe('/work/projekt');

    respawnPane(found.link.paneId, found.link.sessionId, found.link.tmuxSocket, found.link.cwd);
    expect(tmuxExecMock).toHaveBeenCalledWith(
      ['-S', TEST_TMUX_SOCKET, 'respawn-pane', '-k', '-c', '/work/projekt', '-t', '%7', 'claude --resume sess-cwd'],
      expect.anything(),
    );
  });
});

describe('operate start --restart: a pane whose marker is gone resumes in the directory of the previous run', () => {
  let repo: string;
  let omcRoot: string;

  beforeEach(() => {
    repo = makeRepo('operate-restart-cwd');
    omcRoot = getOmcRoot(repo);
    tmuxExecMock.mockReset().mockImplementation((args: string[]) => (args.includes('display-message') ? '4242\n' : ''));
    vi.mocked(runOperate).mockReset().mockImplementation(async (state) => ({ ...state, status: 'complete' }));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('hands the loop the cwd the previous run recorded, when the session start marker was removed', async () => {
    // The previous run drove pane %7 and recorded the directory its session ran in. SessionEnd removed the marker of that
    // session when claude exited normally, so the pane is linked from the previous run.
    const socket = callerTmuxSocket();
    saveOperateState(
      omcRoot,
      createOperateState(
        {
          goal: 'Finish the first goal',
          paneId: '%7',
          panePid: '4242',
          tmuxSocket: socket,
          sessionId: 'sess-cwd',
          transcriptPath: null,
          cwd: '/work/projekt',
          maxIterations: 10,
          maxRepairsPerClass: 3,
          maxRepairs: 8,
          noFinalize: true,
          restart: false,
        },
        'b2c3d4e6',
      ),
    );

    const code = await operateStart({
      cwd: repo,
      goal: 'Restart with the new goal',
      pane: '%7',
      maxIterations: 10,
      noFinalize: true,
      restart: true,
      detach: false,
      out: () => undefined,
    });

    expect(code).toBe(0);
    expect(vi.mocked(runOperate)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runOperate).mock.calls[0]?.[0]).toMatchObject({
      paneId: '%7',
      sessionId: 'sess-cwd',
      tmuxSocket: socket,
      cwd: '/work/projekt',
    });
  });
});

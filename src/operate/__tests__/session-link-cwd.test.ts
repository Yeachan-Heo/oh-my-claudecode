import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmuxExec } from '../../cli/tmux-utils.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { findSessionForPane, respawnPane } from '../session-link.js';
import { makeRepo, TEST_TMUX_SOCKET } from './helpers.js';

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return { ...actual, tmuxExec: vi.fn(), tmuxSpawn: vi.fn() };
});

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

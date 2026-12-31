import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../callbacks.js', () => ({
  triggerStopCallbacks: vi.fn(async () => undefined),
}));

vi.mock('../../../notifications/index.js', () => ({
  notify: vi.fn(async () => undefined),
  teamWorkerQuiet: () => false,
}));

vi.mock('../../../tools/python-repl/bridge-manager.js', () => ({
  cleanupBridgeSessions: vi.fn(async () => ({
    requestedSessions: 0,
    foundSessions: 0,
    terminatedSessions: 0,
    errors: [],
  })),
}));

const teamCleanupMocks = vi.hoisted(() => ({
  teamReadManifest: vi.fn(async () => null),
  teamReadConfig: vi.fn(async () => null),
  shutdownTeamV2: vi.fn(async () => ({ outcome: 'cleaned' as const })),
}));

vi.mock('../../../team/team-ops.js', async (_importOriginal) => {
  const actual = await vi.importActual<typeof import('../../../team/team-ops.js')>(
    '../../../team/team-ops.js',
  );
  return {
    ...actual,
    teamReadManifest: teamCleanupMocks.teamReadManifest,
    teamReadConfig: teamCleanupMocks.teamReadConfig,
  };
});

vi.mock('../../../team/runtime-v2.js', async (_importOriginal) => {
  const actual = await vi.importActual<typeof import('../../../team/runtime-v2.js')>(
    '../../../team/runtime-v2.js',
  );
  return {
    ...actual,
    shutdownTeamV2: teamCleanupMocks.shutdownTeamV2,
  };
});

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>(
    '../../../lib/worktree-paths.js',
  );
  return {
    ...actual,
    resolveToWorktreeRoot: vi.fn((dir?: string) => dir ?? process.cwd()),
  };
});

vi.mock('../worker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker.js')>()),
  spawnSessionEndWorker: vi.fn(() => true),
}));

import { cleanupSessionOwnedTeams, processSessionEnd } from '../index.js';
import { readSessionEndJob } from '../cleanup-manifest.js';

describe('processSessionEnd team cleanup (#1632)', () => {
  const INSTANCE_A = '11111111-1111-4111-8111-111111111111';
  const INSTANCE_B = '22222222-2222-4222-8222-222222222222';
  let tmpDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  // Production writes the team's state under its team directory when it reserves the team; discovery counts a state-named team only when that directory exists.
  const makeTeamDir = (teamName: string): void => {
    fs.mkdirSync(path.join(tmpDir, '.omc', 'state', 'team', teamName), { recursive: true });
  };
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-session-end-team-cleanup-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    vi.clearAllMocks();
    teamCleanupMocks.teamReadManifest.mockReset();
    teamCleanupMocks.teamReadConfig.mockReset();
    teamCleanupMocks.shutdownTeamV2.mockReset();
    teamCleanupMocks.teamReadManifest.mockResolvedValue(null);
    teamCleanupMocks.teamReadConfig.mockResolvedValue(null);
    teamCleanupMocks.shutdownTeamV2.mockResolvedValue({ outcome: 'cleaned' });
  });

  it('records missing team config as preserved instead of deleting ownership evidence', async () => {
    const sessionId = 'pid-1632-missing-config';
    makeTeamDir('missing-config-team');
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(path.join(teamSessionDir, 'team-state.json'), JSON.stringify({
      active: true, session_id: sessionId, team_name: 'missing-config-team', current_phase: 'team-exec',
    }), 'utf-8');
    teamCleanupMocks.teamReadConfig.mockResolvedValue(null);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId)).resolves.toEqual({
      attempted: ['missing-config-team'], cleaned: [],
      failed: [{ teamName: 'missing-config-team', error: 'team-shutdown-preserved:config_missing_cleanup_evidence' }],
    });
    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it('force-shuts down a session-owned runtime-v2 team from session team state', async () => {
    const sessionId = 'pid-1632-v2';
    makeTeamDir('delivery-team');
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(teamSessionDir, 'team-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, team_name: 'delivery-team', current_phase: 'team-exec' }),
      'utf-8',
    );

    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader_session_id: sessionId,
      workers: [{ name: 'worker-1', pane_id: '%1' }],
    } as never);
    teamCleanupMocks.teamReadManifest.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader: { session_id: sessionId },
    } as never);

    await cleanupSessionOwnedTeams(tmpDir, sessionId);

    expect(teamCleanupMocks.shutdownTeamV2).toHaveBeenCalledWith(
      'delivery-team',
      tmpDir,
      { instanceId: INSTANCE_A, force: true, timeoutMs: 0, closedBy: 'leader-session-ended' },
    );
  });

  it('records a preserved runtime-v2 shutdown as incomplete cleanup', async () => {
    const sessionId = 'pid-1632-v2-preserved';
    makeTeamDir('preserved-team');
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(path.join(teamSessionDir, 'team-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, team_name: 'preserved-team' }), 'utf-8');
    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader_session_id: sessionId,
      workers: [{ name: 'worker-1', pane_id: '%1' }],
    } as never);
    teamCleanupMocks.teamReadManifest.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader: { session_id: sessionId },
    } as never);
    teamCleanupMocks.shutdownTeamV2.mockResolvedValueOnce({
      outcome: 'preserved', reason: 'provider_cleanup_unverified', workers: ['worker-1'],
    } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId)).resolves.toMatchObject({
      cleaned: [],
      failed: [{ teamName: 'preserved-team', error: 'team-shutdown-preserved:provider_cleanup_unverified' }],
    });
  });

  it('preserves a current foreign replacement when an ending-session name hint is stale', async () => {
    const sessionId = 'pid-1632-session-a';
    makeTeamDir('shared-team');
    const foreignSessionId = 'pid-1632-session-b';
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(path.join(teamSessionDir, 'team-state.json'), JSON.stringify({
      active: true, session_id: sessionId, team_name: 'shared-team', current_phase: 'team-exec',
    }), 'utf-8');
    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_B,
      leader_session_id: foreignSessionId,
      workers: [],
    } as never);
    teamCleanupMocks.teamReadManifest.mockResolvedValue({
      instance_id: INSTANCE_B,
      leader: { session_id: foreignSessionId },
    } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId)).resolves.toEqual({
      attempted: ['shared-team'],
      cleaned: [],
      failed: [{ teamName: 'shared-team', error: 'team-shutdown-preserved:session_owner_mismatch' }],
    });
    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it('preserves session-owned V2 state when its immutable instance identity is missing', async () => {
    const sessionId = 'pid-1632-missing-instance';
    makeTeamDir('missing-instance-team');
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(path.join(teamSessionDir, 'team-state.json'), JSON.stringify({
      active: true, session_id: sessionId, team_name: 'missing-instance-team', current_phase: 'team-exec',
    }), 'utf-8');
    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      leader_session_id: sessionId,
      workers: [],
    } as never);
    teamCleanupMocks.teamReadManifest.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader: { session_id: sessionId },
    } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId)).resolves.toEqual({
      attempted: ['missing-instance-team'],
      cleaned: [],
      failed: [{ teamName: 'missing-instance-team', error: 'team-shutdown-preserved:instance_identity_missing' }],
    });
    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it('forwards the captured instance identity when the canonical name is replaced during shutdown', async () => {
    const sessionId = 'pid-1632-captured-instance';
    const teamName = 'replacement-team';
    const configPath = path.join(tmpDir, '.omc', 'state', 'team', teamName, 'config.json');
    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader_session_id: sessionId,
      workers: [],
    } as never);
    teamCleanupMocks.teamReadManifest.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader: { session_id: sessionId },
    } as never);
    teamCleanupMocks.shutdownTeamV2.mockImplementationOnce(async () => {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({
        instance_id: INSTANCE_B,
        workers: [],
      }), 'utf-8');
      const manifestPath = path.join(path.dirname(configPath), 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify({
        instance_id: INSTANCE_B,
        leader: { session_id: 'pid-1632-session-b' },
      }), 'utf-8');
      return { outcome: 'cleaned' };
    });

    // The name arrives as the captured initial team name (worker.ts passes it), so discovery does not read the config first.
    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId, [teamName])).resolves.toEqual({
      attempted: [teamName],
      cleaned: [teamName],
      failed: [],
    });
    expect(teamCleanupMocks.teamReadConfig).toHaveBeenCalledTimes(1);
    expect(teamCleanupMocks.shutdownTeamV2).toHaveBeenCalledWith(
      teamName,
      tmpDir,
      { instanceId: INSTANCE_A, force: true, timeoutMs: 0, closedBy: 'leader-session-ended' },
    );
    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8'))).toMatchObject({
      instance_id: INSTANCE_B,
      workers: [],
    });
    expect(JSON.parse(fs.readFileSync(path.join(path.dirname(configPath), 'manifest.json'), 'utf-8'))).toMatchObject({
      instance_id: INSTANCE_B,
      leader: { session_id: 'pid-1632-session-b' },
    });
  });

  it('preserves a legacy runtime team referenced by the ending session', async () => {
    const sessionId = 'pid-1632-legacy';
    makeTeamDir('legacy-team');
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(teamSessionDir, 'team-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, team_name: 'legacy-team', current_phase: 'team-exec' }),
      'utf-8',
    );

    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      agentTypes: ['codex'],
      tmuxSession: 'legacy-team:0',
      leaderPaneId: '%0',
      tmuxOwnsWindow: false,
    } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId)).resolves.toEqual({
      attempted: ['legacy-team'],
      cleaned: [],
      failed: [{ teamName: 'legacy-team', error: 'team-shutdown-preserved:config_cleanup_unsupported' }],
    });
    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it('preserves a legacy runtime team even when the old shutdown path would report success', async () => {
    const sessionId = 'pid-1632-legacy-failed';
    makeTeamDir('legacy-failed-team');
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(path.join(teamSessionDir, 'team-state.json'), JSON.stringify({
      active: true, session_id: sessionId, team_name: 'legacy-failed-team', current_phase: 'team-exec',
    }), 'utf-8');
    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      agentTypes: ['codex'], tmuxSession: 'legacy-failed-team:0', leaderPaneId: '%0', tmuxOwnsWindow: false,
    } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId)).resolves.toEqual({
      attempted: ['legacy-failed-team'], cleaned: [],
      failed: [{ teamName: 'legacy-failed-team', error: 'team-shutdown-preserved:config_cleanup_unsupported' }],
    });
    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });


  it('preserves initial team names when no manifest ownership evidence remains', async () => {
    const sessionId = 'pid-1632-captured';

    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_A,
      workers: [{ name: 'worker-1', pane_id: '%1' }],
    } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId, ['captured-team'])).resolves.toEqual({
      attempted: ['captured-team'],
      cleaned: [],
      failed: [{ teamName: 'captured-team', error: 'team-shutdown-preserved:session_owner_missing' }],
    });

    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });


  it('rejects unsafe initial team names before invoking cleanup operations', async () => {
    const sessionId = 'pid-1632-unsafe';

    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_A,
      workers: [{ name: 'worker-1', pane_id: '%1' }],
    } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId, ['../../evil', 'bad/name', '..', '', 'safe-team']))
      .resolves.toEqual({
        attempted: ['safe-team'],
        cleaned: [],
        failed: [{ teamName: 'safe-team', error: 'team-shutdown-preserved:session_owner_missing' }],
      });

    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it('only cleans up manifests owned by the ending session', async () => {
    const sessionId = 'pid-1632-owner';
    const otherSessionId = 'pid-1632-other';
    const teamRoot = path.join(tmpDir, '.omc', 'state', 'team');
    fs.mkdirSync(path.join(teamRoot, 'owned-team'), { recursive: true });
    fs.mkdirSync(path.join(teamRoot, 'other-team'), { recursive: true });

    teamCleanupMocks.teamReadManifest.mockImplementation((async (teamName: string) => {
      if (teamName === 'owned-team') {
        return { instance_id: INSTANCE_A, leader: { session_id: sessionId } };
      }
      if (teamName === 'other-team') {
        return { instance_id: INSTANCE_B, leader: { session_id: otherSessionId } };
      }
      return null;
    }) as never);
    teamCleanupMocks.teamReadConfig.mockImplementation((async (teamName: string) => ({
      instance_id: teamName === 'owned-team' ? INSTANCE_A : INSTANCE_B,
      leader_session_id: teamName === 'owned-team' ? sessionId : otherSessionId,
      workers: [{ name: `${teamName}-worker`, pane_id: '%1' }],
    })) as never);

    await cleanupSessionOwnedTeams(tmpDir, sessionId);

    expect(teamCleanupMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(teamCleanupMocks.shutdownTeamV2).toHaveBeenCalledWith(
      'owned-team',
      tmpDir,
      { instanceId: INSTANCE_A, force: true, timeoutMs: 0, closedBy: 'leader-session-ended' },
    );
  });

  it('authorizes cleanup from config.leader_session_id even when the manifest still stores a tmux target', async () => {
    const sessionId = 'pid-1632-claude-owner';
    makeTeamDir('tmux-projected-team');
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(teamSessionDir, 'team-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, team_name: 'tmux-projected-team', current_phase: 'team-exec' }),
      'utf-8',
    );

    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader_session_id: sessionId,
      tmux_session: 'tmux-projected-team:0',
      workers: [{ name: 'worker-1', pane_id: '%1' }],
    } as never);
    teamCleanupMocks.teamReadManifest.mockResolvedValue({
      instance_id: INSTANCE_A,
      tmux_session: 'tmux-projected-team:0',
      leader: { session_id: 'tmux-projected-team:0' },
    } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId)).resolves.toEqual({
      attempted: ['tmux-projected-team'],
      cleaned: ['tmux-projected-team'],
      failed: [],
    });
    expect(teamCleanupMocks.shutdownTeamV2).toHaveBeenCalledWith(
      'tmux-projected-team',
      tmpDir,
      { instanceId: INSTANCE_A, force: true, timeoutMs: 0, closedBy: 'leader-session-ended' },
    );
  });

  it.each(['clear', 'resume'])('keeps the leader team running when the session ends with %s', async (reason) => {
    const sessionId = `pid-5708-${reason}-leader`;
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(teamSessionDir, 'team-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, team_name: 'running-team', current_phase: 'team-exec' }),
      'utf-8',
    );
    teamCleanupMocks.shutdownTeamV2.mockClear();
    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader_session_id: sessionId,
      workers: [{ name: 'worker-1' }],
    } as never);
    teamCleanupMocks.teamReadManifest.mockResolvedValue({ instance_id: INSTANCE_A, leader: { session_id: sessionId } } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId, ['running-team'], reason)).resolves.toEqual({
      attempted: [],
      cleaned: [],
      failed: [],
    });
    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it('still shuts down the leader team when the session ends with another reason', async () => {
    const sessionId = 'pid-5708-exit-leader';
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(teamSessionDir, 'team-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, team_name: 'running-team', current_phase: 'team-exec' }),
      'utf-8',
    );
    teamCleanupMocks.shutdownTeamV2.mockClear();
    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_A,
      leader_session_id: sessionId,
      workers: [{ name: 'worker-1' }],
    } as never);
    teamCleanupMocks.teamReadManifest.mockResolvedValue({ instance_id: INSTANCE_A, leader: { session_id: sessionId } } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId, ['running-team'], 'prompt_input_exit')).resolves.toEqual({
      attempted: ['running-team'],
      cleaned: ['running-team'],
      failed: [],
    });
    expect(teamCleanupMocks.shutdownTeamV2).toHaveBeenCalledWith('running-team', tmpDir, { instanceId: INSTANCE_A, force: true, timeoutMs: 0, closedBy: 'leader-session-ended' });
  });

  it('does not treat a tmux session name as Claude-session ownership', async () => {
    const sessionId = 'pid-1632-tmux-is-not-owner';
    makeTeamDir('tmux-named-team');
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(teamSessionDir, 'team-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, team_name: 'tmux-named-team', current_phase: 'team-exec' }),
      'utf-8',
    );

    teamCleanupMocks.teamReadConfig.mockResolvedValue({
      instance_id: INSTANCE_A,
      tmux_session: sessionId,
      workers: [{ name: 'worker-1', pane_id: '%1' }],
    } as never);
    teamCleanupMocks.teamReadManifest.mockResolvedValue({
      instance_id: INSTANCE_A,
      tmux_session: sessionId,
      leader: { session_id: sessionId },
    } as never);

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId)).resolves.toEqual({
      attempted: ['tmux-named-team'],
      cleaned: [],
      failed: [{ teamName: 'tmux-named-team', error: 'team-shutdown-preserved:session_owner_missing' }],
    });
    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it('a team named in session state without its team directory yields no cleanup result', async () => {
    const sessionId = 'pid-1632-named-without-dir';
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(path.join(teamSessionDir, 'team-state.json'), JSON.stringify({
      active: true, session_id: sessionId, team_name: 'ghost-team', current_phase: 'team-exec',
    }), 'utf-8');

    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId)).resolves.toEqual({
      attempted: [], cleaned: [], failed: [],
    });
    expect(teamCleanupMocks.teamReadConfig).not.toHaveBeenCalled();
    expect(teamCleanupMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  const writeStateTeam = (sessionId: string, teamName: string): void => {
    const teamSessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
    fs.mkdirSync(teamSessionDir, { recursive: true });
    fs.writeFileSync(path.join(teamSessionDir, 'team-state.json'), JSON.stringify({
      active: true, session_id: sessionId, team_name: teamName, current_phase: 'team-exec',
    }), 'utf-8');
  };
  const runSessionEnd = async (sessionId: string): Promise<void> => {
    await processSessionEnd({
      session_id: sessionId, transcript_path: path.join(tmpDir, 'missing.jsonl'), cwd: tmpDir, reason: 'other',
    } as Parameters<typeof processSessionEnd>[0]);
  };

  it('a state team named without a directory is left out of the durable session-end payload', async () => {
    const sessionId = 'pid-1632-durable-ghost';
    writeStateTeam(sessionId, 'ghost-team');

    await runSessionEnd(sessionId);

    // The worker runs team-cleanup with these names and throws team-cleanup-incomplete on any failed entry.
    const names = readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].payload.initialTeamNames as string[];
    expect(names).toEqual([]);
    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId, names)).resolves.toEqual({
      attempted: [], cleaned: [], failed: [],
    });
  });

  it('a state team with a directory but no config is still reported incomplete through session end', async () => {
    const sessionId = 'pid-1632-durable-dir';
    makeTeamDir('dir-only-team');
    writeStateTeam(sessionId, 'dir-only-team');

    await runSessionEnd(sessionId);

    const names = readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].payload.initialTeamNames as string[];
    expect(names).toEqual(['dir-only-team']);
    await expect(cleanupSessionOwnedTeams(tmpDir, sessionId, names)).resolves.toEqual({
      attempted: ['dir-only-team'], cleaned: [],
      failed: [{ teamName: 'dir-only-team', error: 'team-shutdown-preserved:config_missing_cleanup_evidence' }],
    });
  });
});

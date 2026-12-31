import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const teamMocks = vi.hoisted(() => ({
  teamReadConfig: vi.fn(async (_teamName: string, _cwd: string): Promise<unknown> => null),
  teamReadManifest: vi.fn(async (_teamName: string, _cwd: string): Promise<unknown> => null),
  shutdownTeamV2: vi.fn(async (_teamName: string, _cwd: string, _options: unknown) => ({ outcome: 'cleaned' as const })),
}));

vi.mock('../../../team/team-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../team/team-ops.js')>()),
  teamReadManifest: teamMocks.teamReadManifest,
  teamReadConfig: teamMocks.teamReadConfig,
}));
vi.mock('../../../team/runtime-v2.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../team/runtime-v2.js')>()),
  shutdownTeamV2: teamMocks.shutdownTeamV2,
}));
vi.mock('../callbacks.js', () => ({ triggerStopCallbacks: vi.fn(async () => undefined) }));
vi.mock('../../../notifications/index.js', () => ({ notify: vi.fn(async () => undefined) }));
vi.mock('../../../tools/python-repl/bridge-manager.js', () => ({
  cleanupBridgeSessions: vi.fn(async () => ({ requestedSessions: 0, foundSessions: 0, terminatedSessions: 0, errors: [] })),
}));
vi.mock('../../../platform/process-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../platform/process-utils.js')>()),
  getProcessStartIdentity: vi.fn(async () => 'test-process-start'),
  isProcessIdentityLive: vi.fn(async () => 'dead' as const),
}));
vi.mock('../../../lib/presence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/presence.js')>()),
  readSessionEndPresence: vi.fn(async () => ({ state: 'active' as const, source: 'cmd' as const, idleSeconds: 3 })),
}));
// The worker runs the real cleanupSessionOwnedTeams; the other actions are stubbed.
vi.mock('../index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../index.js')>()),
  cleanupSessionPython: vi.fn(async () => undefined),
  cleanupSessionReplies: vi.fn(async () => undefined),
  runSessionEndCallbacks: vi.fn(async () => undefined),
  runSessionEndNotifications: vi.fn(async () => undefined),
  runSessionEndOpenClaw: vi.fn(async () => undefined),
  runForegroundSessionEndCleanup: vi.fn(async () => undefined),
  exportSessionSummary: vi.fn(() => undefined),
}));
vi.mock('../action-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../action-runner.js')>()),
  runSessionEndAction: vi.fn(async (_context: unknown, execute: () => Promise<void>) => {
    await execute();
    return { code: 'completed', completed: true };
  }),
}));

import { prepareCoreManifest, readSessionEndJob, sealCoreManifest, sealWikiManifest } from '../cleanup-manifest.js';
import { processSessionEndWorker } from '../worker.js';

const SLEEPING = 'sleeping-team';
const SLEEPING_INSTANCE = '11111111-1111-4111-8111-111111111111';
const AWAKE = 'awake-team';
const AWAKE_INSTANCE = '22222222-2222-4222-8222-222222222222';
const BOOT_ENV = 'OMC_SESSION_END_TEST_BOOT_ID';
const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_RECOVER', BOOT_ENV] as const;

let tmpDir: string;
let savedEnv: Record<string, string | undefined>;
let configs: Map<string, unknown>;
let manifests: Map<string, unknown>;

function teamDirectory(teamName: string): string {
  return path.join(tmpDir, '.omc', 'state', 'team', teamName);
}

/** A team led by `sessionId`; `phase` puts it to sleep the way `omc team sleep` leaves it. */
function seedTeam(sessionId: string, teamName: string, instanceId: string, phase?: 'asleep' | 'partial'): void {
  fs.mkdirSync(teamDirectory(teamName), { recursive: true });
  fs.writeFileSync(path.join(teamDirectory(teamName), 'config.json'), JSON.stringify({ instance_id: instanceId }));
  configs.set(teamName, {
    instance_id: instanceId,
    leader_session_id: sessionId,
    workers: [{ name: 'worker-1', pane_id: phase ? undefined : '%1' }],
    ...(phase ? {
      sleep: {
        phase,
        reason: 'user',
        owner: { pid: 1, process_started_at: 'linux:1' },
        requested_at: '2026-12-31T10:00:00.000Z',
        updated_at: '2026-12-31T10:01:00.000Z',
      },
    } : {}),
  });
  manifests.set(teamName, { instance_id: instanceId, leader: { session_id: sessionId } });
}

/** Ends the session as the SessionEnd hook does: the core and the wiki producer are sealed, and the worker then runs the job. */
function endSession(sessionId: string, teamNames: string[]): void {
  expect(prepareCoreManifest(tmpDir, sessionId, { initialTeamNames: teamNames, reason: 'other' })).not.toBeNull();
  expect(sealCoreManifest(tmpDir, sessionId)).not.toBeNull();
  expect(sealWikiManifest(tmpDir, sessionId)).not.toBeNull();
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-team-sleep-end-'));
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  delete process.env.OMC_RECOVER;
  process.env[BOOT_ENV] = 'boot-team-sleep';
  configs = new Map();
  manifests = new Map();
  teamMocks.teamReadConfig.mockImplementation(async (teamName: string) => configs.get(teamName) ?? null);
  teamMocks.teamReadManifest.mockImplementation(async (teamName: string) => manifests.get(teamName) ?? null);
  teamMocks.shutdownTeamV2.mockReset();
  teamMocks.shutdownTeamV2.mockResolvedValue({ outcome: 'cleaned' });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.clearAllMocks();
});

describe('team cleanup of a leader whose team is asleep', () => {
  it.each(['asleep', 'partial'] as const)(
    'does not shut down a team that is %s, and still shuts down an awake team of the same leader',
    async (phase) => {
      const sessionId = `leader-${phase}`;
      seedTeam(sessionId, SLEEPING, SLEEPING_INSTANCE, phase);
      seedTeam(sessionId, AWAKE, AWAKE_INSTANCE);
      endSession(sessionId, [SLEEPING, AWAKE]);

      await processSessionEndWorker({ directory: tmpDir, sessionId });

      expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
      expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalledWith(SLEEPING, expect.anything(), expect.anything());
      expect(teamMocks.shutdownTeamV2).toHaveBeenCalledWith(AWAKE, tmpDir, expect.objectContaining({
        instanceId: AWAKE_INSTANCE, force: true, timeoutMs: 0,
      }));
      expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
      expect(fs.existsSync(path.join(teamDirectory(SLEEPING), 'config.json'))).toBe(true);
    },
  );

  it('shuts down a team without a sleep field exactly as before', async () => {
    const sessionId = 'leader-awake';
    seedTeam(sessionId, AWAKE, AWAKE_INSTANCE);
    endSession(sessionId, [AWAKE]);

    await processSessionEndWorker({ directory: tmpDir, sessionId });

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledWith(AWAKE, tmpDir, expect.objectContaining({
      instanceId: AWAKE_INSTANCE, force: true, timeoutMs: 0, closedBy: 'leader-session-ended',
    }));
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const restart = vi.hoisted(() => ({
  systemState: 'running',
  // A case sets a failed probe: no status, and an error with a code, as spawnSync reports a missing program or a timeout.
  probe: null as null | { code: string; signal: string | null; stdout: string | null },
}));
const teamMocks = vi.hoisted(() => ({
  teamReadConfig: vi.fn(async (_teamName: string, _cwd: string): Promise<unknown> => null),
  teamReadManifest: vi.fn(async (_teamName: string, _cwd: string): Promise<unknown> => null),
  shutdownTeamV2: vi.fn(async (_teamName: string, _cwd: string, _options: unknown) => ({ outcome: 'cleaned' as const })),
}));

// Only `systemctl is-system-running` is answered here; every other process call is the real one.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) => {
      if (args[0] !== 'systemctl') return actual.spawnSync(...args);
      if (restart.probe) {
        return {
          pid: 0,
          output: [],
          status: null,
          signal: restart.probe.signal,
          stdout: restart.probe.stdout,
          stderr: '',
          error: Object.assign(new Error(`spawnSync systemctl ${restart.probe.code}`), { code: restart.probe.code }),
        };
      }
      return { pid: 0, output: [], status: 0, signal: null, stdout: `${restart.systemState}\n`, stderr: '' };
    },
  };
});
vi.mock('../callbacks.js', () => ({ triggerStopCallbacks: vi.fn(async () => undefined) }));
vi.mock('../../../notifications/index.js', () => ({ notify: vi.fn(async () => undefined) }));
vi.mock('../../../tools/python-repl/bridge-manager.js', () => ({
  cleanupBridgeSessions: vi.fn(async () => ({ requestedSessions: 0, foundSessions: 0, terminatedSessions: 0, errors: [] })),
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

import { prepareCoreManifest, readSessionEndJob, sealCoreManifest, sealWikiManifest, sessionEndJobPath } from '../cleanup-manifest.js';
import { processSessionEndWorker } from '../worker.js';
import { runnerEnvironment } from '../action-runner.js';
import { getGlobalOmcStatePath } from '../../../utils/paths.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';

const TEAM = 'restart-team';
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const BOOT_ENV = 'OMC_SESSION_END_TEST_BOOT_ID';
const BEFORE_RESTART = 'boot-before-restart';
const AFTER_RESTART = 'boot-after-restart';
const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_RECOVER', 'OMC_KEEP_TEAMS_AFTER_RESTART', BOOT_ENV] as const;

let tmpDir: string;
let savedEnv: Record<string, string | undefined>;

function teamDirectory(): string {
  return path.join(tmpDir, '.omc', 'state', 'team', TEAM);
}

/** The team as a session of this machine leaves it: its directory, its config, and the session's team state. */
function seedTeam(sessionId: string): void {
  fs.mkdirSync(teamDirectory(), { recursive: true });
  fs.writeFileSync(path.join(teamDirectory(), 'config.json'), JSON.stringify({ instance_id: INSTANCE, leader_session_id: sessionId }));
  const sessionDir = path.join(tmpDir, '.omc', 'state', 'sessions', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'team-state.json'), JSON.stringify({ active: true, session_id: sessionId, team_name: TEAM, current_phase: 'team-exec' }));
  teamMocks.teamReadConfig.mockResolvedValue({ instance_id: INSTANCE, leader_session_id: sessionId, workers: [{ name: 'worker-1', pane_id: '%1' }] });
  teamMocks.teamReadManifest.mockResolvedValue({ instance_id: INSTANCE, leader: { session_id: sessionId } });
}

/** Ends the session as the SessionEnd hook does: the core and the wiki producer are sealed, and the worker then runs the job. */
function endSession(sessionId: string): void {
  expect(prepareCoreManifest(tmpDir, sessionId, { initialTeamNames: [TEAM], reason: 'other' })).not.toBeNull();
  expect(sealCoreManifest(tmpDir, sessionId)).not.toBeNull();
  expect(sealWikiManifest(tmpDir, sessionId)).not.toBeNull();
}

function runWorker(sessionId: string): Promise<void> {
  return processSessionEndWorker({ directory: tmpDir, sessionId });
}

function bootStartSeconds(): number {
  return Math.round(Date.now() / 1000 - os.uptime());
}

/** Edits a job on disk and signs it again with the machine key, as a job of an older build would be. */
function resignJob(sessionId: string, edit: (job: Record<string, unknown>) => void): void {
  const jobPath = sessionEndJobPath(tmpDir, sessionId);
  const job = JSON.parse(fs.readFileSync(jobPath, 'utf8')) as Record<string, unknown>;
  delete job.provenance;
  edit(job);
  const key = fs.readFileSync(getGlobalOmcStatePath('session-end-job.key'), 'utf8').trim();
  fs.writeFileSync(jobPath, JSON.stringify({ ...job, provenance: createHmac('sha256', key).update(JSON.stringify(job)).digest('hex') }));
}

/** Ends the session as a job written where the kernel gives no boot id (macOS, Windows): the id is null and the boot time is `secondsBefore` earlier than this boot. */
function endSessionWithoutBootId(sessionId: string, secondsBefore: number): void {
  endSession(sessionId);
  resignJob(sessionId, (job) => {
    job.boot = { id: null, time: bootStartSeconds() - secondsBefore };
  });
}

/** Writes the start records that session-start.mjs writes on every start; a start after a job was created or last refreshed is a resume. */
function markSessionStarted(sessionId: string, startedAt: Date): void {
  const dir = path.join(getOmcRoot(tmpDir), 'state', 'sessions', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const started = startedAt.toISOString();
  fs.writeFileSync(path.join(dir, 'last-start.json'), JSON.stringify({ session_id: sessionId, started_at: started }));
  fs.writeFileSync(path.join(dir, 'session-started.json'), JSON.stringify({ session_id: sessionId, started_at: started }));
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-team-restart-'));
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  delete process.env.OMC_RECOVER;
  process.env.OMC_KEEP_TEAMS_AFTER_RESTART = '1';
  delete process.env[BOOT_ENV];
  teamMocks.teamReadConfig.mockResolvedValue(null);
  teamMocks.teamReadManifest.mockResolvedValue(null);
  teamMocks.shutdownTeamV2.mockReset();
  teamMocks.shutdownTeamV2.mockResolvedValue({ outcome: 'cleaned' });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  restart.systemState = 'running';
  restart.probe = null;
  vi.clearAllMocks();
});

describe('team cleanup after a restart', () => {
  it('keeps a team a restart left behind: a job of an earlier boot shuts nothing down and completes', async () => {
    const sessionId = 'restart-earlier-boot';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    // After the restart the machine has another boot id; a new session has another id too, and OMC_RECOVER is unset.
    process.env[BOOT_ENV] = AFTER_RESTART;

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
    expect(readSessionEndJob(tmpDir, sessionId)).toMatchObject({ phase: 'complete' });
    expect(fs.existsSync(teamDirectory())).toBe(true);
    expect(fs.existsSync(path.join(teamDirectory(), 'config.json'))).toBe(true);
  });

  it('shuts the team down once when the job was recorded in the same boot, as before', async () => {
    const sessionId = 'restart-same-boot';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledWith(TEAM, tmpDir, expect.objectContaining({ instanceId: INSTANCE, force: true, timeoutMs: 0 }));
  });

  // An unfinished job of the previous boot, resumed by a SessionStart of this boot, is refreshed in place: it keeps its id, and its start and boot
  // become the new ones. The team belongs to the boot that runs now, so the worker shuts it down exactly once.
  it('refreshes the unfinished job of a resumed session into the new boot and shuts its team down once', async () => {
    const sessionId = 'restart-resumed-refresh';
    const firstStart = new Date(Date.now() - 60_000);
    process.env[BOOT_ENV] = BEFORE_RESTART;
    markSessionStarted(sessionId, firstStart);
    seedTeam(sessionId);
    endSession(sessionId);
    const unfinished = readSessionEndJob(tmpDir, sessionId);
    expect(unfinished?.sessionStartedAt).toBe(firstStart.toISOString());
    expect(unfinished?.boot?.id).toBe(BEFORE_RESTART);

    // The machine restarts; the resumed session starts again, then ends again through the same SessionEnd path.
    process.env[BOOT_ENV] = AFTER_RESTART;
    const resumedStart = new Date();
    markSessionStarted(sessionId, resumedStart);
    endSession(sessionId);

    const refreshed = readSessionEndJob(tmpDir, sessionId);
    expect(refreshed?.jobId).toBe(unfinished?.jobId);
    expect(refreshed?.sessionStartedAt).toBe(resumedStart.toISOString());
    expect(refreshed?.boot?.id).toBe(AFTER_RESTART);

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledWith(TEAM, tmpDir, expect.objectContaining({ instanceId: INSTANCE, force: true, timeoutMs: 0 }));
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  it('treats a job of an older build, created before the boot began, as a job of an earlier boot', async () => {
    const sessionId = 'restart-older-build';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    resignJob(sessionId, (job) => {
      delete job.boot;
      job.createdAt = new Date((bootStartSeconds() - 3600) * 1000).toISOString();
    });

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
    expect(readSessionEndJob(tmpDir, sessionId)).toMatchObject({ phase: 'complete' });
  });

  // Without a boot field the boot start is estimated from createdAt alone. Created 3 s before this boot began, the job is from an earlier boot:
  // the estimate may be a second or two off, so the team is kept. The old cutoff, 5 s before the boot, shut it down.
  it('keeps a team of a job without a boot field created 3 s before this boot began', async () => {
    const sessionId = 'restart-older-build-3s-before';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    resignJob(sessionId, (job) => {
      delete job.boot;
      job.createdAt = new Date((bootStartSeconds() - 3) * 1000).toISOString();
    });

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  // An older build that refreshed the manifest after a restart moves sessionStartedAt to the new session start but leaves createdAt on the
  // previous boot. The later of the two dates the job, so the team is shut down in the boot that refreshed it.
  it('shuts the team down for a job without a boot field refreshed in this boot', async () => {
    const sessionId = 'restart-older-build-refreshed';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    resignJob(sessionId, (job) => {
      delete job.boot;
      job.createdAt = new Date((bootStartSeconds() - 3600) * 1000).toISOString();
      job.sessionStartedAt = new Date(Date.now()).toISOString();
    });

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  // Created a minute after this boot began, the job is from this boot: the team is shut down. This case also passes on the old cutoff.
  // The same refresh of a job this build wrote: the older build copies the boot field it does not know and moves only sessionStartedAt.
  it.each([
    ['a session start in this boot', 60, 1],
    ['a session start before this boot', -3600, 0],
  ])('decides a job that kept the boot field of an earlier boot by its session start: %s', async (_name, secondsAfterBoot, shutdowns) => {
    const sessionId = `restart-older-build-kept-boot-${shutdowns}`;
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    resignJob(sessionId, (job) => {
      job.createdAt = new Date((bootStartSeconds() - 7200) * 1000).toISOString();
      job.sessionStartedAt = new Date((bootStartSeconds() + secondsAfterBoot) * 1000).toISOString();
    });
    process.env[BOOT_ENV] = AFTER_RESTART;
    expect(readSessionEndJob(tmpDir, sessionId)?.boot?.id).toBe(BEFORE_RESTART);

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(shutdowns);
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  // The clock went back at the restart, so the start of the old session reads as later than the start of this boot.
  it('keeps the team of a job nobody refreshed when its session start only looks later than this boot', async () => {
    const sessionId = 'restart-clock-went-back';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    markSessionStarted(sessionId, new Date((bootStartSeconds() + 60) * 1000));
    seedTeam(sessionId);
    endSession(sessionId);
    process.env[BOOT_ENV] = AFTER_RESTART;

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  it('shuts the team down for a job without a boot field created a minute after this boot began', async () => {
    const sessionId = 'restart-older-build-60s-after';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    resignJob(sessionId, (job) => {
      delete job.boot;
      job.createdAt = new Date((bootStartSeconds() + 60) * 1000).toISOString();
    });

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  // The boot time is read as the code reads it (Date.now() minus os.uptime(), rounded). Each reading and the worker's run move the
  // difference by about a second, so the offsets keep clear of the 5 s tolerance: a start 4 s earlier could pass 5 s on a slow run.
  it.each([
    [0, true],
    [2, true],
    [60, false],
    [600, false],
  ])('a job without a boot id, recorded %i s before this boot: team shut down is %s', async (secondsBefore, shutDown) => {
    const sessionId = `restart-null-boot-${secondsBefore}`;
    seedTeam(sessionId);
    endSessionWithoutBootId(sessionId, secondsBefore);

    await runWorker(sessionId);

    if (shutDown) expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    else expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  it.each([
    [0, true],
    [60, false],
  ])('a job without a boot id, compared with a current boot id, recorded %i s before this boot: team shut down is %s', async (secondsBefore, shutDown) => {
    const sessionId = `restart-half-id-${secondsBefore}`;
    seedTeam(sessionId);
    endSessionWithoutBootId(sessionId, secondsBefore);
    process.env[BOOT_ENV] = AFTER_RESTART;

    await runWorker(sessionId);

    if (shutDown) expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    else expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux')('leaves the team alone while the system is stopping, in the same boot', async () => {
    const sessionId = 'restart-stopping';
    restart.systemState = 'stopping';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  // A probe with no answer, or one killed at its timeout, does not say the system is stopping: the team is shut down in this boot.
  it.skipIf(process.platform !== 'linux').each([
    ['missing program', { code: 'ENOENT', signal: null, stdout: null }],
    ['timed out', { code: 'ETIMEDOUT', signal: 'SIGTERM', stdout: 'stopping\n' }],
  ])('shuts the team down in the same boot when the systemctl probe fails (%s)', async (_label, probe) => {
    const sessionId = `restart-probe-${probe.code.toLowerCase()}`;
    restart.probe = probe;
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledWith(TEAM, tmpDir, expect.objectContaining({ instanceId: INSTANCE, force: true, timeoutMs: 0 }));
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
    expect(readSessionEndJob(tmpDir, sessionId)).toMatchObject({ phase: 'complete' });
  });

  it('restores the shutdown of both points with OMC_KEEP_TEAMS_AFTER_RESTART=0', async () => {
    const sessionId = 'restart-switch-off';
    process.env.OMC_KEEP_TEAMS_AFTER_RESTART = '0';
    restart.systemState = 'stopping';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    process.env[BOOT_ENV] = AFTER_RESTART;

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
  });

  it('passes OMC_KEEP_TEAMS_AFTER_RESTART=1 to team-cleanup and to no other action', () => {
    expect(runnerEnvironment({ actionName: 'team-cleanup' } as Parameters<typeof runnerEnvironment>[0]))
      .toMatchObject({ OMC_KEEP_TEAMS_AFTER_RESTART: '1' });
    expect(runnerEnvironment({ actionName: 'python-cleanup' } as Parameters<typeof runnerEnvironment>[0]))
      .not.toHaveProperty('OMC_KEEP_TEAMS_AFTER_RESTART');
  });
});

describe('team cleanup with OMC_RECOVER=1 and no OMC_KEEP_TEAMS_AFTER_RESTART', () => {
  beforeEach(() => {
    delete process.env.OMC_KEEP_TEAMS_AFTER_RESTART;
    process.env.OMC_RECOVER = '1';
  });

  it('keeps a team a restart left behind, so omc recover can resume it', async () => {
    const sessionId = 'recover-restart-kept';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    process.env[BOOT_ENV] = AFTER_RESTART;

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
    expect(fs.existsSync(path.join(teamDirectory(), 'config.json'))).toBe(true);
  });

  it.each([undefined, ''])('keeps a team a restart left behind when OMC_KEEP_TEAMS_AFTER_RESTART is %j', async (value: string | undefined) => {
    if (value === undefined) delete process.env.OMC_KEEP_TEAMS_AFTER_RESTART;
    else process.env.OMC_KEEP_TEAMS_AFTER_RESTART = value;
    const sessionId = `recover-value-${value === undefined ? 'unset' : 'empty'}`;
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    process.env[BOOT_ENV] = AFTER_RESTART;

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux')('keeps the team while the system is stopping, in the same boot', async () => {
    const sessionId = 'recover-stopping';
    restart.systemState = 'stopping';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  // Guard: an explicit 0 shuts the team down even with OMC_RECOVER=1, as it did before this rule.
  it('shuts the team down after a restart when OMC_KEEP_TEAMS_AFTER_RESTART=0 is set', async () => {
    const sessionId = 'recover-switch-off';
    process.env.OMC_KEEP_TEAMS_AFTER_RESTART = '0';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    process.env[BOOT_ENV] = AFTER_RESTART;

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
  });
});

describe('team cleanup without OMC_KEEP_TEAMS_AFTER_RESTART, as on dev', () => {
  beforeEach(() => {
    delete process.env.OMC_KEEP_TEAMS_AFTER_RESTART;
  });

  // Guard: the boot-time check of a job without a boot field is reached only with the switch on, so this passes on the old code as well.
  it('shuts the team down for a job without a boot field created 3 s before this boot began', async () => {
    const sessionId = 'unset-older-build-3s-before';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    resignJob(sessionId, (job) => {
      delete job.boot;
      job.createdAt = new Date((bootStartSeconds() - 3) * 1000).toISOString();
    });

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
  });

  it('shuts the team down while the system is stopping, in the same boot', async () => {
    const sessionId = 'unset-stopping';
    restart.systemState = 'stopping';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledWith(TEAM, tmpDir, expect.objectContaining({ instanceId: INSTANCE, force: true, timeoutMs: 0 }));
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  it('shuts the team down after a restart', async () => {
    const sessionId = 'unset-after-restart';
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    process.env[BOOT_ENV] = AFTER_RESTART;

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledWith(TEAM, tmpDir, expect.objectContaining({ instanceId: INSTANCE, force: true, timeoutMs: 0 }));
    expect(readSessionEndJob(tmpDir, sessionId)?.actions['team-cleanup'].status).toBe('completed');
  });

  it.each(['0', 'true', '2', ''])('shuts the team down after a restart when the value is %j, not 1', async (value) => {
    const sessionId = `unset-value-${value || 'empty'}`;
    process.env.OMC_KEEP_TEAMS_AFTER_RESTART = value;
    process.env[BOOT_ENV] = BEFORE_RESTART;
    seedTeam(sessionId);
    endSession(sessionId);
    process.env[BOOT_ENV] = AFTER_RESTART;

    await runWorker(sessionId);

    expect(teamMocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
  });

  it('passes no switch to team-cleanup', () => {
    expect(runnerEnvironment({ actionName: 'team-cleanup' } as Parameters<typeof runnerEnvironment>[0]))
      .not.toHaveProperty('OMC_KEEP_TEAMS_AFTER_RESTART');
  });
});

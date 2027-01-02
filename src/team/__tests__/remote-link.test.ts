import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMonitorFixture } from './helpers/runtime-v2-monitor-fixture.js';
import { adoptionLeaseMs, readRemoteLink, remoteLinkFileExists, writeRemoteLink, type RemoteLinkRecord } from '../remote-link.js';
import { REMOTE_TASK_LEASE_MS } from '../remote-protocol.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { teamStateRoot } from '../state-paths.js';
import { TASK_CLAIM_LEASE_MS } from '../state/tasks.js';
import { teamAdoptRecoveryReservations, teamPublishTaskRecoveryCheckpoint } from '../team-ops.js';
import type { TeamSnapshotV2 } from '../runtime-v2.js';

const environmentIsolation = await vi.hoisted(async () => {
  const [{ mkdtempSync, realpathSync: realPath }, { join: pathJoin }, { tmpdir: osTmpdir }] = await Promise.all([
    import('node:fs'),
    import('node:path'),
    import('node:os'),
  ]);
  const previous = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    omcHome: process.env.OMC_HOME,
    stateDir: process.env.OMC_STATE_DIR,
  };
  const root = realPath.native(mkdtempSync(pathJoin(osTmpdir(), 'omc-remote-link-home-')));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = root;
  delete process.env.OMC_STATE_DIR;
  return { previous, root };
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

afterAll(async () => {
  restoreEnv('HOME', environmentIsolation.previous.home);
  restoreEnv('USERPROFILE', environmentIsolation.previous.userProfile);
  restoreEnv('OMC_HOME', environmentIsolation.previous.omcHome);
  restoreEnv('OMC_STATE_DIR', environmentIsolation.previous.stateDir);
  await rm(environmentIsolation.root, { recursive: true, force: true });
});

const HOUR_MS = 3_600_000;
const TOLERANCE_MS = 1_000;
const SINCE = '2026-12-31T11:00:00.000Z';
const HEAD = 'a'.repeat(40);
const TEAM = 'remote-link-team';
const WORKER = 'worker-1';

function link(overrides: Partial<RemoteLinkRecord> = {}): RemoteLinkRecord {
  return {
    host: 'build',
    state: 'connected',
    since: SINCE,
    launch_attempt_id: 'attempt-1',
    fetched_head: HEAD,
    last_error: null,
    ...overrides,
  };
}

function omit(record: RemoteLinkRecord, key: keyof RemoteLinkRecord): Partial<RemoteLinkRecord> {
  const copy: Partial<RemoteLinkRecord> = { ...record };
  delete copy[key];
  return copy;
}

function linkFile(cwd: string, team = TEAM): string {
  return join(teamStateRoot(cwd, team), 'workers', WORKER, 'remote-link.json');
}

/**
 * Makes `dir` a git repository before any team state is written there. Outside a repository the state goes to the HOME
 * that every test of the run shares, so one test's link or reservation is seen by the next.
 */
function initRepo(dir: string): void {
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  clearWorktreeCache();
}

describe('remote link record', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-remote-link-store-')));
    initRepo(cwd);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function writeRawLink(body: string): Promise<void> {
    await mkdir(join(linkFile(cwd), '..'), { recursive: true });
    await writeFile(linkFile(cwd), body, 'utf8');
  }

  it('reads back the record it wrote', async () => {
    await writeRemoteLink(TEAM, WORKER, cwd, link({ state: 'reconnecting', last_error: 'ssh exited 255' }));

    expect(await readRemoteLink(TEAM, WORKER, cwd)).toEqual(link({ state: 'reconnecting', last_error: 'ssh exited 255' }));
  });

  it('reads back a record that carries started', async () => {
    await writeRemoteLink(TEAM, WORKER, cwd, link({ started: true }));

    expect(await readRemoteLink(TEAM, WORKER, cwd)).toEqual(link({ started: true }));
  });

  it('reads back a record that carries held', async () => {
    await writeRemoteLink(TEAM, WORKER, cwd, link({ held: 'leader branch is checked out elsewhere' }));

    expect(await readRemoteLink(TEAM, WORKER, cwd)).toEqual(link({ held: 'leader branch is checked out elsewhere' }));
  });

  it('reads back a record that carries held_verdicts', async () => {
    const held = [{ path: `workers/${WORKER}/verdict-1-attempt-1.json`, sha256: 'b'.repeat(64), head: HEAD }];
    await writeRemoteLink(TEAM, WORKER, cwd, link({ held: 'the merge failed', held_verdicts: held }));

    expect(await readRemoteLink(TEAM, WORKER, cwd)).toEqual(link({ held: 'the merge failed', held_verdicts: held }));
  });

  it('reads back a record that carries dropped_verdicts and run_exit', async () => {
    const dropped = [{ path: `workers/${WORKER}/verdict-1-attempt-1.json`, sha256: 'b'.repeat(64), reason: 'the merge failed' }];
    await writeRemoteLink(TEAM, WORKER, cwd, link({ last_error: 'the merge failed', dropped_verdicts: dropped, run_exit: 'terminated' }));

    expect(await readRemoteLink(TEAM, WORKER, cwd)).toEqual(link({ last_error: 'the merge failed', dropped_verdicts: dropped, run_exit: 'terminated' }));
  });

  it('reads back an empty run_exit, the mark of a run that gave no exit reason', async () => {
    await writeRemoteLink(TEAM, WORKER, cwd, link({ run_exit: '' }));

    expect(await readRemoteLink(TEAM, WORKER, cwd)).toEqual(link({ run_exit: '' }));
  });

  it('reads back a record that carries removal_requested', async () => {
    await writeRemoteLink(TEAM, WORKER, cwd, link({ removal_requested: true }));

    expect(await readRemoteLink(TEAM, WORKER, cwd)).toEqual(link({ removal_requested: true }));
  });

  it('writes no dropped_verdicts key once the list is empty', async () => {
    await writeRemoteLink(TEAM, WORKER, cwd, link({ dropped_verdicts: [] }));

    expect(JSON.parse(await readFile(linkFile(cwd), 'utf8'))).not.toHaveProperty('dropped_verdicts');
  });

  it('reads a record written before dropped_verdicts and run_exit existed, with neither key', async () => {
    await writeRawLink(JSON.stringify(link({ last_error: 'old failure' })));

    const read = await readRemoteLink(TEAM, WORKER, cwd);

    expect(read).toEqual(link({ last_error: 'old failure' }));
    expect(read).not.toHaveProperty('dropped_verdicts');
    expect(read).not.toHaveProperty('run_exit');
  });

  it('reads a record written before held_verdicts existed, with no held_verdicts key', async () => {
    await writeRawLink(JSON.stringify(link({ held: 'leader branch is checked out elsewhere' })));

    const read = await readRemoteLink(TEAM, WORKER, cwd);

    expect(read).toEqual(link({ held: 'leader branch is checked out elsewhere' }));
    expect(read).not.toHaveProperty('held_verdicts');
  });

  it('reads a record whose held_verdicts is empty with no held_verdicts key', async () => {
    await writeRawLink(JSON.stringify({ ...link(), held_verdicts: [] }));

    const read = await readRemoteLink(TEAM, WORKER, cwd);

    expect(read).toEqual(link());
    expect(read).not.toHaveProperty('held_verdicts');
  });

  it('writes no held_verdicts key once the list is empty', async () => {
    await writeRemoteLink(TEAM, WORKER, cwd, link({ held_verdicts: [] }));

    expect(JSON.parse(await readFile(linkFile(cwd), 'utf8'))).not.toHaveProperty('held_verdicts');
  });

  it('reads a record written before held existed, with no held key', async () => {
    await writeRawLink(JSON.stringify(link()));

    const read = await readRemoteLink(TEAM, WORKER, cwd);

    expect(read).toEqual(link());
    expect(read).not.toHaveProperty('held');
  });

  it('reads a record whose held is empty with no held key', async () => {
    await writeRawLink(JSON.stringify({ ...link(), held: '' }));

    const read = await readRemoteLink(TEAM, WORKER, cwd);

    expect(read).toEqual(link());
    expect(read).not.toHaveProperty('held');
  });

  it('reads null when the worker has no link file', async () => {
    expect(await readRemoteLink(TEAM, WORKER, cwd)).toBeNull();
  });

  it('reports no link file as absent', async () => {
    expect(await remoteLinkFileExists(TEAM, WORKER, cwd)).toBe(false);
  });

  it('reports a damaged link file as present', async () => {
    await writeRawLink('not json');

    expect(await remoteLinkFileExists(TEAM, WORKER, cwd)).toBe(true);
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['a JSON array', '[]'],
    ['an unknown state', JSON.stringify({ ...link(), state: 'paused' })],
    ['no fetched_head key', JSON.stringify(omit(link(), 'fetched_head'))],
    ['no last_error key', JSON.stringify(omit(link(), 'last_error'))],
    ['a since that is not a time', JSON.stringify({ ...link(), since: 'yesterday' })],
    ['a launch_attempt_id that is not a string', JSON.stringify({ ...link(), launch_attempt_id: 7 })],
    ['a host that is not a string', JSON.stringify({ ...link(), host: null })],
    ['a started that is not true', JSON.stringify({ ...link(), started: false })],
    ['a held that is not a string', JSON.stringify({ ...link(), held: 5 })],
    ['a held_verdicts that is not a list', JSON.stringify({ ...link(), held_verdicts: 'x' })],
    ['a held_verdicts entry that is not an object', JSON.stringify({ ...link(), held_verdicts: [null] })],
    ['a held_verdicts entry with no head', JSON.stringify({ ...link(), held_verdicts: [{ path: 'p', sha256: 's' }] })],
    ['a held_verdicts entry whose sha256 is not a string', JSON.stringify({ ...link(), held_verdicts: [{ path: 'p', sha256: 1, head: HEAD }] })],
    ['a dropped_verdicts that is not a list', JSON.stringify({ ...link(), dropped_verdicts: 'x' })],
    ['a dropped_verdicts entry that is not an object', JSON.stringify({ ...link(), dropped_verdicts: [null] })],
    ['a dropped_verdicts entry with no reason', JSON.stringify({ ...link(), dropped_verdicts: [{ path: 'p', sha256: 's' }] })],
    ['a dropped_verdicts entry whose sha256 is not a string', JSON.stringify({ ...link(), dropped_verdicts: [{ path: 'p', sha256: 1, reason: 'r' }] })],
    ['a run_exit that is not a string', JSON.stringify({ ...link(), run_exit: 7 })],
    ['a removal_requested that is not true', JSON.stringify({ ...link(), removal_requested: false })],
  ])('reads null for %s', async (_label, body) => {
    await writeRawLink(body);

    expect(await readRemoteLink(TEAM, WORKER, cwd)).toBeNull();
  });

  it('refuses a record of the wrong shape and keeps the record already on disk', async () => {
    await writeRemoteLink(TEAM, WORKER, cwd, link());
    const wrong = { ...link(), state: 'paused' } as unknown as RemoteLinkRecord;

    await expect(writeRemoteLink(TEAM, WORKER, cwd, wrong)).rejects.toThrow('invalid_remote_link');
    expect(await readRemoteLink(TEAM, WORKER, cwd)).toEqual(link());
  });

  it('refuses a first record of the wrong shape and writes no file', async () => {
    const wrong = { ...link(), since: 'yesterday' } as RemoteLinkRecord;

    await expect(writeRemoteLink(TEAM, WORKER, cwd, wrong)).rejects.toThrow('invalid_remote_link');
    expect(await readRemoteLink(TEAM, WORKER, cwd)).toBeNull();
  });
});

describe('recovery adoption lease of a remote worker', () => {
  let cwd: string;
  const ADOPTION_PROOF = { recoveryId: 'recovery', requestId: 'request', replacementGeneration: 2, adoptionToken: 'adoption-token' };
  const REMOTE_WORKER = { remote: { host: 'build', workspace: '/srv/omc', worker_id: 'remote-link-team-worker-2-0123456789abcdef' } };
  const original = {
    id: '1',
    subject: 'Recover',
    description: 'adopted after a worker died',
    status: 'in_progress',
    owner: WORKER,
    version: 1,
    blocked_by: [],
    created_at: '2026-09-10T00:00:00.000Z',
    claim: { owner: WORKER, token: 'original-claim', leased_until: '2099-01-01T00:00:00.000Z' },
  };

  beforeEach(async () => {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-remote-link-adopt-')));
    initRepo(cwd);
    await mkdir(join(teamStateRoot(cwd, TEAM), 'tasks'), { recursive: true });
    await writeFile(join(teamStateRoot(cwd, TEAM), 'config.json'), JSON.stringify({
      name: TEAM,
      task: 'remote link',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 2,
      max_workers: 20,
      workers: [
        { name: WORKER, index: 1, role: 'executor', assigned_tasks: [] },
        { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] },
      ],
      created_at: '2026-09-10T00:00:00.000Z',
      tmux_session: `${TEAM}:0`,
      next_task_id: 1,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      lifecycle_state: 'active',
    }, null, 2), 'utf8');
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  // Publishes a real checkpoint and leaves the task reserved for worker-2, as a recovery does before adoption.
  async function reserveTask(): Promise<void> {
    const taskFile = join(teamStateRoot(cwd, TEAM), 'tasks', 'task-1.json');
    await writeFile(taskFile, JSON.stringify(original), 'utf8');
    const published = await teamPublishTaskRecoveryCheckpoint({
      teamName: TEAM,
      taskId: '1',
      workerName: WORKER,
      taskVersion: 1,
      claimToken: 'original-claim',
      sequence: 1,
      resumePayload: { cursor: 1 },
      updatedAt: new Date().toISOString(),
    }, cwd);
    if (!published.ok) throw new Error('checkpoint publish failed');

    await writeFile(taskFile, JSON.stringify({
      id: '1',
      subject: 'Recover',
      description: 'adopted after a worker died',
      status: 'pending',
      version: 2,
      blocked_by: [],
      created_at: '2026-09-10T00:00:00.000Z',
      recovery_reservation: {
        recovery_id: ADOPTION_PROOF.recoveryId,
        request_id: ADOPTION_PROOF.requestId,
        continuation_sequence: 1,
        checkpoint_path: published.path,
        checkpoint_hash: published.checkpoint.resume_payload_hash,
        replacement_worker: 'worker-2',
        replacement_generation: ADOPTION_PROOF.replacementGeneration,
        adoption_token_hash: createHash('sha256').update(ADOPTION_PROOF.adoptionToken).digest('hex'),
        reserved_at: '2026-09-10T00:00:00.000Z',
      },
    }), 'utf8');
  }

  it('gives an adopted task of a remote worker the full remote lease at once', async () => {
    await reserveTask();

    const before = Date.now();
    const [result] = await teamAdoptRecoveryReservations(TEAM, cwd, ['1'], 'worker-2', ADOPTION_PROOF, undefined, adoptionLeaseMs(REMOTE_WORKER));
    if (!result.ok) throw new Error(`adoption failed: ${result.error}`);

    const lease = Date.parse(result.task.claim!.leased_until) - before;
    expect(lease).toBeGreaterThanOrEqual(REMOTE_TASK_LEASE_MS - TOLERANCE_MS);
    expect(lease).toBeLessThanOrEqual(REMOTE_TASK_LEASE_MS + TOLERANCE_MS);
  });

  it('keeps the default lease for an adopted task of a local worker', async () => {
    await reserveTask();

    const before = Date.now();
    const [result] = await teamAdoptRecoveryReservations(TEAM, cwd, ['1'], 'worker-2', ADOPTION_PROOF, undefined, adoptionLeaseMs({}));
    if (!result.ok) throw new Error(`adoption failed: ${result.error}`);

    const lease = Date.parse(result.task.claim!.leased_until) - before;
    expect(lease).toBeGreaterThanOrEqual(TASK_CLAIM_LEASE_MS - TOLERANCE_MS);
    expect(lease).toBeLessThanOrEqual(TASK_CLAIM_LEASE_MS + TOLERANCE_MS);
  });

  it('names the remote lease as 26 hours', () => {
    expect(adoptionLeaseMs(REMOTE_WORKER)).toBe(26 * HOUR_MS);
    expect(adoptionLeaseMs({})).toBeUndefined();
  });
});

describe('monitorTeamV2 with the remote link state', () => {
  let cwd: string;
  const fixture = createMonitorFixture(() => cwd);
  const { writeConfigAndTask } = fixture;

  beforeEach(fixture.beforeEach);
  afterEach(fixture.afterEach);

  async function startWorkerWithoutReports(): Promise<void> {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-remote-link-monitor-')));
    await writeConfigAndTask('pending');
  }

  async function monitor(): Promise<TeamSnapshotV2 | null> {
    const { monitorTeamV2 } = await import('../runtime-v2.js');
    return monitorTeamV2('demo-team', cwd);
  }

  async function setWorkerAttempt(attempt: string): Promise<void> {
    const configPath = join(teamStateRoot(cwd, 'demo-team'), 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf-8')) as { workers: Array<{ launch_attempt_id?: string }> };
    config.workers[0]!.launch_attempt_id = attempt;
    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');
  }

  it('carries the link state of a remote worker in the snapshot', async () => {
    await startWorkerWithoutReports();
    await writeRemoteLink('demo-team', WORKER, cwd, link());

    const snapshot = await monitor();

    expect(snapshot?.workers[0]?.remoteLink).toEqual(link());
  });

  it('drops an ended link of an earlier launch attempt and keeps the ended link of the current one', async () => {
    await startWorkerWithoutReports();
    await setWorkerAttempt('attempt-2');
    await writeRemoteLink('demo-team', WORKER, cwd, link({ state: 'ended', launch_attempt_id: 'attempt-1' }));

    expect((await monitor())?.workers[0]).not.toHaveProperty('remoteLink');

    await writeRemoteLink('demo-team', WORKER, cwd, link({ state: 'ended', launch_attempt_id: 'attempt-2' }));

    expect((await monitor())?.workers[0]?.remoteLink).toEqual(link({ state: 'ended', launch_attempt_id: 'attempt-2' }));
  });

  it('gives a reconnecting worker no stall and no not-reporting entry', async () => {
    await startWorkerWithoutReports();
    await writeRemoteLink('demo-team', WORKER, cwd, link({ state: 'reconnecting', last_error: 'ssh exited 255' }));

    const snapshot = await monitor();

    expect(snapshot?.workers[0]?.remoteLink?.state).toBe('reconnecting');
    expect(snapshot?.workers[0]?.stallReason).toBeUndefined();
    expect(snapshot?.nonReportingWorkers).toEqual([]);
    expect(snapshot?.recommendations.some((line) => line.startsWith('Investigate worker-1'))).toBe(false);
  });

  it('keeps the stall of a worker whose link is connected', async () => {
    await startWorkerWithoutReports();
    await writeRemoteLink('demo-team', WORKER, cwd, link());

    const snapshot = await monitor();

    expect(snapshot?.workers[0]?.stallReason).toBe('no_work_start_evidence');
    expect(snapshot?.nonReportingWorkers).toEqual(['worker-1']);
  });

  it('gives a local worker the same snapshot as before, with no link key', async () => {
    await startWorkerWithoutReports();

    const snapshot = await monitor();

    expect(snapshot?.workers[0]).not.toHaveProperty('remoteLink');
    expect(snapshot?.workers[0]?.stallReason).toBe('no_work_start_evidence');
    expect(snapshot?.nonReportingWorkers).toEqual(['worker-1']);
  });

  it('reads a damaged link file as no link and applies the ordinary stall rules', async () => {
    await startWorkerWithoutReports();
    await mkdir(join(linkFile(cwd, 'demo-team'), '..'), { recursive: true });
    await writeFile(linkFile(cwd, 'demo-team'), '{"state":"reconnecting"', 'utf8');

    const snapshot = await monitor();

    expect(snapshot?.workers[0]).not.toHaveProperty('remoteLink');
    expect(snapshot?.nonReportingWorkers).toEqual(['worker-1']);
  });
});

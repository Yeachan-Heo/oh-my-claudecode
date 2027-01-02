import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const failing = vi.hoisted(() => ({ path: '', read: 0, reads: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      if (args[0] === failing.path) {
        failing.reads += 1;
        if (failing.reads === failing.read) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
      }
      return actual.readFile(...args);
    }) as typeof actual.readFile,
  };
});

const { runPersistentRecoveryOwnerLoop } = await import('../runtime-cli.js');
const { absPath, TeamPaths } = await import('../state-paths.js');
const { reserveTeamInstance } = await import('../team-instance.js');
const { publishOwnerEpoch } = await import('../team-owner-epoch.js');

const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const teamName = 'owner-team';

describe('team instance checks of the persistent owner', () => {
  let cwd: string;
  let reservationPath: string;

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-instance-read-'));
    vi.stubEnv('HOME', cwd);
    vi.stubEnv('USERPROFILE', cwd);
    vi.stubEnv('OMC_STATE_DIR', undefined);
    const reservation = await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
    reservationPath = absPath(reservation.cwd, TeamPaths.teamInstanceReservation(reservation.workspace_hash, teamName));
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, instance_id: INSTANCE_ID, task: 'owner test', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 0, max_workers: 20, workers: [], created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`, next_task_id: 1, lifecycle_state: 'active', state_revision: 1,
      runtime_owner_epoch: publishOwnerEpoch(cwd, teamName, 1),
    }));
    Object.assign(failing, { path: reservationPath, read: 0, reads: 0 });
  });

  afterEach(() => {
    failing.path = '';
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  async function runOwner() {
    const intents = vi.fn(async () => undefined);
    const monitor = vi.fn(async () => null);
    let sleeps = 0;
    await runPersistentRecoveryOwnerLoop({ teamName, cwd, instanceId: INSTANCE_ID }, {
      expectedEpoch: 1,
      reconcileServices: async () => 'synced',
      processIntents: intents,
      monitor,
      shouldContinue: iteration => iteration < 2,
      sleep: async () => { sleeps += 1; },
    });
    return { intents: intents.mock.calls.length, monitors: monitor.mock.calls.length, sleeps };
  }

  // Each round checks the instance before the services, the intents and the monitor.
  it.each([
    ['intents', 2, { intents: 1, monitors: 2, sleeps: 1 }],
    ['monitor', 3, { intents: 2, monitors: 1, sleeps: 1 }],
  ])('keeps running when the instance cannot be read before the %s', async (_step, read, expected) => {
    failing.read = read;
    expect(await runOwner()).toEqual(expected);
    expect(failing.reads).toBe(6);
  });

  it('keeps running and does nothing while the reservation is malformed', async () => {
    writeFileSync(reservationPath, '{');
    expect(await runOwner()).toEqual({ intents: 0, monitors: 0, sleeps: 1 });
  });

  it('ends when the reservation is gone', async () => {
    rmSync(reservationPath);
    expect(await runOwner()).toEqual({ intents: 0, monitors: 0, sleeps: 0 });
  });

  it('ends when the reservation names another instance', async () => {
    rmSync(reservationPath);
    await reserveTeamInstance({ teamName: 'other-team', cwd, instanceId: '44444444-4444-4444-8444-444444444444' }).then((other) => {
      writeFileSync(reservationPath, JSON.stringify(other));
    });
    expect(await runOwner()).toEqual({ intents: 0, monitors: 0, sleeps: 0 });
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRemoteSpec, remoteSpecPath, writeRemoteSpec } from '../remote-launch.js';
import { writeRemoteLink } from '../remote-link.js';
import { remoteWorkerId, type RemoteLaunchSpec } from '../remote-protocol.js';
import { waitForRemoteConnection, writeRecoveryRemoteSpec } from '../runtime-v2.js';
import { absPath, TeamPaths } from '../state-paths.js';

const TEAM = 'remote-resume';
const WORKER = 'worker-1';
const HOST_NAME = 'build';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const WORKER_ID = remoteWorkerId(TEAM, WORKER, INSTANCE_ID);

let cwd = '';
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'remote-resume-')));
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  mkdirSync(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), { recursive: true });
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  cwd = '';
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
});

function remoteSpec(): RemoteLaunchSpec {
  return {
    host: HOST_NAME,
    host_id: 'host-1',
    repo: join(cwd, 'repo'),
    team: TEAM,
    worker: WORKER,
    worker_id: WORKER_ID,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: 'a'.repeat(40),
  };
}

function writeLink(launchAttemptId: string, state: 'connected' | 'reconnecting' | 'ended', lastError: string | null = null): Promise<void> {
  return writeRemoteLink(TEAM, WORKER, cwd, {
    host: HOST_NAME,
    state,
    since: new Date().toISOString(),
    launch_attempt_id: launchAttemptId,
    fetched_head: null,
    last_error: lastError,
  });
}

describe('waitForRemoteConnection', () => {
  it('ends at once when the host shows the new launch attempt connected', async () => {
    await writeLink('attempt-new', 'connected');

    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 60_000)).resolves.toEqual({ outcome: 'connected' });
  });

  it('waits through a reconnecting link and ends when the link connects', async () => {
    await writeLink('attempt-new', 'reconnecting');
    const connects = new Promise<void>((resolve) => setTimeout(resolve, 100)).then(() => writeLink('attempt-new', 'connected'));

    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 5_000)).resolves.toEqual({ outcome: 'connected' });
    await connects;
  });

  it('ends with the host reason when the link of this launch attempt ended', async () => {
    await writeLink('attempt-new', 'ended', 'remote_agent_ended');

    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 60_000)).resolves.toEqual({
      outcome: 'ended',
      reason: 'remote_agent_ended',
    });
  });

  it('does not take a connection of an earlier launch attempt', async () => {
    await writeLink('attempt-old', 'connected');

    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 50)).resolves.toEqual({ outcome: 'timeout' });
  });

  it('times out when the link record does not exist', async () => {
    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 50)).resolves.toEqual({ outcome: 'timeout' });
  });
});

describe('writeRecoveryRemoteSpec', () => {
  beforeEach(() => {
    writeRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER), remoteSpec());
  });

  it('writes the launch attempt a reattach expects and the conversation a recovery resumes', () => {
    writeRecoveryRemoteSpec(cwd, TEAM, WORKER, { expect_attempt_id: 'attempt-live', resume_session_id: 'session-1' });

    expect(readRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER))).toMatchObject({
      ...remoteSpec(),
      expect_attempt_id: 'attempt-live',
      resume_session_id: 'session-1',
    });
  });

  it('removes the fields an earlier recovery wrote that the next one does not set', () => {
    writeRecoveryRemoteSpec(cwd, TEAM, WORKER, { expect_attempt_id: 'attempt-live', resume_session_id: 'session-1' });
    writeRecoveryRemoteSpec(cwd, TEAM, WORKER, {});

    const written = readRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER));
    expect(written).not.toHaveProperty('expect_attempt_id');
    expect(written).not.toHaveProperty('resume_session_id');
    expect(written).toMatchObject(remoteSpec());
  });
});

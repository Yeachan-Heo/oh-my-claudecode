import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  awaitWorkerLaunchAcknowledgement,
  prepareWorkerLaunchAttempt,
  retireAndCleanupCurrentWorkerLaunchAttempt,
  type WorkerLaunchAttempt,
} from '../worker-launch-ack.js';
import { getWorkerProviderLiveness } from '../worker-provider-liveness.js';
import * as hostBoot from '../host-boot.js';
import { hostBootNow, isTeamFromEarlierBoot } from '../host-boot.js';
import * as processUtils from '../../platform/process-utils.js';

const TEAM = 'liveness-team';
const INSTANCE_ID = '44444444-4444-4444-8444-444444444444';

let cwd = '';
let restoreEnv: (() => void) | undefined;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-provider-liveness-'));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMC_STATE_DIR: process.env.OMC_STATE_DIR };
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  restoreEnv = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
});

afterEach(async () => {
  restoreEnv?.();
  await rm(cwd, { recursive: true, force: true });
});

async function acceptedAttempt(): Promise<WorkerLaunchAttempt> {
  const attempt = await prepareWorkerLaunchAttempt({
    cwd,
    teamName: TEAM,
    workerName: 'worker-1',
    instanceId: INSTANCE_ID,
    paneId: '%2',
    provider: 'claude',
    runtimeCliPath: '/runtime-cli.cjs',
    context: { kind: 'initial' },
  });
  const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
  await writeFile(attempt.ackPath, JSON.stringify({ ...expected, kind: 'worker_launch_ack', written_at: new Date().toISOString() }));
  await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 1_000, pollIntervalMs: 5 }))
    .resolves.toEqual({ ok: true });
  return attempt;
}

async function recordProviderExit(attempt: WorkerLaunchAttempt): Promise<void> {
  const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
  const processIdentity = {
    pid: 999_999,
    process_start_identity: process.platform === 'darwin' ? 'darwin:1:0' : `${process.platform}:1`,
    process_group_id: 999_999,
  };
  await writeFile(attempt.startedPath, JSON.stringify({
    ...expected, kind: 'worker_launch_provider_started', ...processIdentity, written_at: new Date().toISOString(),
  }));
  await writeFile(`${attempt.startedPath}.terminal`, JSON.stringify({
    ...expected,
    kind: 'worker_launch_provider_terminal',
    outcome: 'exit',
    cleanup_verified: true,
    child_reaped: true,
    ...processIdentity,
    written_at: new Date().toISOString(),
  }));
}

function worker(attemptId: string | undefined) {
  return { name: 'worker-1', pane_id: '%2', worker_cli: 'claude' as const, launch_attempt_id: attemptId };
}

async function spawnGroupWithLiveChild(): Promise<number> {
  const leader = spawn(process.execPath, ['-e',
    `const { spawn } = require('node:child_process');\n`
    + `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\n`
    + `child.unref();`,
  ], { detached: true, stdio: 'ignore' });
  const groupId = leader.pid!;
  await new Promise<void>((resolve, reject) => {
    leader.once('error', reject);
    leader.once('exit', () => resolve());
  });
  return groupId;
}

async function reusedIdentityOfCurrentProcess(): Promise<string> {
  const currentIdentity = await processUtils.getProcessStartIdentity(process.pid);
  expect(currentIdentity).toBeTruthy();
  return currentIdentity!.startsWith('ticks:')
    ? `ticks:${BigInt(currentIdentity!.slice('ticks:'.length)) + 1n}`
    : String(BigInt(currentIdentity!) + 1n);
}

describe('getWorkerProviderLiveness', () => {
  it('reports dead once the launch attempt records a reaped provider exit', async () => {
    const attempt = await acceptedAttempt();
    await recordProviderExit(attempt);

    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id)))
      .resolves.toBe('dead');
  });

  it('reports unknown before the provider has started', async () => {
    const attempt = await acceptedAttempt();

    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id)))
      .resolves.toBe('unknown');
  });

  it('proves a reused provider pid dead from an earlier boot before reporting liveness', async () => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const currentIdentity = await processUtils.getProcessStartIdentity(process.pid);
    expect(currentIdentity).toBeTruthy();
    const reusedIdentity = currentIdentity!.startsWith('ticks:')
      ? `ticks:${BigInt(currentIdentity!.slice('ticks:'.length)) + 1n}`
      : String(BigInt(currentIdentity!) + 1n);
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid: process.pid,
      process_start_identity: reusedIdentity, process_group_id: 999_999,
      written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));

    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id)))
      .resolves.toBe('unknown');
    if (process.platform === 'win32') {
      // Windows proves a restart only with boot ids on both sides; this start record has none, so nothing is proven.
      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: { currentBootTime: nowBoot.boot_time },
      }))
        .resolves.toBe('unknown');
      await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }
    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
      earlierBoot: { currentBootTime: nowBoot.boot_time },
    }))
      .resolves.toBe('dead');
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .resolves.toContain('"reason":"previous_boot"');
  });

  it('never proves a live provider dead, even when it started before the boot time', async () => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const currentIdentity = await processUtils.getProcessStartIdentity(process.pid);
    expect(currentIdentity).toBeTruthy();
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid: process.pid,
      process_start_identity: currentIdentity, process_group_id: 999_999,
      written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));

    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
      earlierBoot: { currentBootTime: nowBoot.boot_time },
    }))
      .resolves.toBe('alive');
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never proves a live provider dead from a wall-clock-only boot time change without a boot id', async () => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const currentIdentity = await processUtils.getProcessStartIdentity(process.pid);
    expect(currentIdentity).toBeTruthy();
    const nowBoot = hostBootNow();
    const recorded = { ...nowBoot, boot_id: null, boot_time: nowBoot.boot_time };
    const shifted = { ...nowBoot, boot_id: null, boot_time: nowBoot.boot_time + 3_600 };
    expect(isTeamFromEarlierBoot({ host_boot: recorded }, shifted)).toBe(true);
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid: process.pid,
      process_start_identity: currentIdentity, process_group_id: 999_999,
      written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));

    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
      earlierBoot: { currentBootTime: shifted.boot_time },
    }))
      .resolves.toBe('alive');
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('proves nothing from an earlier boot while the recorded identity is inconclusive', async () => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const currentIdentity = await processUtils.getProcessStartIdentity(process.pid);
    expect(currentIdentity).toBeTruthy();
    const reusedIdentity = currentIdentity!.startsWith('ticks:')
      ? `ticks:${BigInt(currentIdentity!.slice('ticks:'.length)) + 1n}`
      : String(BigInt(currentIdentity!) + 1n);
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid: process.pid,
      process_start_identity: reusedIdentity, process_group_id: 999_999,
      written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));

    const identitySpy = vi.spyOn(processUtils, 'isProcessIdentityLive').mockResolvedValue('unknown');
    try {
      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: { currentBootTime: nowBoot.boot_time },
      }))
        .resolves.toBe('unknown');
    } finally {
      identitySpy.mockRestore();
    }
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.runIf(process.platform !== 'win32').each([
    ['a dead provider', 999_999_999],
    ['a reused provider', process.pid],
  ])('does not prove %s ended by an earlier boot when its start is after the boot time', async (_name, pid) => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid,
      process_start_identity: pid === process.pid ? await reusedIdentityOfCurrentProcess() : '1',
      process_group_id: 999_998,
      written_at: new Date((nowBoot.boot_time + 600) * 1000).toISOString(),
    }));

    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
      earlierBoot: { currentBootTime: nowBoot.boot_time },
    })).resolves.toBe(pid === process.pid ? 'unknown' : 'dead');
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'ended_by_reboot', cleanup))
      .resolves.toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
    expect(processUtils.isProcessAlive(pid)).toBe(pid === process.pid);
  });

  it.runIf(process.platform !== 'win32').each([
    ['a dead provider with a missing start time', 999_999_999, undefined],
    ['a dead provider with a malformed start time', 999_999_999, 'not-a-date'],
    ['a reused provider with a missing start time', process.pid, undefined],
    ['a reused provider with a malformed start time', process.pid, 'not-a-date'],
  ])('does not prove %s ended by an earlier boot and keeps retirement refused', async (_name, pid, writtenAt) => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid,
      process_start_identity: pid === process.pid ? await reusedIdentityOfCurrentProcess() : '1',
      process_group_id: 999_998,
      written_at: writtenAt,
    }));

    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
      earlierBoot: { currentBootTime: nowBoot.boot_time },
    })).resolves.toBe('unknown');
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'ended_by_reboot', cleanup))
      .resolves.toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
    expect(processUtils.isProcessAlive(pid)).toBe(pid === process.pid);
  });

  it.runIf(process.platform === 'linux').each([
    ['the current boot id', '11111111-1111-4111-8111-111111111111'],
    ['no boot id', undefined],
    ['a malformed boot id', 'boot-earlier'],
  ])('does not let a forward clock step grant previous-boot cleanup to a launch with %s', async (_name, bootId) => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const groupId = await spawnGroupWithLiveChild();
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue('11111111-1111-4111-8111-111111111111');
    try {
      // The provider launched now, then the wall clock stepped forward: its start looks pre-boot to the clock check.
      const steppedBootTime = Math.floor(Date.now() / 1000) + 3_600;
      await writeFile(attempt.startedPath, JSON.stringify({
        ...expected, kind: 'worker_launch_provider_started', pid: groupId, process_start_identity: '1',
        process_group_id: groupId,
        ...(bootId !== undefined ? { boot_id: bootId } : {}),
        written_at: new Date().toISOString(),
      }));

      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: { currentBootTime: steppedBootTime },
      })).resolves.toBe('dead');
      await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
      const cleanup = vi.fn(async () => true);
      await expect(retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'ended_by_reboot', cleanup))
        .resolves.toBe(false);
      expect(cleanup).not.toHaveBeenCalled();
      expect(() => process.kill(-groupId, 0)).not.toThrow();
    } finally {
      bootSpy.mockRestore();
      try { process.kill(-groupId, 'SIGKILL'); } catch { /* already absent */ }
    }
  });

  it.each([
    ['a legacy worker without a launch attempt', INSTANCE_ID, undefined],
    ['a team without an instance id', undefined, 'attempt-1'],
    ['an attempt id with no receipt on disk', INSTANCE_ID, 'attempt-missing'],
  ])('reports unknown for %s', async (_name, instanceId, attemptId) => {
    await expect(getWorkerProviderLiveness(TEAM, cwd, instanceId, worker(attemptId)))
      .resolves.toBe('unknown');
  });
});

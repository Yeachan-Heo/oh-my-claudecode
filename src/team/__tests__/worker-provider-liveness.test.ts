import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
const CURRENT_BOOT_ID = '11111111-1111-4111-8111-111111111111';
const EARLIER_BOOT_ID = '22222222-2222-4222-8222-222222222222';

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

  it('proves a reused provider pid dead from an earlier boot only with a changed boot id', async () => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const reusedIdentity = await reusedIdentityOfCurrentProcess();
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid: process.pid,
      process_start_identity: reusedIdentity, process_group_id: 999_999,
      written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));

    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id)))
      .resolves.toBe('unknown');
    // A pre-boot wall-clock reading without a launch-bound boot id is not reboot evidence.
    await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
      earlierBoot: true,
    })).resolves.toBe('unknown');
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    if (process.platform === 'win32') {
      // Windows proves a restart only with boot ids on both sides; this start record has none, so nothing is proven.
      return;
    }
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await writeFile(attempt.startedPath, JSON.stringify({
        ...JSON.parse(await readFile(attempt.startedPath, 'utf8')), boot_id: EARLIER_BOOT_ID,
      }));
      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: true,
      })).resolves.toBe('dead');
      await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
        .resolves.toContain('"reason":"previous_boot"');
    } finally {
      bootSpy.mockRestore();
    }
  });

  it('never proves a live provider dead, even when its boot id changed', async () => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const currentIdentity = await processUtils.getProcessStartIdentity(process.pid);
    expect(currentIdentity).toBeTruthy();
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid: process.pid,
      process_start_identity: currentIdentity, process_group_id: 999_999,
      boot_id: EARLIER_BOOT_ID, written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: true,
      })).resolves.toBe('alive');
    } finally {
      bootSpy.mockRestore();
    }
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
      earlierBoot: true,
    }))
      .resolves.toBe('alive');
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('proves nothing from an earlier boot while the recorded identity is inconclusive', async () => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const usedIdentity = await reusedIdentityOfCurrentProcess();
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid: process.pid,
      process_start_identity: usedIdentity, process_group_id: 999_999,
      boot_id: EARLIER_BOOT_ID, written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));

    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    const identitySpy = vi.spyOn(processUtils, 'isProcessIdentityLive').mockResolvedValue('unknown');
    try {
      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: true,
      }))
        .resolves.toBe('unknown');
    } finally {
      identitySpy.mockRestore();
      bootSpy.mockRestore();
    }
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.runIf(process.platform !== 'win32').each([
    ['a dead provider', 999_999_999],
    ['a reused provider', process.pid],
  ])('does not prove %s ended by an earlier boot without a launch boot id', async (_name, pid) => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid,
      process_start_identity: pid === process.pid ? await reusedIdentityOfCurrentProcess() : '1',
      process_group_id: 999_998,
      written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: true,
      })).resolves.toBe(pid === process.pid ? 'unknown' : 'dead');
    } finally {
      bootSpy.mockRestore();
    }
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'ended_by_reboot', cleanup))
      .resolves.toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
    expect(processUtils.isProcessAlive(pid)).toBe(pid === process.pid);
  });

  it.runIf(process.platform !== 'win32').each([
    ['the current boot id', CURRENT_BOOT_ID],
    ['a malformed boot id', 'boot-earlier'],
  ])('does not prove a dead provider ended by an earlier boot with %s', async (_name, bootId) => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid: 999_999_999, process_start_identity: '1',
      process_group_id: 999_998, boot_id: bootId,
      written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: true,
      })).resolves.toBe('dead');
    } finally {
      bootSpy.mockRestore();
    }
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'ended_by_reboot', cleanup))
      .resolves.toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== 'win32').each([
    ['unreadable', null],
    ['malformed', 'not-a-boot-id'],
  ])('does not prove a dead provider ended by an earlier boot when the current boot id is %s and the saved boot id is valid', async (_name, currentBootId) => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const nowBoot = hostBootNow();
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected, kind: 'worker_launch_provider_started', pid: 999_999_999, process_start_identity: '1',
      process_group_id: 999_998, boot_id: EARLIER_BOOT_ID,
      written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
    }));
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(currentBootId);
    try {
      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: true,
      })).resolves.toBe('dead');
    } finally {
      bootSpy.mockRestore();
    }
    await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'ended_by_reboot', cleanup))
      .resolves.toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== 'win32')('refuses a start receipt bound to another launch during earlier-boot liveness', async () => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const nowBoot = hostBootNow();
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await writeFile(attempt.startedPath, JSON.stringify({
        ...expected, nonce: randomUUID(), kind: 'worker_launch_provider_started', pid: process.pid,
        process_start_identity: await reusedIdentityOfCurrentProcess(), process_group_id: 999_999,
        boot_id: EARLIER_BOOT_ID, written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
      }));
      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: true,
      })).resolves.toBe('unknown');
      await expect(readFile(`${attempt.startedPath}.termination-complete`, 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      bootSpy.mockRestore();
    }
  });

  it.runIf(process.platform === 'linux').each([
    ['the current boot id', CURRENT_BOOT_ID],
    ['no boot id', undefined],
    ['a malformed boot id', 'boot-earlier'],
  ])('never grants previous-boot cleanup to a launch with %s', async (_name, bootId) => {
    const attempt = await acceptedAttempt();
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const groupId = await spawnGroupWithLiveChild();
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await writeFile(attempt.startedPath, JSON.stringify({
        ...expected, kind: 'worker_launch_provider_started', pid: groupId, process_start_identity: '1',
        process_group_id: groupId,
        ...(bootId !== undefined ? { boot_id: bootId } : {}),
        written_at: new Date().toISOString(),
      }));

      await expect(getWorkerProviderLiveness(TEAM, cwd, INSTANCE_ID, worker(attempt.attempt_id), {
        earlierBoot: true,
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

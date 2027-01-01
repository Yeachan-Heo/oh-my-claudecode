import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { requestOwnerShutdown, retireServiceOwnerGroupUnderLock } from '../runtime-owner-shutdown.js';
import { inspectServiceOwnerGroup, isServiceOwnerGroupConfirmedStopped, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { readLinuxProcStat, SCALE_UP_DESCENDANT_ENV_KEY } from '../scale-up-descendants.js';
import { createRecoveryOwnerClient } from '../runtime-owner-client.js';
import { canonicalRecoveryPayloadHash, reserveRecoveryRequest } from '../recovery-request-store.js';
import { createTeamInstanceBinding } from '../team-instance.js';
import { absPath, TeamPaths } from '../state-paths.js';
import {
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  isProcessIdentityDead,
  publishOwnerEpoch,
} from '../team-owner-epoch.js';
import {
  INSTANCE_ID,
  TEAM,
  buildDeadIdentity,
  bumpStrict,
  bumpTicks,
  installOwnerGroupEnvironmentHooks,
  mkdtempSync,
  seedServiceTeam,
  spawnLiveChild,
  spawnOrphanGroupMember,
  spawnOrphanSessionMember,
  spawnRuntimeOwner,
  useOwnerGroupResources,
  writeOwnerIntoConfig,
} from './helpers/runtime-owner-group-fixture.js';

installOwnerGroupEnvironmentHooks();

describe('service owner group classification and recovery', () => {
  const { dirs, children, memberCleanups } = useOwnerGroupResources();

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'treats a reused PID as stopped, sends no signal, and allows cleanup',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-reused-pid-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const child = spawnLiveChild();
      children.push(child);
      const liveStart = currentProcessStartIdentity(child.pid!);
      const liveStrict = currentStrictProcessStartIdentity(child.pid!);
      if (!liveStart || !liveStrict) throw new Error('fixture live identity unavailable');
      const owner = publishOwnerEpoch(cwd, TEAM, 1, {
        pid: child.pid!,
        processStartedAt: bumpTicks(liveStart),
        serviceOwnerStartedAt: bumpStrict(liveStrict),
        nonce: 'reused-owner',
      });
      writeOwnerIntoConfig(cwd, TEAM, owner);
      expect(isServiceOwnerGroupConfirmedStopped(child.pid!, owner.process_started_at, owner.service_owner_started_at)).toBe(true);
      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
        .resolves.toEqual({ outcome: 'cleaned' });
      expect(retryLocally).toHaveBeenCalledTimes(1);
      expect(() => process.kill(child.pid!, 0)).not.toThrow();
    },
  );

  it.skipIf(process.platform !== 'linux').each([
    ['a recovery successor', { OMC_RECOVERY_OWNER_INPUT: JSON.stringify({ instanceId: INSTANCE_ID }) }, true],
    ['a runtime started by the MCP server', { OMC_TEAM_RUNTIME_INSTANCE_ID: INSTANCE_ID }, true],
    ['a runtime of another instance', { OMC_TEAM_RUNTIME_INSTANCE_ID: '00000000-0000-4000-8000-000000000000' }, false],
  ])(
    'retires a Linux owner only when its launch names this instance: %s',
    async (_name, env, retired) => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-recovery-successor-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const child = await spawnRuntimeOwner(cwd, env);
      children.push(child);
      const liveStart = currentProcessStartIdentity(child.pid!);
      const liveStrict = currentStrictProcessStartIdentity(child.pid!);
      if (!liveStart || !liveStrict) throw new Error('fixture live identity unavailable');
      const owner = publishOwnerEpoch(cwd, TEAM, 1, {
        pid: child.pid!,
        processStartedAt: liveStart,
        serviceOwnerStartedAt: liveStrict,
        nonce: 'recovery-successor-owner',
      });
      writeOwnerIntoConfig(cwd, TEAM, owner);
      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retirement = retireServiceOwnerGroupUnderLock(binding, owner, false);
      if (retired) await expect(retirement).resolves.toBe(true);
      else await expect(retirement).rejects.toThrow('runtime_owner_fence_lost');
      expect(isProcessIdentityDead(owner)).toBe(retired);
    },
  );

  it.skipIf(process.platform !== 'linux').each([
    ['retires', 'a failed scale-down', 'active_scale_down', { phase: 'failed' }, 'none', undefined],
    ['retires', 'a failed scale-down of a live process', 'active_scale_down', { phase: 'failed', live: true }, 'none', undefined],
    ['retires', 'a scale-down whose process is gone', 'active_scale_down', { phase: 'effects' }, 'none', undefined],
    ['retires', 'a scale-up whose process is gone', 'active_scale_up', { phase: 'effects' }, 'none', undefined],
    ['keeps', 'a scale-down that still runs', 'active_scale_down', { phase: 'effects', live: true }, 'none', 'shutdown_request_timeout'],
    ['keeps', 'a failed scale-down with a child that still runs', 'active_scale_down', { phase: 'failed' }, 'marked', 'shutdown_blocked:active_scale_down:scale-op:scale_down_descendants_alive'],
    ['keeps', 'a failed scale-up with a child that still runs', 'active_scale_up', { phase: 'failed' }, 'marked', 'shutdown_blocked:active_scale_up:scale-op:scale_up_descendants_alive'],
  ] as const)('%s a live owner that does not answer a forced shutdown, after %s', async (_result, _name, key, { phase, ...process_ }, child, error) => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-silent-owner-'));
    dirs.push(cwd);
    seedServiceTeam(cwd);
    const runtime = await spawnRuntimeOwner(cwd, { OMC_RECOVERY_OWNER_INPUT: JSON.stringify({ instanceId: INSTANCE_ID }) });
    children.push(runtime);
    const owner = publishOwnerEpoch(cwd, TEAM, 1, {
      pid: runtime.pid!,
      processStartedAt: currentProcessStartIdentity(runtime.pid!)!,
      serviceOwnerStartedAt: currentStrictProcessStartIdentity(runtime.pid!)!,
      nonce: 'silent-owner',
    });
    writeOwnerIntoConfig(cwd, TEAM, owner);
    const marker = `silent-owner-${randomUUID()}`;
    if (child === 'marked') {
      const hook = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], {
        env: { ...process.env, [SCALE_UP_DESCENDANT_ENV_KEY]: marker }, stdio: ['ignore', 'pipe', 'ignore'],
      });
      children.push(hook);
      await once(hook.stdout!, 'data');
    }
    const configPath = absPath(cwd, TeamPaths.config(TEAM));
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const now = new Date().toISOString();
    config[key] = {
      operation_id: 'scale-op', phase, state_revision: config.state_revision, created_at: now, updated_at: now, descendant_marker: marker,
      ...('live' in process_ ? { pid: process.pid, process_started_at: currentProcessStartIdentity()! } : { pid: 2_147_483_647, process_started_at: 'linux:1' }),
      ...(key === 'active_scale_down' ? { workers: [] } : {}),
    };
    writeFileSync(configPath, JSON.stringify(config));

    const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
    // On a busy machine the scan for children can answer that processes changed all the time. Nothing was signalled then, so it is asked again.
    const until = Date.now() + 60_000;
    const retire = async (): Promise<unknown> => {
      try {
        return await retireServiceOwnerGroupUnderLock(binding, owner, false, true);
      } catch (failure) {
        if (Date.now() > until || !String(failure).includes('proc_entries_changing')) throw failure;
        expect(isProcessIdentityDead(owner)).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 100));
        return retire();
      }
    };
    const retirement = retire();
    if (error === undefined) await expect(retirement).resolves.toBe(true);
    else await expect(retirement).rejects.toThrow(error);
    expect(isProcessIdentityDead(owner)).toBe(error === undefined);
  }, 90_000);

  it.skipIf(process.platform !== 'linux')(
    'treats a different boot id in the strict identity as stopped and sends no signal',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-different-boot-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const child = spawnLiveChild();
      children.push(child);
      const liveStart = currentProcessStartIdentity(child.pid!);
      const liveStrict = currentStrictProcessStartIdentity(child.pid!);
      if (!liveStart || !liveStrict) throw new Error('fixture live identity unavailable');
      const otherBootStrict = liveStrict.replace(
        /^linux:([^:]+):/,
        'linux:00000000-0000-0000-0000-000000000000:',
      );
      const owner = publishOwnerEpoch(cwd, TEAM, 1, {
        pid: child.pid!,
        processStartedAt: bumpTicks(liveStart),
        serviceOwnerStartedAt: otherBootStrict,
        nonce: 'other-boot-owner',
      });
      writeOwnerIntoConfig(cwd, TEAM, owner);
      expect(isServiceOwnerGroupConfirmedStopped(child.pid!, owner.process_started_at, owner.service_owner_started_at)).toBe(true);
      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
        .resolves.toEqual({ outcome: 'cleaned' });
      expect(retryLocally).toHaveBeenCalledTimes(1);
      expect(() => process.kill(child.pid!, 0)).not.toThrow();
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'refuses unproven group members with their pids and sends no signal when strict identity is missing',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-missing-strict-members-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const group = await spawnOrphanGroupMember();
      memberCleanups.push(group.cleanup);
      const start = buildDeadIdentity(identity => bumpTicks(identity));
      const owner = publishOwnerEpoch(cwd, TEAM, 1, {
        pid: group.leaderPid,
        processStartedAt: start,
        nonce: 'unproven-group-owner',
      });
      writeOwnerIntoConfig(cwd, TEAM, owner);
      expect(isServiceOwnerGroupConfirmedStopped(group.leaderPid, start)).toBe(false);
      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
        .rejects.toThrow(new RegExp(`runtime_owner_group_unverified:pids=.*${group.memberPid}`));
      expect(retryLocally).not.toHaveBeenCalled();
      expect(() => process.kill(group.memberPid, 0)).not.toThrow();
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'finds and kills a member of a Linux owner session that left its process group',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-session-member-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const session = await spawnOrphanSessionMember();
      memberCleanups.push(session.cleanup);
      expect(inspectServiceOwnerGroup(session.leaderPid, session.leaderStart, session.leaderStrict)).toEqual({
        status: 'ours-running', pids: [session.memberPid], leaderAlive: false,
      });
      expect(isServiceOwnerGroupConfirmedStopped(
        session.leaderPid, session.leaderStart, session.leaderStrict,
      )).toBe(false);
      await expect(terminateServiceOwnerProcessGroup(
        session.leaderPid, session.leaderStart, session.leaderStrict, 5_000,
      )).resolves.toBe('terminated');
      expect(['Z', 'X', undefined]).toContain(readLinuxProcStat(session.memberPid)?.state);
      expect(isServiceOwnerGroupConfirmedStopped(
        session.leaderPid, session.leaderStart, session.leaderStrict,
      )).toBe(true);
    },
    20_000,
  );

  it('unblocks persistent recovery admission when a dead owner PID was reused', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-recovery-reused-'));
    dirs.push(cwd);
    seedServiceTeam(cwd);
    const child = spawnLiveChild();
    children.push(child);
    const liveStart = currentProcessStartIdentity(child.pid!);
    const liveStrict = currentStrictProcessStartIdentity(child.pid!);
    if (!liveStart || !liveStrict) throw new Error('fixture live identity unavailable');
    publishOwnerEpoch(cwd, TEAM, 1, {
      pid: child.pid!,
      processStartedAt: bumpTicks(liveStart),
      serviceOwnerStartedAt: bumpStrict(liveStrict),
      nonce: 'reused-recovery-owner',
    });
    const requestId = `reused-recovery-${randomUUID()}`;
    const recoveryId = `reused-recovery-id-${randomUUID()}`;
    const payload = {
      operation: 'recover-worker' as const,
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName: TEAM,
      workerName: 'worker-1',
      instanceId: INSTANCE_ID,
    };
    reserveRecoveryRequest(cwd, requestId, payload, recoveryId);
    const intentPath = absPath(cwd, TeamPaths.recoveryIntent(TEAM, recoveryId));
    mkdirSync(join(intentPath, '..'), { recursive: true });
    writeFileSync(intentPath, JSON.stringify({
      schema_version: 1,
      kind: 'recover-worker',
      request_id: requestId,
      recovery_id: recoveryId,
      operation: payload.operation,
      workspace_hash: payload.workspaceHash,
      payload_hash: canonicalRecoveryPayloadHash(payload),
      team_name: TEAM,
      worker_name: 'worker-1',
      instance_id: INSTANCE_ID,
      created_at: new Date().toISOString(),
    }));
    const bootstrapOwner = vi.fn(async () => false);
    const client = createRecoveryOwnerClient(vi.fn(), {
      persistentOwnerBootstrap: true,
      minTimeoutMs: 100,
      maxTimeoutMs: 100,
      pollIntervalMs: 10,
      bootstrapOwner,
    });
    await client.recoverDeadWorker({
      teamName: TEAM,
      cwd,
      workerName: 'worker-1',
      requestId,
      instanceId: INSTANCE_ID,
      timeoutMs: 100,
    });
    expect(bootstrapOwner).toHaveBeenCalledTimes(1);
  });
});

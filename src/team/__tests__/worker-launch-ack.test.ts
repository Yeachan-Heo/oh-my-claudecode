import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import * as processUtils from '../../platform/process-utils.js';
import * as hostBoot from '../host-boot.js';
import {
  awaitWorkerLaunchAcknowledgement,
  awaitWorkerLaunchProviderStarted,
  buildWorkerLaunchBootstrapSpec,
  buildWindowsSupervisorInvocation,
  buildWindowsSupervisorSource,
  cleanupWorkerLaunchTransport,
  observeWorkerLaunchProvider,
  isWorkerLaunchAttemptAccepted,
  isWorkerLaunchProviderStarted,
  isWorkerLaunchRetirementPending,
  loadWorkerLaunchAttempt,
  loadCurrentWorkerLaunchAttempt,
  loadPendingWorkerLaunchAttempt,
  prepareWorkerLaunchAttempt,
  WORKER_LAUNCH_RECORD_UNREADABLE,
  materializeWorkerLaunchTransport,
  runWorkerLaunchBootstrap,
  readAndConsumeWorkerLaunchDescriptor,
  readWorkerLaunchBinaryAttestationFailure,
  endWorkerLaunchOfEarlierBoot,
  recordWorkerLaunchEndedByReboot,
  retireWorkerLaunchAttempt,
  addToWorkerLaunchFencedCapture,
  discardWorkerLaunchFencedCapture,
  retireAndCleanupCurrentWorkerLaunchAttempt,
  terminateWorkerLaunchProvider,
  revokeWorkerLaunchAttempt,
  withWorkerLaunchAttemptFence,
  buildProviderEnvironment,
  buildProviderSpawnInvocation,
  buildProviderSpawnEnvironment,
  materializeProviderSpawnInvocation,
  workerSupervisorCommand,
} from '../worker-launch-ack.js';
import type { WorkerLaunchBootstrapSpec } from '../worker-launch-ack.js';
import {
  captureOwnedProcessGroup,
  getProcessStartIdentity,
  isProcessAlive,
  terminateOwnedProcessGroup,
  terminateOwnedProcessTree,
} from '../../platform/process-utils.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getWorkerEnv } from '../model-contract.js';
import { attestBinary } from '../binary-attestation.js';

let cwd = '';
const disposableProviders = new Set<ReturnType<typeof spawn>>();
const CURRENT_BOOT_ID = '11111111-1111-4111-8111-111111111111';
const EARLIER_BOOT_ID = '22222222-2222-4222-8222-222222222222';

// These waits poll for a condition produced by a spawned process, so they
// return as soon as it holds and the bound only matters on failure. A 2s bound
// was tight enough that a loaded CI runner could miss a legitimate
// acknowledgement, reddening unrelated pull requests.
const LAUNCH_WAIT_TIMEOUT_MS = 15_000;
let fixtureEnvCaptured = false;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let originalStateDir: string | undefined;

function isolateFixtureRoot(root: string): void {
  if (!fixtureEnvCaptured) {
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    originalStateDir = process.env.OMC_STATE_DIR;
    fixtureEnvCaptured = true;
  }
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
}

async function createFixture(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  isolateFixtureRoot(root);
  return root;
}

function restoreFixtureEnv(): void {
  if (!fixtureEnvCaptured) return;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = originalStateDir;
  fixtureEnvCaptured = false;
  originalHome = undefined;
  originalUserProfile = undefined;
  originalStateDir = undefined;
}
async function removeFixtureDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOTEMPTY' && code !== 'EBUSY' && code !== 'EPERM') throw error;
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  await rm(dir, { recursive: true, force: true });
}


afterEach(async () => {
  for (const child of [...disposableProviders]) await stopDisposableProvider(child).catch(() => undefined);
  vi.unstubAllEnvs();
  restoreFixtureEnv();
  if (cwd) await removeFixtureDir(cwd);
  cwd = '';
});

async function attempt(paneId = '%2') {
  cwd = await createFixture('worker-launch-ack-');
  return prepareWorkerLaunchAttempt({
    cwd,
    teamName: 'launch-team',
    workerName: 'worker-1',
    instanceId: randomUUID(),
    paneId,
    provider: 'codex',
    runtimeCliPath: '/runtime-cli.cjs',
  });
}

/** Starts a process group whose leader exits while a child stays in it. Returns the group id; the caller kills the group. */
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

async function acceptFixtureAttempt(launchAttempt: Awaited<ReturnType<typeof attempt>>): Promise<Record<string, unknown>> {
  const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8')) as Record<string, unknown>;
  await writeFile(launchAttempt.ackPath, JSON.stringify({
    ...expected,
    kind: 'worker_launch_ack',
    written_at: new Date().toISOString(),
  }), 'utf8');
  await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
    timeoutMs: 500,
    pollIntervalMs: 5,
  })).resolves.toEqual({ ok: true });
  return expected;
}

async function writeBoundCompletionEvidence(
  launchAttempt: Awaited<ReturnType<typeof attempt>>,
  completionPath: string,
  options: { marker?: Record<string, unknown> | false } = {},
): Promise<void> {
  const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8')) as Record<string, unknown>;
  const completionSpec = buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd);
  const processStartIdentity = await getProcessStartIdentity(process.pid);
  if (!processStartIdentity) throw new Error('worker_launch_test_process_identity_missing');
  await writeFile(launchAttempt.startedPath, JSON.stringify({
    ...expected,
    kind: 'worker_launch_provider_started',
    pid: process.pid,
    process_start_identity: processStartIdentity,
    supervisor_completion_path: completionPath,
    containment_nonce: completionSpec.containment_nonce,
    authority_digest: completionSpec.authority_digest,
    written_at: new Date().toISOString(),
  }), 'utf8');
  await writeFile(`${launchAttempt.startedPath}.completion-binding`, JSON.stringify({
    ...expected,
    kind: 'worker_launch_completion_binding',
    completion_path: completionPath,
    containment_nonce: completionSpec.containment_nonce,
    authority_digest: completionSpec.authority_digest,
    written_at: new Date().toISOString(),
  }), 'utf8');
  await writeFile(launchAttempt.transportOwnerPath, JSON.stringify({
    ...expected,
    kind: 'worker_launch_transport_owner',
    authority_digest: completionSpec.authority_digest,
  }), 'utf8');
  if (options.marker !== false) {
    await writeFile(completionPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_completion',
      containment_nonce: completionSpec.containment_nonce,
      authority_digest: completionSpec.authority_digest,
      exit_code: 0,
      ...options.marker,
    }), 'utf8');
  }
}

async function spawnDisposableProvider(): Promise<{
  child: ReturnType<typeof spawn>;
  pid: number;
  processStartIdentity: string;
  processGroupId: number;
}> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    detached: process.platform !== 'win32',
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  const pid = child.pid;
  if (!pid) throw new Error('disposable_provider_pid_missing');
  const processStartIdentity = await getProcessStartIdentity(pid);
  const ownedGroup = captureOwnedProcessGroup(pid);
  if (!processStartIdentity || (process.platform !== 'win32' && !ownedGroup)) {
    child.kill('SIGKILL');
    throw new Error('disposable_provider_identity_missing');
  }
  child.unref();
  disposableProviders.add(child);
  return {
    child,
    pid,
    processStartIdentity,
    processGroupId: ownedGroup?.processGroupId ?? 1,
  };
}

async function stopDisposableProvider(child: ReturnType<typeof spawn>): Promise<void> {
  try {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }
    await new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 500);
      timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  } finally {
    disposableProviders.delete(child);
  }
}

describe('worker launch acknowledgement', () => {
  it.each([true, false])('gives the Windows supervisor the authority digest preimage, attestation switch %s', async (switchOn) => {
    vi.stubEnv('OMC_WORKER_BINARY_ATTEST', switchOn ? '1' : '');
    try {
      const launchAttempt = await attempt();
      // A binary the test owns, not process.execPath: attestBinary refuses a Node under a directory other users can write
      // (a hosted CI tool cache), so the check would depend on the machine.
      const binary = join(cwd, 'attested-provider');
      writeFileSync(binary, '#!/bin/sh\nexit 0\n');
      chmodSync(binary, 0o755);
      chmodSync(cwd, 0o755);
      const spec = buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        ['codex'],
        cwd,
        { platform: 'win32', ...(switchOn ? { binaryAttestation: attestBinary(binary) } : {}) },
      );
      expect(spec.binary_attestation_required === true).toBe(switchOn);
      const invocation = buildWindowsSupervisorInvocation(spec, { SystemRoot: 'C:\\Windows' });
      if (!invocation.stdinPayload) throw new Error('worker_launch_test_supervisor_payload_missing');
      const payload = JSON.parse(invocation.stdinPayload) as { canonical_json: string; authority_digest: string };
      expect(payload.authority_digest).toBe(spec.authority_digest);
      expect(createHash('sha256').update(payload.canonical_json, 'utf8').digest('hex')).toBe(spec.authority_digest);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a missing or invalid immutable instance id without generating a fallback', async () => {
    cwd = await createFixture('worker-launch-instance-id-');
    await expect(prepareWorkerLaunchAttempt({
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: undefined as unknown as string,
      paneId: '%2',
      provider: 'codex',
      runtimeCliPath: '/runtime-cli.cjs',
    })).rejects.toThrow('worker_launch_instance_id_invalid');
    await expect(prepareWorkerLaunchAttempt({
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: 'not-a-uuid',
      paneId: '%2',
      provider: 'codex',
      runtimeCliPath: '/runtime-cli.cjs',
    })).rejects.toThrow('worker_launch_instance_id_invalid');
  });

  it('observes a live provider from an exact accepted launch receipt', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const processStartIdentity = await getProcessStartIdentity(process.pid);
    if (!processStartIdentity) throw new Error('worker_launch_test_process_identity_missing');
    await writeFile(launchAttempt.startedPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: process.pid,
      process_start_identity: processStartIdentity,
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('alive');
  });

  it('returns unknown when the accepted launch loses its acknowledgement receipt', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const processStartIdentity = await getProcessStartIdentity(process.pid);
    if (!processStartIdentity) throw new Error('worker_launch_test_process_identity_missing');
    await rm(launchAttempt.ackPath);
    await writeFile(launchAttempt.startedPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: process.pid,
      process_start_identity: processStartIdentity,
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
  });

  it('observes a dead provider after its exact process identity exits', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const disposable = await spawnDisposableProvider();
    const { child, pid, processStartIdentity } = disposable;
    await stopDisposableProvider(child);
    await writeFile(launchAttempt.startedPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_started',
      pid,
      process_start_identity: processStartIdentity,
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('dead');
  });

  it('returns unknown when process identity observation is inconclusive', async () => {
    vi.resetModules();
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const identitySpy = vi.spyOn(dynamicProcessUtils, 'isProcessIdentityLive')
      .mockResolvedValue('unknown');
    try {
      const workerLaunch = await import('../worker-launch-ack.js');
      const launchAttempt = await attempt();
      const expected = await acceptFixtureAttempt(launchAttempt);
      const processStartIdentity = await getProcessStartIdentity(process.pid);
      if (!processStartIdentity) throw new Error('worker_launch_test_process_identity_missing');
      await writeFile(launchAttempt.startedPath, JSON.stringify({
        ...expected,
        kind: 'worker_launch_provider_started',
        pid: process.pid,
        process_start_identity: processStartIdentity,
        written_at: new Date().toISOString(),
      }), 'utf8');

      await expect(workerLaunch.observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
    } finally {
      identitySpy.mockRestore();
      vi.resetModules();
    }
  });

  it('returns unknown for a live process with a mismatched start identity', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const processStartIdentity = await getProcessStartIdentity(process.pid);
    if (!processStartIdentity) throw new Error('worker_launch_test_process_identity_missing');
    const mismatchedIdentity = processStartIdentity.startsWith('ticks:')
      ? `ticks:${BigInt(processStartIdentity.slice('ticks:'.length)) + 1n}`
      : String(BigInt(processStartIdentity) + 1n);
    await writeFile(launchAttempt.startedPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: process.pid,
      process_start_identity: mismatchedIdentity,
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
  });

  it.runIf(process.platform !== 'win32')('observes a reaped provider as dead without requiring tree cleanup proof', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const processStartIdentity = await getProcessStartIdentity(process.pid);
    const processGroup = captureOwnedProcessGroup(process.pid);
    if (!processStartIdentity || !processGroup) throw new Error('worker_launch_test_process_identity_missing');
    const started = {
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: process.pid,
      process_start_identity: processStartIdentity,
      process_group_id: processGroup.processGroupId,
      written_at: new Date().toISOString(),
    };
    await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({
      ...started,
      kind: 'worker_launch_provider_terminal',
      outcome: 'cleanup_unverified',
      cleanup_verified: false,
      child_reaped: true,
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('dead');
  });

  it.runIf(process.platform !== 'win32')('waits for the cleanup proof of a reaped provider while the wrapper finishes checking its process group', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const processStartIdentity = await getProcessStartIdentity(process.pid);
    const processGroup = captureOwnedProcessGroup(process.pid);
    if (!processStartIdentity || !processGroup) throw new Error('worker_launch_test_process_identity_missing');
    const started = {
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: process.pid,
      process_start_identity: processStartIdentity,
      process_group_id: processGroup.processGroupId,
      written_at: new Date().toISOString(),
    };
    const provisionalTerminal = {
      ...started,
      kind: 'worker_launch_provider_terminal',
      outcome: 'cleanup_unverified',
      cleanup_verified: false,
      child_reaped: true,
      written_at: new Date().toISOString(),
    };
    await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify(provisionalTerminal), 'utf8');

    const termination = terminateWorkerLaunchProvider(launchAttempt, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({
      ...provisionalTerminal,
      outcome: 'exit',
      cleanup_verified: true,
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(termination).resolves.toBe(true);
  });

  it('returns unknown while an exact retirement receipt is still awaiting cleanup', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const processStartIdentity = await getProcessStartIdentity(process.pid);
    if (!processStartIdentity) throw new Error('worker_launch_test_process_identity_missing');
    await writeFile(launchAttempt.startedPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: process.pid,
      process_start_identity: processStartIdentity,
      written_at: new Date().toISOString(),
    }), 'utf8');
    await writeFile(`${launchAttempt.decisionPath}.retired`, JSON.stringify({
      ...expected,
      kind: 'worker_launch_retired',
      reason: 'test_cleanup_pending',
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
  });

  it('observes a retired attempt as dead from its exact cleanup-complete receipt', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    await rm(launchAttempt.currentPath);
    await writeFile(`${launchAttempt.decisionPath}.retired`, JSON.stringify({
      ...expected,
      kind: 'worker_launch_retired',
      reason: 'test_cleanup',
      written_at: new Date().toISOString(),
    }), 'utf8');
    await writeFile(`${launchAttempt.decisionPath}.retired.cleanup-complete`, JSON.stringify({
      ...expected,
      kind: 'worker_launch_cleanup_complete',
      reason: 'test_cleanup',
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('dead');
  });

  it('accepts only the exact child-written acknowledgement before running the provider', async () => {
    const launchAttempt = await attempt();
    const stopPath = join(cwd, 'provider-stop');
    const spec = buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', `const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(${JSON.stringify(stopPath)}))process.exit(0)},10)`],
      cwd,
    );

    const bootstrap = runWorkerLaunchBootstrap(spec);
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: true });
    await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
      timeoutMs: 10_000,
      pollIntervalMs: 5,
    })).resolves.toBe(true);
    await writeFile(stopPath, 'stop', 'utf8');
    await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
    await expect(isWorkerLaunchAttemptAccepted(launchAttempt)).resolves.toBe(true);

    const decision = JSON.parse(await readFile(launchAttempt.decisionPath, 'utf8'));
    expect(decision).toMatchObject({
      kind: 'worker_launch_decision',
      decision: 'accepted',
      attempt_id: launchAttempt.attempt_id,
      nonce: launchAttempt.nonce,
      pane_id: '%2',
    });
  });

  it.each([
    ['zero pid', 0, 'identity'],
    ['negative pid', -1, 'identity'],
    ['empty identity', process.pid, ''],
    ['stale identity', process.pid, 'stale:identity'],
  ])('rejects %s provider-start handoff evidence', async (_case, pid, processStartIdentity) => {
    const launchAttempt = await attempt();
    await writeFile(launchAttempt.ackPath, JSON.stringify({
      schema_version: launchAttempt.schema_version,
      attempt_id: launchAttempt.attempt_id,
      nonce: launchAttempt.nonce,
      instance_id: launchAttempt.instance_id,
      team_name: launchAttempt.team_name,
      worker_name: launchAttempt.worker_name,
      pane_id: launchAttempt.pane_id,
      provider: launchAttempt.provider,
      created_at: launchAttempt.created_at,
      kind: 'worker_launch_ack',
      written_at: new Date().toISOString(),
    }), 'utf8');
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: 500,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: true });
    await writeFile(launchAttempt.startedPath, JSON.stringify({
      schema_version: launchAttempt.schema_version,
      attempt_id: launchAttempt.attempt_id,
      nonce: launchAttempt.nonce,
      instance_id: launchAttempt.instance_id,
      team_name: launchAttempt.team_name,
      worker_name: launchAttempt.worker_name,
      pane_id: launchAttempt.pane_id,
      provider: launchAttempt.provider,
      created_at: launchAttempt.created_at,
      kind: 'worker_launch_provider_started',
      pid,
      process_start_identity: processStartIdentity,
      written_at: new Date().toISOString(),
    }), 'utf8');
    await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
      timeoutMs: 50,
      pollIntervalMs: 5,
    })).resolves.toBe(false);
  });

  it('rejects supervised provider-start evidence after its completion marker exists', async () => {
    const launchAttempt = await attempt();
    const identity = await getProcessStartIdentity(process.pid);
    const completionPath = join(cwd, 'provider-exit.txt');
    const completionSpec = buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd);
    const base = {
      schema_version: launchAttempt.schema_version, attempt_id: launchAttempt.attempt_id, nonce: launchAttempt.nonce,
      instance_id: launchAttempt.instance_id,
      team_name: launchAttempt.team_name, worker_name: launchAttempt.worker_name, pane_id: launchAttempt.pane_id,
      provider: launchAttempt.provider, created_at: launchAttempt.created_at,
    };
    await writeFile(launchAttempt.ackPath, JSON.stringify({ ...base, kind: 'worker_launch_ack', written_at: new Date().toISOString() }), 'utf8');
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 500, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
    await writeFile(completionPath, JSON.stringify({
      ...base,
      kind: 'worker_launch_provider_completion',
      containment_nonce: completionSpec.containment_nonce,
      authority_digest: completionSpec.authority_digest,
      exit_code: 0,
    }), 'utf8');
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...base, kind: 'worker_launch_provider_started',
      pid: process.pid, process_start_identity: identity, supervisor_completion_path: completionPath,
      containment_nonce: completionSpec.containment_nonce,
      authority_digest: completionSpec.authority_digest,
      written_at: new Date().toISOString() }), 'utf8');
    await writeFile(`${launchAttempt.startedPath}.completion-binding`, JSON.stringify({
      ...base,
      kind: 'worker_launch_completion_binding',
      completion_path: completionPath,
      containment_nonce: completionSpec.containment_nonce,
      authority_digest: completionSpec.authority_digest,
      written_at: new Date().toISOString(),
    }), 'utf8');
    await writeFile(launchAttempt.transportOwnerPath, JSON.stringify({
      ...base,
      kind: 'worker_launch_transport_owner',
      authority_digest: completionSpec.authority_digest,
    }), 'utf8');
    await expect(awaitWorkerLaunchProviderStarted(launchAttempt, { timeoutMs: 50, pollIntervalMs: 5 })).resolves.toBe(false);
    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('dead');
    await writeFile(completionPath, '0\n', 'utf8');
    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
    await writeFile(completionPath, 'not-an-exit-code\n', 'utf8');
    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
  });

  it('rejects a completion marker from another launch even when the path is substituted', async () => {
    const launchAttempt = await attempt();
    await acceptFixtureAttempt(launchAttempt);
    const foreignMarker = join(cwd, 'foreign-provider-exit.json');
    await writeBoundCompletionEvidence(launchAttempt, foreignMarker, {
      marker: { attempt_id: randomUUID() },
    });

    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
  });

  it.runIf(process.platform !== 'win32')('rejects completion evidence through a symlinked parent', async () => {
    const launchAttempt = await attempt();
    await acceptFixtureAttempt(launchAttempt);
    const realParent = join(cwd, 'real-completion-parent');
    const linkedParent = join(cwd, 'linked-completion-parent');
    await mkdir(realParent, { recursive: true });
    await symlink(realParent, linkedParent);
    const completionPath = join(linkedParent, 'provider-exit.json');
    await writeBoundCompletionEvidence(launchAttempt, completionPath);

    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
  });

  it.runIf(process.platform !== 'win32')('rejects a writerless FIFO completion path without blocking', async () => {
    const launchAttempt = await attempt();
    await acceptFixtureAttempt(launchAttempt);
    const completionPath = join(cwd, 'provider-exit.fifo');
    execFileSync('mkfifo', [completionPath]);
    await writeBoundCompletionEvidence(launchAttempt, completionPath, { marker: false });

    const result = await Promise.race([
      observeWorkerLaunchProvider(launchAttempt),
      new Promise<'timeout'>(resolve => {
        const timer = setTimeout(() => resolve('timeout'), 500);
        timer.unref();
      }),
    ]);
    expect(result).toBe('unknown');
  });

  it('rejects a provider that exits after publishing start evidence but before handoff', async () => {
    const launchAttempt = await attempt();
    const stopPath = join(cwd, 'exit-after-start');
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', `const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(${JSON.stringify(stopPath)}))process.exit(0)},10)`],
      cwd,
    ));
    try {
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toEqual({ ok: true });
      await vi.waitFor(async () => {
        await expect(isWorkerLaunchProviderStarted(launchAttempt)).resolves.toBe(true);
      }, { timeout: 2_000, interval: 5 });
      await writeFile(stopPath, 'exit', 'utf8');
      await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
      await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
        timeoutMs: 50,
        pollIntervalMs: 5,
      })).resolves.toBe(false);
    } finally {
      await writeFile(stopPath, 'exit', 'utf8');
      await terminateWorkerLaunchProvider(launchAttempt, 2_000);
      await bootstrap;
    }
  });

  it.each(['%2', 'w123:p456'])('kills provider descendants when the provider exits after start publication (%s)', async (paneId) => {
    const launchAttempt = await attempt(paneId);
    const childPidPath = join(cwd, 'early-exit-child-pid');
    const providerReadyPath = join(cwd, 'early-exit-provider-ready');
    const providerStopPath = join(cwd, 'early-exit-provider-stop');
    const childScript = [
      "const fs=require('node:fs')",
      ...(paneId === 'w123:p456' ? ["process.on('SIGTERM',()=>{})"] : []),
      `fs.writeFileSync(${JSON.stringify(childPidPath)},JSON.stringify({parent:process.ppid,child:process.pid}))`,
      `fs.writeFileSync(${JSON.stringify(providerReadyPath)},'ready')`,
      'setInterval(()=>{},1000)',
    ].join(';');
    const providerScript = [
      "const fs=require('node:fs')",
      "const cp=require('node:child_process')",
      `const child=cp.spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{stdio:'ignore'});child.unref()`,
      `const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(providerReadyPath)})&&fs.existsSync(${JSON.stringify(providerStopPath)})){clearInterval(timer);process.exit(0)}},5)`,
    ].join(';');
    let bootstrap: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
    let bootstrapSettled = false;
    let ownedGroup: ReturnType<typeof captureOwnedProcessGroup> = null;
    try {
      bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        [process.execPath, '-e', providerScript],
        cwd,
        { releaseAfterSpawn: true },
      ));
      void bootstrap.then(() => { bootstrapSettled = true; }, () => { bootstrapSettled = true; });
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toEqual({ ok: true });
      await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toBe(true);
      await vi.waitFor(async () => {
        await expect(readFile(providerReadyPath, 'utf8')).resolves.toBe('ready');
      }, { timeout: 2_000, interval: 5 });
      const pids = JSON.parse(await readFile(childPidPath, 'utf8')) as { parent: number; child: number };
      expect(pids.parent).toBeGreaterThan(0);
      expect(pids.child).toBeGreaterThan(0);
      const started = JSON.parse(await readFile(launchAttempt.startedPath, 'utf8')) as { pid: number };
      ownedGroup = captureOwnedProcessGroup(started.pid);
      expect(ownedGroup?.processGroupId).toBe(started.pid);
      await writeFile(providerStopPath, 'stop', 'utf8');

      await vi.waitFor(() => expect(bootstrapSettled).toBe(true), { timeout: LAUNCH_WAIT_TIMEOUT_MS, interval: 20 });
      await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
      await vi.waitFor(() => {
        expect(isProcessAlive(pids.parent)).toBe(false);
        expect(isProcessAlive(pids.child)).toBe(false);
      }, { timeout: 2_000, interval: 20 });
      const terminal = JSON.parse(await readFile(`${launchAttempt.startedPath}.terminal`, 'utf8')) as {
        kind: string;
        outcome: string;
        cleanup_verified: boolean;
        process_group_id: number;
      };
      expect(terminal).toMatchObject({
        kind: 'worker_launch_provider_terminal',
        outcome: 'exit',
        cleanup_verified: true,
      });
      expect(Number.isSafeInteger(terminal.process_group_id)).toBe(true);
      expect(() => process.kill(-terminal.process_group_id, 0))
        .toThrow(expect.objectContaining({ code: 'ESRCH' }));
      expect(isProcessAlive(process.pid)).toBe(true);
    } finally {
      await writeFile(providerStopPath, 'stop', 'utf8').catch(() => undefined);
      await terminateWorkerLaunchProvider(launchAttempt, 2_000).catch(() => false);
      if (ownedGroup && ownedGroup.processGroupId === ownedGroup.pid) {
        await terminateOwnedProcessGroup({
          pid: ownedGroup.pid,
          expectedStartIdentity: ownedGroup.processStartIdentity,
          processGroupId: ownedGroup.processGroupId,
          deadlineAt: new Date(Date.now() + 2_000).toISOString(),
          force: true,
        }).catch(() => undefined);
      }
      // Dispose of descendants even when the production cleanup under test fails.
      const pids = await readFile(childPidPath, 'utf8')
        .then(raw => JSON.parse(raw) as { parent: number; child: number })
        .catch(() => undefined);
      for (const pid of [pids?.child, pids?.parent]) {
        if (pid && pid !== process.pid && isProcessAlive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ }
        }
      }
      if (bootstrap) {
        await vi.waitFor(() => expect(bootstrapSettled).toBe(true), { timeout: 2_000, interval: 20 });
        await bootstrap.catch(() => undefined);
      }
    }
  });

  it.runIf(process.platform !== 'win32')(
    'proves native group absence without durable termination records',
    async () => {
      const launchAttempt = await attempt();
      const providerReadyPath = join(cwd, 'native-direct-termination-ready');
      const providerScript = [
        `require('node:fs').writeFileSync(${JSON.stringify(providerReadyPath)},'ready')`,
        'setInterval(()=>{},1000)',
      ].join(';');
      let bootstrap: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
      let ownedGroup: ReturnType<typeof captureOwnedProcessGroup> = null;
      try {
        bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
          launchAttempt,
          [process.execPath, '-e', providerScript],
          cwd,
          { releaseAfterSpawn: true },
        ));
        await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
          timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
          pollIntervalMs: 5,
        })).resolves.toEqual({ ok: true });
        await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
          timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
          pollIntervalMs: 5,
        })).resolves.toBe(true);
        await vi.waitFor(async () => {
          await expect(readFile(providerReadyPath, 'utf8')).resolves.toBe('ready');
        }, { timeout: 2_000, interval: 5 });

        const fenced = await withWorkerLaunchAttemptFence(launchAttempt, async () => {
          const started = JSON.parse(await readFile(launchAttempt.startedPath, 'utf8')) as {
            pid: number;
            process_start_identity: string;
            process_group_id: number;
          };
          expect(isProcessAlive(started.pid)).toBe(true);
          ownedGroup = captureOwnedProcessGroup(started.pid);
          expect(ownedGroup).toMatchObject({
            pid: started.pid,
            processStartIdentity: started.process_start_identity,
            processGroupId: started.process_group_id,
          });
          if (!ownedGroup) throw new Error('worker_launch_owned_group_capture_failed');
          return await terminateOwnedProcessGroup({
            pid: ownedGroup.pid,
            expectedStartIdentity: ownedGroup.processStartIdentity,
            processGroupId: ownedGroup.processGroupId,
            deadlineAt: new Date(Date.now() + 2_000).toISOString(),
            force: true,
          });
        });
        expect(fenced).toMatchObject({ ok: true, value: 'terminated' });
        await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: null, signal: 'SIGKILL' });
        await expect(readFile(`${launchAttempt.startedPath}.termination-request`, 'utf8'))
          .rejects.toMatchObject({ code: 'ENOENT' });
        await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8'))
          .rejects.toMatchObject({ code: 'ENOENT' });

        const terminal = JSON.parse(await readFile(`${launchAttempt.startedPath}.terminal`, 'utf8')) as {
          kind: string;
          outcome: string;
          cleanup_verified: boolean;
          process_group_id: number;
          signal: string | null;
        };
        expect(terminal).toMatchObject({
          kind: 'worker_launch_provider_terminal',
          outcome: 'exit',
          cleanup_verified: true,
          process_group_id: ownedGroup!.processGroupId,
          signal: 'SIGKILL',
        });
        expect(() => process.kill(-ownedGroup!.processGroupId, 0))
          .toThrow(expect.objectContaining({ code: 'ESRCH' }));
      } finally {
        // The fence callback assigns this handle; retain its declared type
        // rather than TypeScript's pre-callback null narrowing.
        const cleanupGroup = ownedGroup as ReturnType<typeof captureOwnedProcessGroup>;
        if (cleanupGroup) {
          await terminateOwnedProcessGroup({
            pid: cleanupGroup.pid,
            expectedStartIdentity: cleanupGroup.processStartIdentity,
            processGroupId: cleanupGroup.processGroupId,
            deadlineAt: new Date(Date.now() + 2_000).toISOString(),
            force: true,
          }).catch(() => 'unknown');
        } else {
          await terminateWorkerLaunchProvider(launchAttempt, 2_000).catch(() => false);
        }
        await bootstrap?.catch(() => undefined);
        if (ownedGroup) {
          await vi.waitFor(() => {
            expect(() => process.kill(-ownedGroup!.processGroupId, 0))
              .toThrow(expect.objectContaining({ code: 'ESRCH' }));
          }, { timeout: 2_000, interval: 20 });
        }
      }
    },
  );

  it('revokes a timed-out attempt and treats a later acknowledgement as losing evidence', async () => {
    const launchAttempt = await attempt();
    const providerMarker = join(cwd, 'provider-ran');
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: 20,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: false, reason: 'ack_timeout' });

    const spec = buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'ran')`],
      cwd,
    );
    await expect(runWorkerLaunchBootstrap(spec)).resolves.toEqual({ outcome: 'revoked' });
    await expect(readFile(providerMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(isWorkerLaunchAttemptAccepted(launchAttempt)).resolves.toBe(false);

    const decision = JSON.parse(await readFile(launchAttempt.decisionPath, 'utf8'));
    expect(decision).toMatchObject({ decision: 'revoked', reason: 'ack_timeout' });
  });

  it('rejects a mismatched nonce and seals the attempt against later acceptance', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    await writeFile(launchAttempt.ackPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_ack',
      nonce: '00000000-0000-4000-8000-000000000000',
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: 100,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: false, reason: 'ack_mismatch' });
    await expect(isWorkerLaunchAttemptAccepted(launchAttempt)).resolves.toBe(false);
  });

  it('rejects malformed acknowledgement bytes and records a terminal revocation', async () => {
    const launchAttempt = await attempt();
    await writeFile(launchAttempt.ackPath, '{not-json', 'utf8');

    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: 100,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: false, reason: 'ack_malformed' });
    await expect(isWorkerLaunchAttemptAccepted(launchAttempt)).resolves.toBe(false);
    const decision = JSON.parse(await readFile(launchAttempt.decisionPath, 'utf8'));
    expect(decision).toMatchObject({ decision: 'revoked', reason: 'ack_malformed' });
  });

  it('keeps waiting for an acknowledgement it cannot read, and times out without revoking it as malformed', async () => {
    const launchAttempt = await attempt();
    await mkdir(launchAttempt.ackPath, { recursive: true });

    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: 50,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: false, reason: 'ack_timeout' });
  });

  it('refuses a launch record it cannot read only when the caller asks, and reads a malformed one as no record', async () => {
    const launchAttempt = await attempt();
    const input = {
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: launchAttempt.instance_id,
      paneId: '%2',
      provider: 'codex' as const,
      attemptId: launchAttempt.attempt_id,
      runtimeCliPath: '/runtime-cli.cjs',
    };
    await writeFile(launchAttempt.expectedPath, '{not-json', 'utf8');
    await expect(loadWorkerLaunchAttempt(input, { throwIfUnreadable: true })).resolves.toBeNull();

    await rm(launchAttempt.expectedPath, { force: true });
    await mkdir(launchAttempt.expectedPath, { recursive: true });
    await expect(loadWorkerLaunchAttempt(input)).resolves.toBeNull();
    await expect(loadWorkerLaunchAttempt(input, { throwIfUnreadable: true })).rejects.toThrow(WORKER_LAUNCH_RECORD_UNREADABLE);
  });

  it('writes no capture over, and ends no start from, a record it cannot read', async () => {
    const launchAttempt = await attempt();
    await mkdir(`${launchAttempt.decisionPath}.retired.fenced-capture`, { recursive: true });
    await expect(addToWorkerLaunchFencedCapture(launchAttempt, [{ pid: 1 }])).resolves.toBe(false);

    await mkdir(launchAttempt.startedPath, { recursive: true });
    await expect(endWorkerLaunchOfEarlierBoot(launchAttempt)).resolves.toBe(false);
    await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not clean a superseded or expected-only current launch attempt', async () => {
    const accepted = await attempt();
    await writeFile(accepted.ackPath, JSON.stringify({
      schema_version: accepted.schema_version, attempt_id: accepted.attempt_id, nonce: accepted.nonce,
      instance_id: accepted.instance_id,
      team_name: accepted.team_name, worker_name: accepted.worker_name, pane_id: accepted.pane_id,
      provider: accepted.provider, created_at: accepted.created_at, kind: 'worker_launch_ack', written_at: new Date().toISOString(),
    }), 'utf8');
    await expect(awaitWorkerLaunchAcknowledgement(accepted, { timeoutMs: 500, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
    await expect(retireWorkerLaunchAttempt(accepted, 'superseded')).resolves.toBe(true);
    const successor = await prepareWorkerLaunchAttempt({
      cwd, teamName: accepted.team_name, workerName: accepted.worker_name, instanceId: randomUUID(), paneId: '%3',
      provider: accepted.provider, runtimeCliPath: accepted.runtimeCliPath,
    });
    const cleanup = vi.fn(async () => true);
    const beforeProviderTermination = vi.fn(async () => undefined);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(accepted, 'stale_cleanup', cleanup, beforeProviderTermination)).resolves.toBe(false);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(successor, 'expected_only_cleanup', cleanup, beforeProviderTermination)).resolves.toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
    expect(beforeProviderTermination).not.toHaveBeenCalled(); // only the path that reaches the termination runs it
  });

  it('runs the hook before the provider termination once the retirement is recorded, ahead of the cleanup, and an error it throws changes nothing', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    await writeFile(launchAttempt.ackPath, JSON.stringify({ ...expected, kind: 'worker_launch_ack', written_at: new Date().toISOString() }), 'utf8');
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 500, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_terminal', outcome: 'exit', cleanup_verified: true,
      pid: 999_999, process_start_identity: '1',
      ...(process.platform !== 'win32' ? { process_group_id: 999_999 } : {}),
      written_at: new Date().toISOString() }), 'utf8');
    const order: string[] = [];
    const beforeProviderTermination = vi.fn(async () => {
      order.push(`hook (retirement recorded: ${existsSync(`${launchAttempt.decisionPath}.retired`)})`);
      throw new Error('the read failed');
    });
    let cleanups = 0;
    const cleanup = vi.fn(async () => {
      order.push('cleanup');
      cleanups += 1;
      return cleanups > 1;
    });
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'hook_order', cleanup, beforeProviderTermination)).resolves.toBe(false);
    expect(order).toEqual(['hook (retirement recorded: true)', 'cleanup']);
    expect(beforeProviderTermination).toHaveBeenCalledOnce();
    // the retirement is recorded now and the cleanup is not complete (a shutdown that is retried): the hook runs again, before the provider is terminated
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'hook_order', cleanup, beforeProviderTermination)).resolves.toBe(true);
    expect(order).toEqual(['hook (retirement recorded: true)', 'cleanup', 'hook (retirement recorded: true)', 'cleanup']);
    expect(beforeProviderTermination).toHaveBeenCalledTimes(2);
  });

  // The capture the hook takes right before the provider is terminated is persisted before the termination: a leader interrupted between the
  // termination and the cleanup would otherwise lose it, and a retry (the provider gone) could only read a tree without the descendants that left
  // its process group.
  it('persists what the hook returned before the provider is terminated, hands it back to the hook of a retry, and removes it once the cleanup succeeded', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    await writeFile(launchAttempt.ackPath, JSON.stringify({ ...expected, kind: 'worker_launch_ack', written_at: new Date().toISOString() }), 'utf8');
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 500, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_terminal', outcome: 'exit', cleanup_verified: true,
      pid: 999_999, process_start_identity: '1',
      ...(process.platform !== 'win32' ? { process_group_id: 999_999 } : {}),
      written_at: new Date().toISOString() }), 'utf8');
    const captured = { panePid: 4000, pids: [4001], startIdentities: [[4001, 'start-4001']] };
    const capturePath = `${launchAttempt.decisionPath}.retired.fenced-capture`;
    const seen: unknown[] = [];
    const hook = vi.fn(async (persisted?: unknown) => {
      seen.push(persisted);
      return persisted === undefined ? captured : undefined;
    });
    let onDiskAtCleanup: unknown;
    let cleanups = 0;
    const cleanup = vi.fn(async () => {
      onDiskAtCleanup = existsSync(capturePath) ? (JSON.parse(await readFile(capturePath, 'utf8')) as { capture: unknown }).capture : null;
      cleanups += 1;
      return cleanups > 1; // the leader is interrupted after the provider is gone: the first cleanup does not complete
    });
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'persist_capture', cleanup, hook)).resolves.toBe(false);
    expect(onDiskAtCleanup).toEqual(captured); // written before the provider was terminated, so it is there when the cleanup runs
    expect(existsSync(capturePath)).toBe(true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'persist_capture', cleanup, hook)).resolves.toBe(true);
    expect(seen).toEqual([undefined, captured]); // the retry gets the capture of the first run back
    expect(existsSync(capturePath)).toBe(false);
  });

  it('adds to the persisted capture without dropping what it holds or repeating it, and refuses a capture that is not a list or is of another attempt', async () => {
    const launchAttempt = await attempt();
    const capturePath = `${launchAttempt.decisionPath}.retired.fenced-capture`;
    const first = { panePid: 4000, pids: [4001], startIdentities: [[4001, 'start-4001']] };
    const second = { panePid: 4000, pids: [4001, 4002], startIdentities: [[4001, 'start-4001'], [4002, null]] };
    const held = async (): Promise<unknown> => (JSON.parse(await readFile(capturePath, 'utf8')) as { capture: unknown }).capture;
    await expect(addToWorkerLaunchFencedCapture(launchAttempt, [first])).resolves.toBe(true);
    await expect(held()).resolves.toEqual([first]);
    await expect(addToWorkerLaunchFencedCapture(launchAttempt, [second, first])).resolves.toBe(true);
    await expect(held()).resolves.toEqual([first, second]);
    await expect(addToWorkerLaunchFencedCapture(launchAttempt, [first])).resolves.toBe(true);
    await expect(held()).resolves.toEqual([first, second]);
    // not a list, or the record of another attempt: nothing is overwritten, and the caller is told
    await writeFile(capturePath, JSON.stringify({ kind: 'worker_launch_fenced_capture', capture: first }), 'utf8');
    await expect(addToWorkerLaunchFencedCapture(launchAttempt, [second])).resolves.toBe(false);
    await expect(readFile(capturePath, 'utf8')).resolves.toContain('"capture":{');
    await writeFile(capturePath, '{not json', 'utf8');
    await expect(addToWorkerLaunchFencedCapture(launchAttempt, [second])).resolves.toBe(false);
  });

  it('discards a persisted capture of an attempt that was not retired, and keeps it once the attempt is retired', async () => {
    const launchAttempt = await attempt();
    const capturePath = `${launchAttempt.decisionPath}.retired.fenced-capture`;
    await expect(addToWorkerLaunchFencedCapture(launchAttempt, [{ panePid: 4000, pids: [4001], startIdentities: [[4001, 'start-4001']] }])).resolves.toBe(true);
    await discardWorkerLaunchFencedCapture(launchAttempt);
    expect(existsSync(capturePath)).toBe(false);
    await discardWorkerLaunchFencedCapture(launchAttempt); // nothing there: no error
    await expect(addToWorkerLaunchFencedCapture(launchAttempt, [{ panePid: 4000, pids: [4001], startIdentities: [[4001, 'start-4001']] }])).resolves.toBe(true);
    await writeFile(`${launchAttempt.decisionPath}.retired`, '{}', 'utf8'); // the provider is being terminated: a retry needs the capture
    await discardWorkerLaunchFencedCapture(launchAttempt);
    expect(existsSync(capturePath)).toBe(true);
  });

  it('replaces the persisted capture with what the hook returns, and does not terminate the provider when that cannot be written', async () => {
    vi.stubEnv('OMC_TEAM_KILL_PANE_TREE', '1'); // restored by the afterEach of this file
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    await writeFile(launchAttempt.ackPath, JSON.stringify({ ...expected, kind: 'worker_launch_ack', written_at: new Date().toISOString() }), 'utf8');
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 500, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_terminal', outcome: 'exit', cleanup_verified: true,
      pid: 999_999, process_start_identity: '1',
      ...(process.platform !== 'win32' ? { process_group_id: 999_999 } : {}),
      written_at: new Date().toISOString() }), 'utf8');
    const capturePath = `${launchAttempt.decisionPath}.retired.fenced-capture`;
    const early = { panePid: 4000, pids: [4001], startIdentities: [[4001, 'start-4001']] };
    const fenced = { panePid: 4000, pids: [4001, 4002], startIdentities: [[4001, 'start-4001'], [4002, 'start-4002']] };
    await expect(addToWorkerLaunchFencedCapture(launchAttempt, [early])).resolves.toBe(true);
    const seen: unknown[] = [];
    let onDiskAtCleanup: unknown;
    const cleanup = vi.fn(async () => {
      onDiskAtCleanup = (JSON.parse(await readFile(capturePath, 'utf8')) as { capture: unknown }).capture;
      return false;
    });
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'replace_capture', cleanup, async (persisted) => {
      seen.push(persisted);
      return [early, fenced];
    })).resolves.toBe(false);
    expect(seen).toEqual([[early]]); // what was persisted before is handed to the hook
    expect(onDiskAtCleanup).toEqual([early, fenced]); // and what the hook returns replaces it
    expect(cleanup).toHaveBeenCalledOnce();

    // a capture that cannot be written (a directory is in the way) stops the retirement before the provider is terminated and before the cleanup
    await rm(capturePath, { force: true });
    await mkdir(join(capturePath, 'occupied'), { recursive: true });
    const skipped = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'replace_capture', skipped, async () => [fenced])).resolves.toBe(false);
    expect(skipped).not.toHaveBeenCalled();
  });

  it('reuses exact durable cleanup-complete evidence without touching a successor or pane again', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    await writeFile(launchAttempt.ackPath, JSON.stringify({ ...expected, kind: 'worker_launch_ack', written_at: new Date().toISOString() }), 'utf8');
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 500, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_terminal', outcome: 'exit', cleanup_verified: true,
      pid: 999_999, process_start_identity: '1',
      ...(process.platform !== 'win32' ? { process_group_id: 999_999 } : {}),
      written_at: new Date().toISOString() }), 'utf8');
    const firstCleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'partial_shutdown', firstCleanup)).resolves.toBe(true);
    expect(firstCleanup).toHaveBeenCalledOnce();
    const retryCleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'partial_shutdown_retry', retryCleanup)).resolves.toBe(true);
    expect(retryCleanup).not.toHaveBeenCalled();
  });

  it('reports cleanup-complete retirement with a remaining current pointer as pending finalization', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    await writeFile(`${launchAttempt.decisionPath}.retired`, JSON.stringify({
      ...expected,
      kind: 'worker_launch_retired',
      reason: 'attestation_refused',
      written_at: new Date().toISOString(),
    }), 'utf8');
    await writeFile(`${launchAttempt.decisionPath}.retired.cleanup-complete`, JSON.stringify({
      ...expected,
      kind: 'worker_launch_cleanup_complete',
      reason: 'attestation_refused',
      written_at: new Date().toISOString(),
    }), 'utf8');
    await expect(readFile(launchAttempt.currentPath, 'utf8')).resolves.toContain(launchAttempt.attempt_id);
    await expect(isWorkerLaunchRetirementPending(launchAttempt)).resolves.toBe(true);
  });

  it('retries cleanup-complete retirement after a current-pointer unlink failure', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const processStartIdentity = await getProcessStartIdentity(process.pid);
    const processGroup = captureOwnedProcessGroup(process.pid);
    if (!processStartIdentity || !processGroup) throw new Error('worker_launch_test_process_identity_missing');
    const started = {
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: process.pid,
      process_start_identity: processStartIdentity,
      process_group_id: processGroup.processGroupId,
      written_at: new Date().toISOString(),
    };
    await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({
      ...started,
      kind: 'worker_launch_provider_terminal',
      outcome: 'exit',
      cleanup_verified: true,
      child_reaped: true,
      written_at: new Date().toISOString(),
    }), 'utf8');

    vi.resetModules();
    const actualFsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let currentUnlinkFailuresRemaining = 2;
    vi.doMock('node:fs/promises', () => ({
      ...actualFsPromises,
      unlink: async (...args: Parameters<typeof actualFsPromises.unlink>) => {
        if (args[0] === launchAttempt.currentPath && currentUnlinkFailuresRemaining > 0) {
          currentUnlinkFailuresRemaining--;
          throw Object.assign(new Error('fixture_current_unlink_failure'), { code: 'EACCES' });
        }
        return actualFsPromises.unlink(...args);
      },
    }));
    const workerLaunch = await import('../worker-launch-ack.js');
    const cleanup = vi.fn(async () => true);
    try {
      await expect(workerLaunch.retireAndCleanupCurrentWorkerLaunchAttempt(
        launchAttempt,
        'retry_after_unlink_failure',
        cleanup,
      )).resolves.toBe(false);
      expect(cleanup).toHaveBeenCalledOnce();
      await expect(readFile(launchAttempt.currentPath, 'utf8')).resolves.toContain(launchAttempt.attempt_id);

      const retryCleanup = vi.fn(async () => true);
      await expect(workerLaunch.retireAndCleanupCurrentWorkerLaunchAttempt(
        launchAttempt,
        'retry_after_unlink_failure',
        retryCleanup,
      )).resolves.toBe(false);
      expect(retryCleanup).not.toHaveBeenCalled();
      await expect(readFile(launchAttempt.currentPath, 'utf8')).resolves.toContain(launchAttempt.attempt_id);
      await expect(workerLaunch.retireAndCleanupCurrentWorkerLaunchAttempt(
        launchAttempt,
        'retry_after_unlink_failure',
        retryCleanup,
      )).resolves.toBe(true);
      expect(retryCleanup).not.toHaveBeenCalled();
      await expect(readFile(launchAttempt.currentPath, 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it('preserves a successor current pointer when retrying an older cleanup-complete retirement', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    await writeFile(`${launchAttempt.decisionPath}.retired`, JSON.stringify({
      ...expected,
      kind: 'worker_launch_retired',
      reason: 'successor_race',
      written_at: new Date().toISOString(),
    }), 'utf8');
    await writeFile(`${launchAttempt.decisionPath}.retired.cleanup-complete`, JSON.stringify({
      ...expected,
      kind: 'worker_launch_cleanup_complete',
      reason: 'successor_race',
      written_at: new Date().toISOString(),
    }), 'utf8');
    const successor = await prepareWorkerLaunchAttempt({
      cwd,
      teamName: launchAttempt.team_name,
      workerName: launchAttempt.worker_name,
      instanceId: launchAttempt.instance_id,
      paneId: '%3',
      provider: launchAttempt.provider,
      runtimeCliPath: launchAttempt.runtimeCliPath,
    });
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(
      launchAttempt,
      'successor_race_retry',
      vi.fn(async () => true),
    )).resolves.toBe(true);
    await expect(readFile(successor.currentPath, 'utf8')).resolves.toContain(successor.attempt_id);
  });

  it.runIf(process.platform !== 'win32')('does not synthesize completion from an already-dead retry after a prior request', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: 999_999_999, process_start_identity: '1',
      process_group_id: 999_999_999, written_at: new Date().toISOString() }), 'utf8');
    await writeFile(`${launchAttempt.startedPath}.termination-request`, JSON.stringify({ ...expected,
      kind: 'worker_launch_termination_request', pid: 999_999_999,
      process_start_identity: '1', containment_nonce: launchAttempt.nonce,
      written_at: new Date().toISOString() }), 'utf8');

    await expect(terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);
    await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not treat a reused provider PID as cleaned without terminal descendant proof', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    const currentIdentity = await getProcessStartIdentity(process.pid);
    expect(currentIdentity).toMatch(/^\d+$/);
    const staleIdentity = String(BigInt(currentIdentity!) + 1n);
    await writeFile(launchAttempt.ackPath, JSON.stringify({ ...expected, kind: 'worker_launch_ack', written_at: new Date().toISOString() }), 'utf8');
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 500, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected, kind: 'worker_launch_provider_started',
      pid: process.pid, process_start_identity: staleIdentity, written_at: new Date().toISOString() }), 'utf8');
    await expect(terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);
    expect(isProcessAlive(process.pid)).toBe(true);
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_terminal', outcome: 'exit', cleanup_verified: true,
      pid: process.pid, process_start_identity: staleIdentity, written_at: new Date().toISOString() }), 'utf8');
    await expect(terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(currentIdentity).toBeTruthy();
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected, kind: 'worker_launch_provider_started',
      pid: process.pid, process_start_identity: currentIdentity, written_at: new Date().toISOString() }), 'utf8');
    await expect(terminateWorkerLaunchProvider(launchAttempt, 0)).resolves.toBe(false);
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('retires a provider that ended with an earlier boot, without a terminal record and without signalling its pid', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    // The pid is this test process, but the recorded start identity is another process's: a pid reused after a restart.
    const reusedIdentity = String(BigInt((await getProcessStartIdentity(process.pid))!) + 1n);
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: process.pid, process_start_identity: reusedIdentity,
      process_group_id: 999_998, boot_id: EARLIER_BOOT_ID, written_at: new Date().toISOString() }), 'utf8');
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (pid < 0 && signal === 0) {
        const error = new Error('no such process group') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        throw error;
      }
      return true;
    }) as typeof process.kill);
    try {
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(true);
      // The identity probe is signal 0; only a termination signal would be a signal sent to the pid.
      expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    } finally {
      killSpy.mockRestore();
      bootSpy.mockRestore();
    }
    expect(isProcessAlive(process.pid)).toBe(true);
    const complete = JSON.parse(await readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')) as Record<string, unknown>;
    expect(complete).toMatchObject({ kind: 'worker_launch_termination_complete', cleanup_verified: true, reason: 'previous_boot' });
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'ended_by_reboot', cleanup)).resolves.toBe(true);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('keeps the retirement refused for a started provider with no previous-boot record', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const reusedIdentity = String(BigInt((await getProcessStartIdentity(process.pid))!) + 1n);
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: process.pid, process_start_identity: reusedIdentity,
      process_group_id: 999_998, written_at: new Date().toISOString() }), 'utf8');
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'ended_by_reboot', cleanup)).resolves.toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it.runIf(process.platform !== 'win32').each<[string, string, string, boolean]>([
    ['the Windows counters 9 and 10', 'winboot:9', 'winboot:10', true],
    ['the same Windows counter', 'winboot:9', 'winboot:9', false],
    ['a kernel UUID and a Windows counter', EARLIER_BOOT_ID, 'winboot:10', false],
    ['a Windows counter and a kernel UUID', 'winboot:9', CURRENT_BOOT_ID, false],
  ])('records the previous-boot end for %s', async (_name, recordedBootId, currentBootId, proven) => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const reusedIdentity = String(BigInt((await getProcessStartIdentity(process.pid))!) + 1n);
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: process.pid, process_start_identity: reusedIdentity,
      process_group_id: 999_998, boot_id: recordedBootId, written_at: new Date().toISOString() }), 'utf8');
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(currentBootId);
    try {
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(proven);
    } finally {
      bootSpy.mockRestore();
    }
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it('loads the pending pointer of a start with no decision and no provider record', async () => {
    const launchAttempt = await attempt();
    await expect(loadPendingWorkerLaunchAttempt({
      cwd,
      teamName: launchAttempt.team_name,
      workerName: launchAttempt.worker_name,
      instanceId: launchAttempt.instance_id,
      provider: launchAttempt.provider,
    })).resolves.toMatchObject({ attempt_id: launchAttempt.attempt_id, pane_id: launchAttempt.pane_id });
  });

  it('reports a missing pointer as absent', async () => {
    const launchAttempt = await attempt();
    await rm(launchAttempt.currentPath);
    await expect(loadPendingWorkerLaunchAttempt({
      cwd,
      teamName: launchAttempt.team_name,
      workerName: launchAttempt.worker_name,
      instanceId: launchAttempt.instance_id,
      provider: launchAttempt.provider,
    })).resolves.toBe('absent');
  });

  it('reports a pointer of another instance as invalid', async () => {
    const launchAttempt = await attempt();
    const pointer = JSON.parse(await readFile(launchAttempt.currentPath, 'utf8')) as Record<string, unknown>;
    await writeFile(launchAttempt.currentPath, JSON.stringify({ ...pointer, instance_id: randomUUID() }), 'utf8');
    await expect(loadPendingWorkerLaunchAttempt({
      cwd,
      teamName: launchAttempt.team_name,
      workerName: launchAttempt.worker_name,
      instanceId: launchAttempt.instance_id,
      provider: launchAttempt.provider,
    })).resolves.toBe('invalid');
  });

  it('reports a malformed pointer as invalid', async () => {
    const launchAttempt = await attempt();
    await writeFile(launchAttempt.currentPath, '{"attempt_id":', 'utf8');
    await expect(loadPendingWorkerLaunchAttempt({
      cwd,
      teamName: launchAttempt.team_name,
      workerName: launchAttempt.worker_name,
      instanceId: launchAttempt.instance_id,
      provider: launchAttempt.provider,
    })).resolves.toBe('invalid');
  });

  it.runIf(process.platform !== 'win32')('ends an accepted launch of an earlier boot without signalling its pid, and repeats the end', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const reusedIdentity = String(BigInt((await getProcessStartIdentity(process.pid))!) + 1n);
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: process.pid, process_start_identity: reusedIdentity,
      process_group_id: 999_998, boot_id: EARLIER_BOOT_ID, written_at: new Date().toISOString() }), 'utf8');
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (pid < 0 && signal === 0) {
        const error = new Error('no such process group') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        throw error;
      }
      return true;
    }) as typeof process.kill);
    try {
      await expect(endWorkerLaunchOfEarlierBoot(launchAttempt)).resolves.toBe(true);
      await expect(endWorkerLaunchOfEarlierBoot(launchAttempt)).resolves.toBe(true);
      expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    } finally {
      killSpy.mockRestore();
      bootSpy.mockRestore();
    }
    expect(isProcessAlive(process.pid)).toBe(true);
    await expect(readFile(launchAttempt.currentPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.runIf(process.platform !== 'win32')('refuses to end an accepted launch whose provider is still the live process', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const currentIdentity = await getProcessStartIdentity(process.pid);
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: process.pid, process_start_identity: currentIdentity,
      process_group_id: 999_998, boot_id: EARLIER_BOOT_ID, written_at: new Date().toISOString() }), 'utf8');
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await expect(endWorkerLaunchOfEarlierBoot(launchAttempt)).resolves.toBe(false);
    } finally {
      bootSpy.mockRestore();
    }
    expect(isProcessAlive(process.pid)).toBe(true);
    await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(launchAttempt.currentPath, 'utf8')).resolves.toContain(launchAttempt.attempt_id);
  });

  it.runIf(process.platform !== 'win32')('refuses to revoke a start whose provider record has no proof of an earlier boot', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8')) as Record<string, unknown>;
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: 999_999_999, process_start_identity: '1',
      process_group_id: 999_998, boot_id: CURRENT_BOOT_ID, written_at: new Date().toISOString() }), 'utf8');
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await expect(endWorkerLaunchOfEarlierBoot(launchAttempt)).resolves.toBe(false);
    } finally {
      bootSpy.mockRestore();
    }
    await expect(readFile(launchAttempt.decisionPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(launchAttempt.currentPath, 'utf8')).resolves.toContain(launchAttempt.attempt_id);
  });

  it('refuses to end a start whose provider record is malformed, and keeps the pointer', async () => {
    const launchAttempt = await attempt();
    await acceptFixtureAttempt(launchAttempt);
    await writeFile(launchAttempt.startedPath, '{"kind":', 'utf8');
    await expect(endWorkerLaunchOfEarlierBoot(launchAttempt)).resolves.toBe(false);
    await expect(readFile(launchAttempt.currentPath, 'utf8')).resolves.toContain(launchAttempt.attempt_id);
  });

  it('retires an accepted launch that never started a provider, and leaves a retirement record', async () => {
    const launchAttempt = await attempt();
    await acceptFixtureAttempt(launchAttempt);
    await expect(endWorkerLaunchOfEarlierBoot(launchAttempt)).resolves.toBe(true);
    await expect(readFile(launchAttempt.currentPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(`${launchAttempt.decisionPath}.retired`, 'utf8')).resolves.toContain('"reason":"previous_boot"');
  });

  it('revokes and retires a launch that was never accepted and never started a provider', async () => {
    const launchAttempt = await attempt();
    await expect(endWorkerLaunchOfEarlierBoot(launchAttempt)).resolves.toBe(true);
    await expect(readFile(launchAttempt.decisionPath, 'utf8')).resolves.toContain('"decision":"revoked"');
    await expect(readFile(launchAttempt.currentPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(isWorkerLaunchAttemptAccepted(launchAttempt)).resolves.toBe(false);
  });

  it('ends an accepted launch whose retirement record already exists', async () => {
    const launchAttempt = await attempt();
    await acceptFixtureAttempt(launchAttempt);
    await expect(retireWorkerLaunchAttempt(launchAttempt, 'earlier_step')).resolves.toBe(true);
    await expect(endWorkerLaunchOfEarlierBoot(launchAttempt)).resolves.toBe(true);
  });

  it.runIf(process.platform !== 'win32').each([
    ['unreadable', null],
    ['malformed', 'not-a-boot-id'],
  ])('writes no previous-boot receipt and keeps retirement refused when the current boot id is %s and the saved boot id is valid', async (_name, currentBootId) => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const reusedIdentity = String(BigInt((await getProcessStartIdentity(process.pid))!) + 1n);
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: process.pid, process_start_identity: reusedIdentity,
      process_group_id: 999_998, boot_id: EARLIER_BOOT_ID, written_at: new Date().toISOString() }), 'utf8');
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(currentBootId);
    try {
      // A valid saved boot id alone must not prove a restart when this boot's id is unreadable or malformed.
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(false);
      await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
      const cleanup = vi.fn(async () => true);
      await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'ended_by_reboot', cleanup)).resolves.toBe(false);
      expect(cleanup).not.toHaveBeenCalled();
      expect(isProcessAlive(process.pid)).toBe(true);
    } finally {
      bootSpy.mockRestore();
    }
  });

  it.runIf(process.platform !== 'win32')('records no previous-boot end for a live provider process even when its boot id changed', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const currentIdentity = await getProcessStartIdentity(process.pid);
    expect(currentIdentity).toBeTruthy();
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: process.pid, process_start_identity: currentIdentity,
      process_group_id: 999_998, boot_id: EARLIER_BOOT_ID, written_at: new Date().toISOString() }), 'utf8');
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(false);
    } finally {
      bootSpy.mockRestore();
    }
    await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('records no previous-boot end without a launch boot id while a detached child outlives the recorded process group', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const leader = spawn(process.execPath, ['-e',
      `const { spawn } = require('node:child_process');\n`
      + `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });\n`
      + `console.log(child.pid); child.unref();`,
    ], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const groupId = leader.pid!;
    let childPid: number | undefined;
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      const output = await new Promise<string>((resolve, reject) => {
        let text = '';
        leader.stdout!.on('data', (chunk: Buffer) => { text += chunk.toString(); });
        leader.once('error', reject);
        leader.once('close', () => resolve(text.trim()));
      });
      childPid = Number(output);
      expect(Number.isSafeInteger(childPid)).toBe(true);
      let groupAbsent = false;
      try { process.kill(-groupId, 0); } catch (error) {
        groupAbsent = (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
      expect(groupAbsent).toBe(true);
      expect(isProcessAlive(childPid!)).toBe(true);
      await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
        kind: 'worker_launch_provider_started', pid: groupId, process_start_identity: '1',
        process_group_id: groupId, written_at: new Date().toISOString() }), 'utf8');
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(false);
      await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      const cleanup = vi.fn(async () => true);
      await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'ended_by_reboot', cleanup)).resolves.toBe(false);
      expect(cleanup).not.toHaveBeenCalled();
      expect(isProcessAlive(childPid!)).toBe(true);
    } finally {
      bootSpy.mockRestore();
      if (childPid !== undefined) {
        try { process.kill(-childPid, 'SIGKILL'); } catch { /* already absent */ }
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already absent */ }
      }
    }
  });

  it.runIf(process.platform !== 'win32').each([
    ['a live child in the recorded group', true],
    ['an absent recorded group', false],
  ])('records no previous-boot end when the start record has the current boot id, with %s', async (_name, childAlive) => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const groupId = childAlive ? await spawnGroupWithLiveChild() : 999_998;
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      // Only the equal boot id keeps the provider unproven here.
      await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
        kind: 'worker_launch_provider_started', pid: groupId, process_start_identity: '1',
        process_group_id: groupId, boot_id: CURRENT_BOOT_ID, written_at: new Date(Date.now() - 600_000).toISOString() }), 'utf8');
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(false);
      await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      if (childAlive) expect(() => process.kill(-groupId, 0)).not.toThrow();
    } finally {
      bootSpy.mockRestore();
      if (childAlive) {
        try { process.kill(-groupId, 'SIGKILL'); } catch { /* already absent */ }
      }
    }
  });

  it.runIf(process.platform !== 'win32')('records the end at once when the boot id changed, although a child remains in the recorded process group', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const groupId = await spawnGroupWithLiveChild();
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue('11111111-1111-4111-8111-111111111111');
    try {
      await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
        kind: 'worker_launch_provider_started', pid: groupId, process_start_identity: '1',
        process_group_id: groupId, boot_id: '22222222-2222-4222-8222-222222222222', written_at: new Date().toISOString() }), 'utf8');
      // The boot ids prove the restart, so the group is not checked; the group number now belongs to other processes.
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(true);
      await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).resolves.toContain('"reason":"previous_boot"');
      expect(() => process.kill(-groupId, 0)).not.toThrow();
    } finally {
      bootSpy.mockRestore();
      try { process.kill(-groupId, 'SIGKILL'); } catch { /* already absent */ }
    }
  });

  it.runIf(process.platform !== 'win32')('records no previous-boot end for a live provider with the same identity under another boot id', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const currentIdentity = await getProcessStartIdentity(process.pid);
    expect(currentIdentity).toBeTruthy();
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue('11111111-1111-4111-8111-111111111111');
    try {
      await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
        kind: 'worker_launch_provider_started', pid: process.pid, process_start_identity: currentIdentity,
        process_group_id: 999_998, boot_id: '22222222-2222-4222-8222-222222222222', written_at: new Date().toISOString() }), 'utf8');
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(false);
    } finally {
      bootSpy.mockRestore();
    }
    await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('refuses a previous-boot proof for a start receipt bound to another launch', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const reusedIdentity = String(BigInt((await getProcessStartIdentity(process.pid))!) + 1n);
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
        nonce: randomUUID(), kind: 'worker_launch_provider_started', pid: process.pid,
        process_start_identity: reusedIdentity, process_group_id: 999_998,
        boot_id: EARLIER_BOOT_ID, written_at: new Date().toISOString() }), 'utf8');
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(false);
      await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(isProcessAlive(process.pid)).toBe(true);
    } finally {
      bootSpy.mockRestore();
    }
  });

  it.runIf(process.platform === 'linux')('records the host boot id in the provider start record', async () => {
    const launchAttempt = await attempt();
    const stopPath = join(cwd, 'provider-stop');
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', `const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(${JSON.stringify(stopPath)}))process.exit(0)},10)`],
      cwd,
    ));
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: true });
    await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
      timeoutMs: 10_000,
      pollIntervalMs: 5,
    })).resolves.toBe(true);
    const started = JSON.parse(await readFile(launchAttempt.startedPath, 'utf8')) as Record<string, unknown>;
    expect(started.boot_id).toBe((await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim());
    await writeFile(stopPath, 'stop', 'utf8');
    await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
  });

  it.runIf(process.platform !== 'win32')('records no previous-boot end without a start record or a process group', async () => {
    const launchAttempt = await attempt();
    await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(false);
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: 999_999_999, process_start_identity: '1',
      boot_id: EARLIER_BOOT_ID, written_at: new Date().toISOString() }), 'utf8');
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(false);
    } finally {
      bootSpy.mockRestore();
    }
    await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['dead', 999_999_999],
    ['reused', process.pid],
  ])('records no previous-boot end on Windows when the start record has no boot id, for a %s provider', async (_name, pid) => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid, process_start_identity: '1',
      written_at: new Date().toISOString() }), 'utf8');
    // The Windows identity query cannot answer on this host, so a live pid reads as 'unknown' and the old code would refuse for that
    // reason too. The verdict is stubbed as a changed identity, so only the Windows gate decides.
    const identitySpy = pid === process.pid
      ? vi.spyOn(processUtils, 'isProcessIdentityLive').mockResolvedValue('mismatch')
      : undefined;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      // The Windows platform alone refused before: with valid boot ids a changed identity would otherwise pass.
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(false);
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
      identitySpy?.mockRestore();
    }
    await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.runIf(process.platform !== 'win32').each([
    ['has no start time', undefined],
    ['starts after the boot time', '2024-06-01T00:00:00.000Z'],
    ['has a start time that is not a date', 'not-a-date'],
  ])('records the previous-boot end from changed boot ids when the provider start %s', async (_name, writtenAt) => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const reusedIdentity = String(BigInt((await getProcessStartIdentity(process.pid))!) + 1n);
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: process.pid, process_start_identity: reusedIdentity,
      process_group_id: 999_998, boot_id: EARLIER_BOOT_ID, written_at: writtenAt }), 'utf8');
    const bootSpy = vi.spyOn(hostBoot, 'readBootId').mockReturnValue(CURRENT_BOOT_ID);
    try {
      // Boot ids prove the restart, so the wall-clock start time is not consulted.
      await expect(recordWorkerLaunchEndedByReboot(launchAttempt)).resolves.toBe(true);
      const cleanup = vi.fn(async () => true);
      await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'ended_by_reboot', cleanup)).resolves.toBe(true);
      expect(cleanup).toHaveBeenCalledOnce();
    } finally {
      bootSpy.mockRestore();
    }
  });

  it.runIf(process.platform !== 'win32')('rejects terminal cleanup proof bound to the wrong process group', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    const currentIdentity = await getProcessStartIdentity(process.pid);
    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: process.pid,
      process_start_identity: currentIdentity, process_group_id: 999_998,
      written_at: new Date().toISOString() }), 'utf8');
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_terminal', outcome: 'exit', cleanup_verified: true,
      pid: process.pid, process_start_identity: currentIdentity, process_group_id: 999_999,
      written_at: new Date().toISOString() }), 'utf8');

    await expect(terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it('rejects malformed terminal and provider-start records as cleanup authority', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    await writeFile(launchAttempt.ackPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_ack', written_at: new Date().toISOString() }), 'utf8');
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 500, pollIntervalMs: 5 }))
      .resolves.toEqual({ ok: true });
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({ ...expected,
      kind: 'not_a_provider_terminal', outcome: 'exit', cleanup_verified: true,
      pid: 999_999, process_start_identity: '1', written_at: new Date().toISOString() }), 'utf8');
    await expect(terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);

    await writeFile(launchAttempt.startedPath, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_started', pid: 0, process_start_identity: '', written_at: new Date().toISOString() }), 'utf8');
    await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({ ...expected,
      kind: 'worker_launch_provider_terminal', outcome: 'exit', cleanup_verified: true,
      pid: 999_999, process_start_identity: '1', written_at: new Date().toISOString() }), 'utf8');
    await expect(terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);
  });

  it.runIf(process.platform !== 'win32')('signals only a live provider when no terminal evidence exists', async () => {
    vi.resetModules();
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
      .mockResolvedValue('identity-mismatch');
    const workerLaunch = await import('../worker-launch-ack.js');
    let disposable: Awaited<ReturnType<typeof spawnDisposableProvider>> | undefined;
    try {
      const launchAttempt = await attempt();
      const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
      disposable = await spawnDisposableProvider();
      await writeFile(launchAttempt.startedPath, JSON.stringify({
        ...expected, kind: 'worker_launch_provider_started', pid: disposable.pid,
        process_start_identity: disposable.processStartIdentity, process_group_id: disposable.processGroupId,
        written_at: new Date().toISOString(),
      }), 'utf8');

      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);
      expect(terminateSpy).toHaveBeenCalledOnce();
    } finally {
      if (disposable) await stopDisposableProvider(disposable.child);
      terminateSpy.mockRestore();
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32')('accepts verified terminal cleanup without signaling its provider PID', async () => {
    vi.resetModules();
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
      .mockResolvedValue('terminated');
    const workerLaunch = await import('../worker-launch-ack.js');
    let disposable: Awaited<ReturnType<typeof spawnDisposableProvider>> | undefined;
    try {
      const launchAttempt = await attempt();
      const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
      disposable = await spawnDisposableProvider();
      const started = {
        ...expected, kind: 'worker_launch_provider_started', pid: disposable.pid,
        process_start_identity: disposable.processStartIdentity, process_group_id: disposable.processGroupId,
        written_at: new Date().toISOString(),
      };
      await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
      await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({
        ...started, kind: 'worker_launch_provider_terminal', outcome: 'exit', cleanup_verified: true,
        child_reaped: true,
      }), 'utf8');

      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(true);
      expect(terminateSpy).not.toHaveBeenCalled();
    } finally {
      if (disposable) await stopDisposableProvider(disposable.child);
      terminateSpy.mockRestore();
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32').each([
    ['malformed terminal', 'malformed'] as const,
    ['null terminal', 'null'] as const,
    ['unreadable terminal', 'unreadable'] as const,
    ['wrong-identity terminal', 'wrong-identity'] as const,
    ['unbound live terminal', 'unbound-live'] as const,
  ])('fails closed without signaling for a %s', async (_name, terminalKind) => {
    vi.resetModules();
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
      .mockResolvedValue('terminated');
    const workerLaunch = await import('../worker-launch-ack.js');
    let disposable: Awaited<ReturnType<typeof spawnDisposableProvider>> | undefined;
    try {
      const launchAttempt = await attempt();
      const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
      disposable = await spawnDisposableProvider();
      const started = {
        ...expected, kind: 'worker_launch_provider_started', pid: disposable.pid,
        process_start_identity: disposable.processStartIdentity, process_group_id: disposable.processGroupId,
        written_at: new Date().toISOString(),
      };
      await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
      const terminalPath = `${launchAttempt.startedPath}.terminal`;
      if (terminalKind === 'malformed') {
        await writeFile(terminalPath, '{not-json', 'utf8');
      } else if (terminalKind === 'null') {
        await writeFile(terminalPath, 'null', 'utf8');
      } else if (terminalKind === 'unreadable') {
        await mkdir(terminalPath);
      } else if (terminalKind === 'wrong-identity') {
        await writeFile(terminalPath, JSON.stringify({
          ...started, attempt_id: '00000000-0000-4000-8000-000000000000',
          kind: 'worker_launch_provider_terminal', outcome: 'exit', cleanup_verified: true,
        }), 'utf8');
      } else {
        await writeFile(terminalPath, JSON.stringify({
          ...started, kind: 'worker_launch_provider_terminal',
          outcome: 'cleanup_unverified', cleanup_verified: false, child_reaped: false,
        }), 'utf8');
        const terminal = JSON.parse(await readFile(terminalPath, 'utf8')) as Record<string, unknown>;
        delete terminal.process_group_id;
        await writeFile(terminalPath, JSON.stringify(terminal), 'utf8');
      }

      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);
      expect(terminateSpy).not.toHaveBeenCalled();
    } finally {
      if (disposable) await stopDisposableProvider(disposable.child);
      terminateSpy.mockRestore();
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32')('retries a matching live-unreaped cleanup terminal with its bound group', async () => {
    vi.resetModules();
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const nativeTerminate = dynamicProcessUtils.terminateOwnedProcessGroup;
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
      .mockImplementation(options => nativeTerminate(options));
    const workerLaunch = await import('../worker-launch-ack.js');
    let disposable: Awaited<ReturnType<typeof spawnDisposableProvider>> | undefined;
    try {
      const launchAttempt = await attempt();
      const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
      disposable = await spawnDisposableProvider();
      const started = {
        ...expected, kind: 'worker_launch_provider_started', pid: disposable.pid,
        process_start_identity: disposable.processStartIdentity, process_group_id: disposable.processGroupId,
        written_at: new Date().toISOString(),
      };
      await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
      await writeFile(`${launchAttempt.startedPath}.terminal`, JSON.stringify({
        ...started, kind: 'worker_launch_provider_terminal',
        outcome: 'cleanup_unverified', cleanup_verified: false, child_reaped: false,
      }), 'utf8');

      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 2_000)).resolves.toBe(true);
      expect(terminateSpy).toHaveBeenCalledOnce();
      await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8')).resolves.toContain(
        'worker_launch_termination_complete',
      );
    } finally {
      if (disposable) await stopDisposableProvider(disposable.child);
      terminateSpy.mockRestore();
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32').each([
    ['already-dead', 'verified/reaped', true],
    ['already-dead', 'absent', false],
    ['already-dead', 'unverified', false],
    ['already-dead', 'wrong-bound', false],
    ['identity-mismatch', 'verified/reaped', true],
    ['identity-mismatch', 'absent', false],
    ['identity-mismatch', 'unverified', false],
    ['identity-mismatch', 'wrong-bound', false],
  ] as const)(
    're-reads cleanup proof after %s and accepts only a %s terminal',
    async (terminationResult, proofKind, expectedResult) => {
      vi.resetModules();
      const dynamicProcessUtils = await import('../../platform/process-utils.js');
      let disposable: Awaited<ReturnType<typeof spawnDisposableProvider>> | undefined;
      let terminateSpy: { mockRestore: () => void } | undefined;
      try {
        const launchAttempt = await attempt();
        const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
        disposable = await spawnDisposableProvider();
        const started = {
          ...expected, kind: 'worker_launch_provider_started', pid: disposable.pid,
          process_start_identity: disposable.processStartIdentity, process_group_id: disposable.processGroupId,
          written_at: new Date().toISOString(),
        };
        await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
        const terminalPath = `${launchAttempt.startedPath}.terminal`;
        await writeFile(terminalPath, JSON.stringify({
          ...started, kind: 'worker_launch_provider_terminal',
          outcome: 'cleanup_unverified', cleanup_verified: false, child_reaped: false,
        }), 'utf8');

        terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
          .mockImplementation(async () => {
            if (proofKind === 'absent') {
              await rm(terminalPath, { force: true });
            } else {
              await writeFile(terminalPath, JSON.stringify({
                ...started,
                kind: 'worker_launch_provider_terminal',
                outcome: proofKind === 'verified/reaped' ? 'exit' : 'cleanup_unverified',
                cleanup_verified: proofKind === 'verified/reaped',
                child_reaped: true,
                ...(proofKind === 'wrong-bound'
                  ? { process_group_id: disposable!.processGroupId + 1 }
                  : {}),
              }), 'utf8');
            }
            return terminationResult;
          });
        const workerLaunch = await import('../worker-launch-ack.js');

        await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(expectedResult);
        expect(terminateSpy).toHaveBeenCalledOnce();
        await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8'))
          .rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        if (disposable) await stopDisposableProvider(disposable.child);
        terminateSpy?.mockRestore();
        vi.resetModules();
      }
    },
  );

  it.runIf(process.platform !== 'win32')('rechecks terminal evidence before signaling after the request read', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    const disposable = await spawnDisposableProvider();
    const started = {
      ...expected, kind: 'worker_launch_provider_started', pid: disposable.pid,
      process_start_identity: disposable.processStartIdentity, process_group_id: disposable.processGroupId,
      written_at: new Date().toISOString(),
    };
    await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
    const terminalPath = `${launchAttempt.startedPath}.terminal`;
    const terminationRequestPath = `${launchAttempt.startedPath}.termination-request`;
    let terminalInjected = false;

    vi.resetModules();
    const actualFsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.doMock('node:fs/promises', () => ({
      ...actualFsPromises,
      readFile: async (path: string, encoding?: BufferEncoding) => {
        try {
          return await actualFsPromises.readFile(path, encoding ?? 'utf8');
        } catch (error) {
          if (!terminalInjected && path === terminalPath
            && existsSync(terminationRequestPath)
            && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            terminalInjected = true;
            await actualFsPromises.writeFile(terminalPath, JSON.stringify({
              ...started, kind: 'worker_launch_provider_terminal',
              outcome: 'cleanup_unverified', cleanup_verified: false, child_reaped: true,
            }), 'utf8');
            return await actualFsPromises.readFile(path, encoding ?? 'utf8');
          }
          throw error;
        }
      },
    }));
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
      .mockResolvedValue('terminated');
    const workerLaunch = await import('../worker-launch-ack.js');
    try {
      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);
      expect(terminalInjected).toBe(true);
      expect(terminateSpy).not.toHaveBeenCalled();
      expect(isProcessAlive(disposable.pid)).toBe(true);
      await expect(readFile(`${launchAttempt.startedPath}.termination-complete`, 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await stopDisposableProvider(disposable.child);
      terminateSpy.mockRestore();
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32')('returns a verified terminal that arrives at the first recovery gate', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    const disposable = await spawnDisposableProvider();
    const started = {
      ...expected, kind: 'worker_launch_provider_started', pid: disposable.pid,
      process_start_identity: disposable.processStartIdentity, process_group_id: disposable.processGroupId,
      written_at: new Date().toISOString(),
    };
    await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
    const terminalPath = `${launchAttempt.startedPath}.terminal`;
    const terminationRequestPath = `${launchAttempt.startedPath}.termination-request`;
    let terminalReadCount = 0;
    const terminalReadPhases: string[] = [];

    vi.resetModules();
    const actualFsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.doMock('node:fs/promises', () => ({
      ...actualFsPromises,
      readFile: async (path: string, encoding?: BufferEncoding) => {
        try {
          return await actualFsPromises.readFile(path, encoding ?? 'utf8');
        } catch (error) {
          if (path === terminalPath
            && !existsSync(terminationRequestPath)
            && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            terminalReadCount++;
            if (terminalReadCount === 1) {
              terminalReadPhases.push('initial-proof-absent');
            } else if (terminalReadCount === 2) {
              terminalReadPhases.push('first-gate-inject');
              await actualFsPromises.writeFile(terminalPath, JSON.stringify({
                ...started, kind: 'worker_launch_provider_terminal',
                outcome: 'exit', cleanup_verified: true, child_reaped: true,
              }), 'utf8');
              return await actualFsPromises.readFile(path, encoding ?? 'utf8');
            }
          }
          throw error;
        }
      },
    }));
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
      .mockResolvedValue('terminated');
    const workerLaunch = await import('../worker-launch-ack.js');
    try {
      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(true);
      expect(terminalReadPhases).toEqual(['initial-proof-absent', 'first-gate-inject']);
      expect(terminateSpy).not.toHaveBeenCalled();
      await expect(readFile(terminationRequestPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await stopDisposableProvider(disposable.child);
      terminateSpy.mockRestore();
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32')('returns an unverified reaped terminal at the first recovery gate without signaling', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    const disposable = await spawnDisposableProvider();
    const started = {
      ...expected, kind: 'worker_launch_provider_started', pid: disposable.pid,
      process_start_identity: disposable.processStartIdentity, process_group_id: disposable.processGroupId,
      written_at: new Date().toISOString(),
    };
    await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
    const terminalPath = `${launchAttempt.startedPath}.terminal`;
    const terminationRequestPath = `${launchAttempt.startedPath}.termination-request`;
    let terminalReadCount = 0;
    const terminalReadPhases: string[] = [];

    vi.resetModules();
    const actualFsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.doMock('node:fs/promises', () => ({
      ...actualFsPromises,
      readFile: async (path: string, encoding?: BufferEncoding) => {
        try {
          return await actualFsPromises.readFile(path, encoding ?? 'utf8');
        } catch (error) {
          if (path === terminalPath
            && !existsSync(terminationRequestPath)
            && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            terminalReadCount++;
            if (terminalReadCount === 1) {
              terminalReadPhases.push('initial-proof-absent');
            } else if (terminalReadCount === 2) {
              terminalReadPhases.push('first-gate-inject');
              await actualFsPromises.writeFile(terminalPath, JSON.stringify({
                ...started, kind: 'worker_launch_provider_terminal',
                outcome: 'cleanup_unverified', cleanup_verified: false, child_reaped: true,
              }), 'utf8');
              return await actualFsPromises.readFile(path, encoding ?? 'utf8');
            }
          }
          throw error;
        }
      },
    }));
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
      .mockResolvedValue('terminated');
    const workerLaunch = await import('../worker-launch-ack.js');
    try {
      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(false);
      expect(terminalReadPhases).toEqual(['initial-proof-absent', 'first-gate-inject']);
      expect(terminateSpy).not.toHaveBeenCalled();
      await expect(readFile(terminationRequestPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await stopDisposableProvider(disposable.child);
      terminateSpy.mockRestore();
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32')('returns a verified terminal that arrives at the signal gate', async () => {
    const launchAttempt = await attempt();
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    const disposable = await spawnDisposableProvider();
    const started = {
      ...expected, kind: 'worker_launch_provider_started', pid: disposable.pid,
      process_start_identity: disposable.processStartIdentity, process_group_id: disposable.processGroupId,
      written_at: new Date().toISOString(),
    };
    await writeFile(launchAttempt.startedPath, JSON.stringify(started), 'utf8');
    const terminalPath = `${launchAttempt.startedPath}.terminal`;
    const terminationRequestPath = `${launchAttempt.startedPath}.termination-request`;
    let terminalInjected = false;

    vi.resetModules();
    const actualFsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.doMock('node:fs/promises', () => ({
      ...actualFsPromises,
      readFile: async (path: string, encoding?: BufferEncoding) => {
        try {
          return await actualFsPromises.readFile(path, encoding ?? 'utf8');
        } catch (error) {
          if (!terminalInjected && path === terminalPath
            && existsSync(terminationRequestPath)
            && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            terminalInjected = true;
            await actualFsPromises.writeFile(terminalPath, JSON.stringify({
              ...started, kind: 'worker_launch_provider_terminal',
              outcome: 'exit', cleanup_verified: true, child_reaped: true,
            }), 'utf8');
            return await actualFsPromises.readFile(path, encoding ?? 'utf8');
          }
          throw error;
        }
      },
    }));
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
      .mockResolvedValue('terminated');
    const workerLaunch = await import('../worker-launch-ack.js');
    try {
      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 100)).resolves.toBe(true);
      expect(terminalInjected).toBe(true);
      expect(terminateSpy).not.toHaveBeenCalled();
    } finally {
      await stopDisposableProvider(disposable.child);
      terminateSpy.mockRestore();
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it('rejects replay when the acknowledgement path is already owned', async () => {
    const launchAttempt = await attempt();
    const spec = buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', 'setTimeout(() => process.exit(0), 300)'],
      cwd,
    );
    const first = runWorkerLaunchBootstrap(spec);
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: true });
    await expect(first).resolves.toMatchObject({ outcome: 'ran', exitCode: 0 });
    await expect(runWorkerLaunchBootstrap(spec)).resolves.toEqual({ outcome: 'ack_conflict' });
  });

  it('reports provider spawn failure after acknowledgement without hanging the bootstrap', async () => {
    const launchAttempt = await attempt();
    const spec = buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [join(cwd, 'definitely-missing-provider')],
      cwd,
    );
    const bootstrap = runWorkerLaunchBootstrap(spec);
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: true });
    await expect(bootstrap).resolves.toEqual({ outcome: 'provider_spawn_failed' });
    await expect(loadCurrentWorkerLaunchAttempt({
      cwd,
      teamName: launchAttempt.team_name,
      workerName: launchAttempt.worker_name,
      instanceId: launchAttempt.instance_id,
      provider: launchAttempt.provider,
    })).resolves.toBeNull();
  });

  it('terminates a started provider process tree when durable start publication fails', async () => {
    const launchAttempt = await attempt();
    await mkdir(launchAttempt.startedPath);
    const pidMarker = join(cwd, 'provider-tree-pids.json');
    const providerScript = [
      "const fs=require('node:fs')",
      "const cp=require('node:child_process')",
      "const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})",
      `fs.writeFileSync(${JSON.stringify(pidMarker)},JSON.stringify({parent:process.pid,child:child.pid}))`,
      'setInterval(()=>{},1000)',
    ].join(';');
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', providerScript],
      cwd,
    ));
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: true });
    await expect(bootstrap).resolves.toEqual({ outcome: 'provider_spawn_failed' });
    const pids = JSON.parse(await readFile(pidMarker, 'utf8')) as { parent: number; child: number };
    await vi.waitFor(() => {
      expect(isProcessAlive(pids.parent)).toBe(false);
      expect(isProcessAlive(pids.child)).toBe(false);
    }, { timeout: 2_000, interval: 20 });
  });

  it.runIf(process.platform !== 'win32').each(['identity', 'group'] as const)(
    'gates provider execution when %s ownership capture is unavailable',
    async missingCapture => {
      const launchAttempt = await attempt();
      const providerMarker = join(cwd, `provider-ran-${missingCapture}`);
      const spec = buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'ran');process.exit(0)`],
        cwd,
      );
      const captureSpy = missingCapture === 'identity'
        ? vi.spyOn(processUtils, 'getProcessStartIdentitySync').mockReturnValue(null)
        : vi.spyOn(processUtils, 'captureOwnedProcessGroup').mockReturnValue(null);
      try {
        const bootstrap = runWorkerLaunchBootstrap(spec);
        await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
          timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
          pollIntervalMs: 5,
        })).resolves.toEqual({ ok: true });
        await expect(bootstrap).resolves.toEqual({ outcome: 'provider_spawn_failed' });
        await expect(readFile(providerMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

        const terminal = JSON.parse(await readFile(`${launchAttempt.startedPath}.terminal`, 'utf8')) as {
          kind: string;
          outcome: string;
          cleanup_verified: boolean;
          pid: number;
          exit_code: number | null;
          signal: string | null;
        };
        expect(terminal).toMatchObject({
          kind: 'worker_launch_provider_terminal',
          outcome: 'exit',
          cleanup_verified: true,
          exit_code: null,
          signal: null,
        });
        expect(Number.isSafeInteger(terminal.pid)).toBe(true);
        expect(() => process.kill(-terminal.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      } finally {
        captureSpy.mockRestore();
      }
    },
  );

  it.runIf(process.platform !== 'win32').each(['event-first', 'callback-first'] as const)('fails closed on asynchronous EPIPE after peer exit (%s)', async (errorOrder) => {
    vi.resetModules();
    const actualChildProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    type GateSocket = {
      end: (chunk?: unknown, callback?: (error?: Error) => void) => unknown;
      emit: (event: string, error: unknown) => boolean;
    };
    const spawnMock = vi.fn((
      command: string,
      args: string[],
      options: Parameters<typeof spawn>[2],
    ) => {
      const child = actualChildProcess.spawn(command, args, options);
      child.once('spawn', () => {
        const gate = child.stdio[3] as unknown as GateSocket | null;
        if (!gate) return;
        gate.end = ((_: unknown, callback?: (error?: Error) => void) => {
          setImmediate(() => {
            child.kill('SIGKILL');
            const error = Object.assign(new Error('provider gate peer exited'), { code: 'EPIPE' });
            if (errorOrder === 'callback-first') callback?.(error);
            gate.emit('error', error);
            if (errorOrder === 'event-first') callback?.(error);
          });
          return gate;
        }) as GateSocket['end'];
      });
      return child;
    });
    vi.doMock('node:child_process', () => ({ ...actualChildProcess, spawn: spawnMock }));
    let bootstrap: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
    try {
      const workerLaunch = await import('../worker-launch-ack.js');
      const launchAttempt = await attempt();
      const providerMarker = join(cwd, 'async-release-provider-ran');
      bootstrap = workerLaunch.runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'ran');setInterval(()=>{},1000)`],
        cwd,
      ));
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toEqual({ ok: true });
      const result = await bootstrap;
      expect(result.outcome).toBe('provider_spawn_failed');
      expect(result.outcome).not.toBe('ran');
      await expect(readFile(providerMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(workerLaunch.isWorkerLaunchProviderStarted(launchAttempt)).resolves.toBe(false);

      const terminal = JSON.parse(await readFile(`${launchAttempt.startedPath}.terminal`, 'utf8')) as {
        kind: string;
        outcome: string;
        cleanup_verified: boolean;
        process_group_id: number;
      };
      expect(terminal).toMatchObject({
        kind: 'worker_launch_provider_terminal',
        outcome: 'exit',
        cleanup_verified: true,
      });
      expect(Number.isSafeInteger(terminal.process_group_id)).toBe(true);
      expect(() => process.kill(-terminal.process_group_id, 0))
        .toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      await bootstrap?.catch(() => undefined);
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32')('ignores a late EPIPE emitted after release before start publication', async () => {
    vi.resetModules();
    const actualChildProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    type GateSocket = {
      end: (chunk?: unknown, callback?: (error?: Error | null) => void) => unknown;
      emit: (event: string, error: unknown) => boolean;
    };
    const lateError = Object.assign(new Error('provider gate peer closed'), { code: 'EPIPE' });
    const spawnMock = vi.fn((
      command: string,
      args: string[],
      options: Parameters<typeof spawn>[2],
    ) => {
      const child = actualChildProcess.spawn(command, args, options);
      child.once('spawn', () => {
        const gate = child.stdio[3] as unknown as GateSocket | null;
        if (!gate) return;
        const nativeEnd = gate.end.bind(gate);
        gate.end = ((chunk?: unknown, callback?: (error?: Error | null) => void) => {
          if (chunk !== 'release\n') return nativeEnd(chunk, callback);
          return nativeEnd(chunk, (error?: Error | null) => {
            callback?.(error);
            // The release callback has succeeded, but this peer-close event
            // arrives before the bootstrap publishes provider-started.
            gate.emit('error', lateError);
          });
        }) as GateSocket['end'];
      });
      return child;
    });
    vi.doMock('node:child_process', () => ({ ...actualChildProcess, spawn: spawnMock }));
    let bootstrap: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
    const launchAttempt = await attempt();
    const providerMarker = join(cwd, 'late-release-before-start-provider-ran');
    const providerStop = join(cwd, 'late-release-before-start-provider-stop');
    try {
      const workerLaunch = await import('../worker-launch-ack.js');
      bootstrap = workerLaunch.runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        [process.execPath, '-e', [
          "const fs=require('node:fs')",
          `fs.writeFileSync(${JSON.stringify(providerMarker)},'ran')`,
          `const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(providerStop)})){clearInterval(timer);process.exit(0)}},5)`,
        ].join(';')],
        cwd,
      ));
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toEqual({ ok: true });
      await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toBe(true);
      await expect(readFile(providerMarker, 'utf8')).resolves.toBe('ran');
      await writeFile(providerStop, 'stop', 'utf8');
      await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
    } finally {
      await writeFile(providerStop, 'stop', 'utf8').catch(() => undefined);
      await terminateWorkerLaunchProvider(launchAttempt, 2_000).catch(() => false);
      await bootstrap?.catch(() => undefined);
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32').each(['EPIPE', 'ECONNRESET', 'ERR_PROVIDER_GATE_LATE'] as const)(
    'ignores a post-release %s after provider-start publication',
    async errorCode => {
      vi.resetModules();
      const actualChildProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      type GateSocket = {
        end: (chunk?: unknown, callback?: (error?: Error | null) => void) => unknown;
        emit: (event: string, error: unknown) => boolean;
      };
      const lateError = Object.assign(new Error(`provider gate ${errorCode}`), { code: errorCode });
      let emitLateGateError: (() => void) | undefined;
      const spawnMock = vi.fn((
        command: string,
        args: string[],
        options: Parameters<typeof spawn>[2],
      ) => {
        const child = actualChildProcess.spawn(command, args, options);
        child.once('spawn', () => {
          const gate = child.stdio[3] as unknown as GateSocket | null;
          if (!gate) return;
          const nativeEnd = gate.end.bind(gate);
          gate.end = ((chunk?: unknown, callback?: (error?: Error | null) => void) => {
            if (chunk !== 'release\n') return nativeEnd(chunk, callback);
            return nativeEnd(chunk, (error?: Error | null) => {
              callback?.(error);
              emitLateGateError = () => { gate.emit('error', lateError); };
            });
          }) as GateSocket['end'];
        });
        return child;
      });
      vi.doMock('node:child_process', () => ({ ...actualChildProcess, spawn: spawnMock }));
      let bootstrap: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
      const launchAttempt = await attempt();
      const providerStop = join(cwd, `late-release-${errorCode}-provider-stop`);
      try {
        const workerLaunch = await import('../worker-launch-ack.js');
        bootstrap = workerLaunch.runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
          launchAttempt,
          [process.execPath, '-e', [
            "const fs=require('node:fs')",
            `const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(providerStop)})){clearInterval(timer);process.exit(0)}},5)`,
          ].join(';')],
          cwd,
          { releaseAfterSpawn: true },
        ));
        await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
          timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
          pollIntervalMs: 5,
        })).resolves.toEqual({ ok: true });
        await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
          timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
          pollIntervalMs: 5,
        })).resolves.toBe(true);
        expect(emitLateGateError).toBeDefined();
        emitLateGateError!();
        await new Promise<void>(resolve => setImmediate(resolve));
        const started = JSON.parse(await readFile(launchAttempt.startedPath, 'utf8')) as { pid: number };
        expect(isProcessAlive(started.pid)).toBe(true);
        await writeFile(providerStop, 'stop', 'utf8');
        await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
      } finally {
        await writeFile(providerStop, 'stop', 'utf8').catch(() => undefined);
        await terminateWorkerLaunchProvider(launchAttempt, 2_000).catch(() => false);
        await bootstrap?.catch(() => undefined);
        vi.doUnmock('node:child_process');
        vi.resetModules();
      }
    },
  );

  it.runIf(process.platform !== 'win32')('does not signal a still-present group after supervisor exit', async () => {
    vi.resetModules();
    const actualChildProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    type GateSocket = {
      end: (chunk?: unknown, callback?: (error?: Error | null) => void) => unknown;
      emit: (event: string, error: unknown) => boolean;
    };
    const lateError = Object.assign(new Error('provider gate peer closed'), { code: 'EPIPE' });
    let killSupervisor: (() => void) | undefined;
    let supervisorExited = false;
    let exitMetadataObserved = false;
    let postReapTerminateCalls = 0;
    const nativeTerminate = dynamicProcessUtils.terminateOwnedProcessGroup;
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup').mockImplementation(async options => {
      if (supervisorExited) {
        postReapTerminateCalls++;
        return 'already-dead';
      }
      return nativeTerminate(options);
    });
    const spawnMock = vi.fn((
      command: string,
      args: string[],
      options: Parameters<typeof spawn>[2],
    ) => {
      const child = actualChildProcess.spawn(command, args, options);
      let gate: GateSocket | null = null;
      // Attach before returning so this observer runs before the bootstrap's
      // exit listener. Node has populated signalCode by this point.
      child.once('exit', () => {
        supervisorExited = true;
        exitMetadataObserved = child.exitCode === null && child.signalCode === 'SIGKILL';
        gate?.emit('error', lateError);
      });
      child.once('spawn', () => {
        gate = child.stdio[3] as unknown as GateSocket | null;
        if (!gate) return;
        const nativeEnd = gate.end.bind(gate);
        gate.end = ((chunk?: unknown, callback?: (error?: Error | null) => void) => {
          if (chunk !== 'release\n') return nativeEnd(chunk, callback);
          // Let the provider execute, but withhold the release callback. This
          // is a real failed release with a live descendant when the supervisor
          // is killed below.
          const result = nativeEnd(chunk);
          killSupervisor = () => { child.kill('SIGKILL'); };
          return result;
        }) as GateSocket['end'];
      });
      return child;
    });
    vi.doMock('node:child_process', () => ({ ...actualChildProcess, spawn: spawnMock }));
    let bootstrap: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
    const launchAttempt = await attempt();
    let providerPid: number | undefined;
    let providerGroupId: number | undefined;
    try {
      const workerLaunch = await import('../worker-launch-ack.js');
      bootstrap = workerLaunch.runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        [process.execPath, '-e', [
          "const fs=require('node:fs')",
          `fs.writeFileSync(${JSON.stringify(join(cwd, 'failed-release-provider.json'))},JSON.stringify({pid:process.pid}))`,
          'setInterval(()=>{},1000)',
        ].join(';')],
        cwd,
        { releaseAfterSpawn: true },
      ));
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toEqual({ ok: true });
      const providerMarker = join(cwd, 'failed-release-provider.json');
      await vi.waitFor(async () => {
        const record = JSON.parse(await readFile(providerMarker, 'utf8')) as { pid: number };
        expect(record.pid).toBeGreaterThan(0);
        providerPid = record.pid;
      }, { timeout: 2_000, interval: 5 });
      const ownedGroup = dynamicProcessUtils.captureOwnedProcessGroup(providerPid!);
      expect(ownedGroup).not.toBeNull();
      providerGroupId = ownedGroup!.processGroupId;
      expect(killSupervisor).toBeDefined();
      killSupervisor!();
      await expect(bootstrap).resolves.toEqual({ outcome: 'provider_cleanup_unverified' });
      expect(exitMetadataObserved).toBe(true);
      expect(postReapTerminateCalls).toBe(0);
      expect(() => process.kill(-providerGroupId!, 0)).not.toThrow();
      await vi.waitFor(async () => {
        const terminal = JSON.parse(await readFile(`${launchAttempt.startedPath}.terminal`, 'utf8'));
        expect(terminal).toMatchObject({
          outcome: 'cleanup_unverified',
          cleanup_verified: false,
          child_reaped: true,
          signal: 'SIGKILL',
        });
      }, { timeout: 2_000, interval: 5 });
      expect(postReapTerminateCalls).toBe(0);
    } finally {
      killSupervisor?.();
      if (!providerGroupId && providerPid) {
        providerGroupId = dynamicProcessUtils.captureOwnedProcessGroup(providerPid)?.processGroupId;
      }
      if (providerGroupId) {
        try { process.kill(-providerGroupId, 'SIGKILL'); } catch { /* group already absent */ }
      }
      await bootstrap?.catch(() => undefined);
      terminateSpy.mockRestore();
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it.runIf(process.platform !== 'win32')('upgrades a live timer terminal to reaped evidence after the supervisor exits', async () => {
    vi.resetModules();
    const actualChildProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const dynamicProcessUtils = await import('../../platform/process-utils.js');
    const terminateSpy = vi.spyOn(dynamicProcessUtils, 'terminateOwnedProcessGroup')
      .mockResolvedValue('unknown');
    let supervisor: ReturnType<typeof spawn> | undefined;
    const spawnMock = vi.fn((
      command: string,
      args: string[],
      options: Parameters<typeof spawn>[2],
    ) => {
      const child = actualChildProcess.spawn(command, args, options);
      supervisor = child;
      return child;
    });
    vi.doMock('node:child_process', () => ({ ...actualChildProcess, spawn: spawnMock }));
    let bootstrap: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
    const launchAttempt = await attempt();
    const descendantPidPath = join(cwd, 'timer-transition-descendant.pid');
    const providerExitPath = join(cwd, 'timer-transition-provider-exit');
    let providerGroupId: number | undefined;
    try {
      const workerLaunch = await import('../worker-launch-ack.js');
      bootstrap = workerLaunch.runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        [process.execPath, '-e', [
          "const fs=require('node:fs'),cp=require('node:child_process')",
          `const timer=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(providerExitPath)}))return;clearInterval(timer)`,
          "const descendant=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})",
          'descendant.unref()',
          `fs.writeFileSync(${JSON.stringify(descendantPidPath)},String(descendant.pid))`,
          'process.exit(0)},5)',
        ].join(';')],
        cwd,
        { releaseAfterSpawn: true },
      ));
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toEqual({ ok: true });
      await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toBe(true);
      const started = JSON.parse(await readFile(launchAttempt.startedPath, 'utf8')) as {
        process_group_id: number;
      };
      providerGroupId = started.process_group_id;
      // The provider exits only after start was observed, so the timer terminal
      // transition cannot race the bootstrap's start publication.
      await writeFile(providerExitPath, 'exit', 'utf8');
      await vi.waitFor(async () => {
        const terminal = JSON.parse(await readFile(`${launchAttempt.startedPath}.terminal`, 'utf8'));
        expect(terminal).toMatchObject({
          outcome: 'cleanup_unverified',
          cleanup_verified: false,
          child_reaped: false,
          process_group_id: providerGroupId,
        });
      }, { timeout: 5_000, interval: 20 });
      expect(supervisor).toBeDefined();
      supervisor!.kill('SIGKILL');
      await expect(bootstrap).resolves.toEqual({ outcome: 'provider_cleanup_unverified' });
      expect(() => process.kill(-providerGroupId!, 0)).not.toThrow();
      await vi.waitFor(async () => {
        const terminal = JSON.parse(await readFile(`${launchAttempt.startedPath}.terminal`, 'utf8'));
        expect(terminal).toMatchObject({
          outcome: 'cleanup_unverified',
          cleanup_verified: false,
          child_reaped: true,
          process_group_id: providerGroupId,
        });
      }, { timeout: 5_000, interval: 20 });
    } finally {
      try {
        if (providerGroupId) process.kill(-providerGroupId, 'SIGKILL');
        else if (supervisor?.pid) process.kill(-supervisor.pid, 'SIGKILL');
      } catch { /* group already absent */ }
      supervisor?.kill('SIGKILL');
      await bootstrap?.catch(() => undefined);
      terminateSpy.mockRestore();
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });

  it('terminates the exact started provider process group before failed-startup pane cleanup', async () => {
    const launchAttempt = await attempt();
    const pidMarker = join(cwd, 'started-provider-tree-pids.json');
    const providerScript = [
      "const fs=require('node:fs')",
      "const cp=require('node:child_process')",
      "const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})",
      `fs.writeFileSync(${JSON.stringify(pidMarker)},JSON.stringify({parent:process.pid,child:child.pid}))`,
      'setInterval(()=>{},1000)',
    ].join(';');
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', providerScript],
      cwd,
    ));
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: true });
    await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toBe(true);
    const started = JSON.parse(await readFile(launchAttempt.startedPath, 'utf8')) as { process_group_id: number };
    const cleanup = vi.fn(async () => {
      const pids = JSON.parse(await readFile(pidMarker, 'utf8')) as { parent: number; child: number };
      expect(isProcessAlive(pids.parent)).toBe(false);
      expect(isProcessAlive(pids.child)).toBe(false);
      expect(isProcessAlive(process.pid)).toBe(true);
      expect(() => process.kill(-started.process_group_id, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      return true;
    });
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(
      launchAttempt,
      'startup_dispatch_failed',
      cleanup,
    )).resolves.toBe(true);
    expect(cleanup).toHaveBeenCalledOnce();
    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    const pids = JSON.parse(await readFile(pidMarker, 'utf8')) as { parent: number; child: number };
    await vi.waitFor(() => {
      expect(isProcessAlive(pids.parent)).toBe(false);
      expect(isProcessAlive(pids.child)).toBe(false);
      expect(isProcessAlive(process.pid)).toBe(true);
    }, { timeout: 2_000, interval: 20 });
  });

  it.runIf(process.platform !== 'win32')('refuses to execute a provider whose binary changed after acknowledgement', async () => {
    const launchAttempt = await attempt();
    const binDir = join(cwd, 'bin');
    await mkdir(binDir);
    const binary = join(binDir, 'codex');
    await writeFile(binary, '#!/bin/sh\nexit 0\n');
    chmodSync(binary, 0o755);
    chmodSync(binDir, 0o755);
    const attestation = attestBinary(binary);
    const spec = buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [binary],
      cwd,
      { binaryAttestation: attestation },
    );
    const bootstrap = runWorkerLaunchBootstrap(spec);
    await vi.waitFor(() => expect(existsSync(launchAttempt.ackPath)).toBe(true), { timeout: 2_000, interval: 5 });
    await writeFile(`${binary}.new`, '#!/bin/sh\nexit 1\n');
    chmodSync(`${binary}.new`, 0o755);
    renameSync(`${binary}.new`, binary);
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8')) as Record<string, unknown>;
    await writeFile(launchAttempt.decisionPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_decision',
      decision: 'accepted',
      reason: 'fixture_provider_authority',
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(bootstrap).resolves.toMatchObject({
      outcome: 'binary_attestation_failed',
      error: expect.stringContaining('worker_binary_attestation_failed:codex:binary_replaced'),
    });
    expect(existsSync(launchAttempt.startedPath)).toBe(false);
    await expect(readWorkerLaunchBinaryAttestationFailure(launchAttempt)).resolves.toContain('worker_binary_attestation_failed:codex:binary_replaced');
    const failedCleanup = vi.fn(async () => false);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'launch_failed', failedCleanup)).resolves.toBe(false);
    expect(failedCleanup).toHaveBeenCalledOnce();
    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('dead');
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'launch_failed', cleanup)).resolves.toBe(true);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(existsSync(launchAttempt.currentPath)).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('refuses to execute a provider without a stored attestation when the switch was on at launch', async () => {
    const launchAttempt = await attempt();
    const binDir = join(cwd, 'bin');
    await mkdir(binDir);
    const binary = join(binDir, 'codex');
    const marker = join(cwd, 'provider-ran');
    await writeFile(binary, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nexit 0\n`);
    chmodSync(binary, 0o755);
    vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, [binary], cwd);
    vi.unstubAllEnvs();
    expect(spec.binary_attestation_required).toBe(true);
    const bootstrap = runWorkerLaunchBootstrap(spec);
    await vi.waitFor(() => expect(existsSync(launchAttempt.ackPath)).toBe(true), { timeout: 2_000, interval: 5 });
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8')) as Record<string, unknown>;
    await writeFile(launchAttempt.decisionPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_decision',
      decision: 'accepted',
      reason: 'fixture_provider_authority',
      written_at: new Date().toISOString(),
    }), 'utf8');

    await expect(bootstrap).resolves.toMatchObject({
      outcome: 'binary_attestation_failed',
      error: expect.stringContaining('worker_binary_attestation_failed:codex:attestation_missing'),
    });
    expect(existsSync(launchAttempt.startedPath)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    await expect(readWorkerLaunchBinaryAttestationFailure(launchAttempt)).resolves.toContain('worker_binary_attestation_failed:codex:attestation_missing');
  });

  it.runIf(process.platform !== 'win32')('retries transient refusal receipt write failures before pre-spawn launch retirement', async () => {
    const launchAttempt = await attempt();
    const binDir = join(cwd, 'bin');
    await mkdir(binDir);
    const binary = join(binDir, 'codex');
    const marker = join(cwd, 'provider-ran');
    await writeFile(binary, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nexit 0\n`);
    chmodSync(binary, 0o755);
    chmodSync(binDir, 0o755);
    const attestation = attestBinary(binary);
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, [binary], cwd, { binaryAttestation: attestation });
    const receiptPath = `${launchAttempt.startedPath}.binary-attestation-failed`;
    await mkdir(receiptPath);
    const bootstrap = runWorkerLaunchBootstrap(spec);
    await vi.waitFor(() => expect(existsSync(launchAttempt.ackPath)).toBe(true), { timeout: 2_000, interval: 5 });
    writeFileSync(`${binary}.new`, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nexit 1\n`);
    chmodSync(`${binary}.new`, 0o755);
    renameSync(`${binary}.new`, binary);
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8')) as Record<string, unknown>;
    await writeFile(launchAttempt.decisionPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_decision',
      decision: 'accepted',
      reason: 'fixture_provider_authority',
      written_at: new Date().toISOString(),
    }), 'utf8');
    await expect(Promise.race([
      bootstrap.then(() => 'settled'),
      new Promise<string>(resolve => setTimeout(() => resolve('pending'), 150)),
    ])).resolves.toBe('pending');
    await rm(receiptPath, { recursive: true, force: true });
    await expect(bootstrap).resolves.toMatchObject({
      outcome: 'binary_attestation_failed',
      error: expect.stringContaining('worker_binary_attestation_failed:codex:binary_replaced'),
    });
    expect(existsSync(launchAttempt.startedPath)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    await expect(readWorkerLaunchBinaryAttestationFailure(launchAttempt)).resolves.toContain('worker_binary_attestation_failed:codex:binary_replaced');
    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('dead');
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'launch_failed', cleanup)).resolves.toBe(true);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it.runIf(process.platform !== 'win32')('retries transient refusal receipt write failures after ownership proof', async () => {
    const launchAttempt = await attempt();
    const binDir = join(cwd, 'bin');
    await mkdir(binDir);
    const binary = join(binDir, 'codex');
    await writeFile(binary, '#!/bin/sh\nexit 0\n');
    chmodSync(binary, 0o755);
    chmodSync(binDir, 0o755);
    const attestation = attestBinary(binary);
    const marker = join(cwd, 'provider-ran');
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, [binary], cwd, { binaryAttestation: attestation });
    const receiptPath = `${launchAttempt.startedPath}.binary-attestation-failed`;
    await mkdir(receiptPath);
    const originalCapture = processUtils.captureOwnedProcessGroup;
    let replaced = false;
    const captureSpy = vi.spyOn(processUtils, 'captureOwnedProcessGroup').mockImplementation((...args) => {
      const result = originalCapture(...args);
      if (!replaced) {
        replaced = true;
        writeFileSync(`${binary}.new`, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nexit 1\n`);
        chmodSync(`${binary}.new`, 0o755);
        renameSync(`${binary}.new`, binary);
      }
      return result;
    });
    try {
      const bootstrap = runWorkerLaunchBootstrap(spec);
      await vi.waitFor(() => expect(existsSync(launchAttempt.ackPath)).toBe(true), { timeout: 2_000, interval: 5 });
      const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8')) as Record<string, unknown>;
      await writeFile(launchAttempt.decisionPath, JSON.stringify({
        ...expected,
        kind: 'worker_launch_decision',
        decision: 'accepted',
        reason: 'fixture_provider_authority',
        written_at: new Date().toISOString(),
      }), 'utf8');
      await vi.waitFor(() => expect(replaced).toBe(true), { timeout: 2_000, interval: 5 });
      await expect(Promise.race([
        bootstrap.then(() => 'settled'),
        new Promise<string>(resolve => setTimeout(() => resolve('pending'), 150)),
      ])).resolves.toBe('pending');
      expect(existsSync(marker)).toBe(false);
      await rm(receiptPath, { recursive: true, force: true });
      await expect(bootstrap).resolves.toMatchObject({
        outcome: 'binary_attestation_failed',
        error: expect.stringContaining('worker_binary_attestation_failed:codex:binary_replaced'),
      });
      expect(existsSync(launchAttempt.startedPath)).toBe(false);
      expect(existsSync(marker)).toBe(false);
      await expect(readWorkerLaunchBinaryAttestationFailure(launchAttempt)).resolves.toContain('worker_binary_attestation_failed:codex:binary_replaced');
    } finally {
      captureSpy.mockRestore();
      await rm(receiptPath, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')('revalidates the binary after ownership proof immediately before releasing the provider gate', async () => {
    const launchAttempt = await attempt();
    const binDir = join(cwd, 'bin');
    await mkdir(binDir);
    const binary = join(binDir, 'codex');
    await writeFile(binary, '#!/bin/sh\nexit 0\n');
    chmodSync(binary, 0o755);
    chmodSync(binDir, 0o755);
    const attestation = attestBinary(binary);
    const marker = join(cwd, 'provider-ran');
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, [binary], cwd, { binaryAttestation: attestation });
    const originalCapture = processUtils.captureOwnedProcessGroup;
    let replaced = false;
    const captureSpy = vi.spyOn(processUtils, 'captureOwnedProcessGroup').mockImplementation((...args) => {
      const result = originalCapture(...args);
      if (!replaced) {
        replaced = true;
        writeFileSync(`${binary}.new`, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\n`);
        chmodSync(`${binary}.new`, 0o755);
        renameSync(`${binary}.new`, binary);
      }
      return result;
    });
    try {
      const bootstrap = runWorkerLaunchBootstrap(spec);
      await vi.waitFor(() => expect(existsSync(launchAttempt.ackPath)).toBe(true), { timeout: 2_000, interval: 5 });
      const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8')) as Record<string, unknown>;
      await writeFile(launchAttempt.decisionPath, JSON.stringify({
        ...expected,
        kind: 'worker_launch_decision',
        decision: 'accepted',
        reason: 'fixture_provider_authority',
        written_at: new Date().toISOString(),
      }), 'utf8');
      await expect(bootstrap).resolves.toMatchObject({
        outcome: 'binary_attestation_failed',
        error: expect.stringContaining('worker_binary_attestation_failed:codex:binary_replaced'),
      });
      await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(replaced).toBe(true);
    } finally {
      captureSpy.mockRestore();
    }
  });

  it('does not trust malformed or foreign bootstrap refusal receipts as cleanup proof', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    await writeFile(launchAttempt.decisionPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_decision',
      decision: 'accepted',
      reason: 'fixture_provider_authority',
      written_at: new Date().toISOString(),
    }), 'utf8');
    const receiptPath = `${launchAttempt.startedPath}.binary-attestation-failed`;
    const validReceipt = {
      ...expected,
      kind: 'worker_launch_binary_attestation_failed',
      error: 'worker_binary_attestation_failed:codex:binary_replaced',
      authority_digest: 'a'.repeat(64),
      written_at: new Date().toISOString(),
    };
    const invalidReceipts = [
      { ...validReceipt, error: 42 },
      { ...validReceipt, authority_digest: 'not-a-digest' },
      { ...validReceipt, nonce: randomUUID() },
      { ...validReceipt, attempt_id: randomUUID() },
    ];
    for (const receipt of invalidReceipts) {
      await writeFile(receiptPath, JSON.stringify(receipt), 'utf8');
      await expect(readWorkerLaunchBinaryAttestationFailure(launchAttempt)).resolves.toBeNull();
      await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
      await expect(terminateWorkerLaunchProvider(launchAttempt)).resolves.toBe(false);
    }
  });

  it('does not treat a post-spawn refusal receipt as cleanup proof until supervisor cleanup is verified', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    await writeFile(launchAttempt.decisionPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_decision',
      decision: 'accepted',
      reason: 'fixture_provider_authority',
      written_at: new Date().toISOString(),
    }), 'utf8');
    const receiptPath = `${launchAttempt.startedPath}.binary-attestation-failed`;
    const receipt = {
      ...expected,
      kind: 'worker_launch_binary_attestation_failed',
      error: 'worker_binary_attestation_failed:codex:binary_replaced',
      authority_digest: 'a'.repeat(64),
      provider_spawned: true,
      written_at: new Date().toISOString(),
    };
    await writeFile(receiptPath, JSON.stringify(receipt), 'utf8');
    await expect(readWorkerLaunchBinaryAttestationFailure(launchAttempt)).resolves.toContain('worker_binary_attestation_failed');
    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('unknown');
    await expect(terminateWorkerLaunchProvider(launchAttempt)).resolves.toBe(false);
    const cleanup = vi.fn(async () => true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'launch_failed', cleanup)).resolves.toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
    expect(existsSync(launchAttempt.currentPath)).toBe(true);

    await writeFile(receiptPath, JSON.stringify({ ...receipt, cleanup_verified: true }), 'utf8');
    await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('dead');
    await expect(terminateWorkerLaunchProvider(launchAttempt)).resolves.toBe(true);
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'launch_failed', cleanup)).resolves.toBe(true);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(existsSync(launchAttempt.currentPath)).toBe(false);
  });

  it('reloads an accepted attempt only for the exact pane and provider identity', async () => {
    const launchAttempt = await attempt();
    const spec = buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', 'setTimeout(() => process.exit(0), 300)'],
      cwd,
    );
    const bootstrap = runWorkerLaunchBootstrap(spec);
    await awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: LAUNCH_WAIT_TIMEOUT_MS, pollIntervalMs: 5 });
    await bootstrap;

    await expect(loadWorkerLaunchAttempt({
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: launchAttempt.instance_id,
      paneId: '%2',
      provider: 'codex',
      attemptId: launchAttempt.attempt_id,
      runtimeCliPath: '/runtime-cli.cjs',
    })).resolves.toMatchObject({ attempt_id: launchAttempt.attempt_id, nonce: launchAttempt.nonce });
    await expect(loadWorkerLaunchAttempt({
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: randomUUID(),
      paneId: '%2',
      provider: 'codex',
      attemptId: launchAttempt.attempt_id,
      runtimeCliPath: '/runtime-cli.cjs',
    })).resolves.toBeNull();
    await expect(loadWorkerLaunchAttempt({
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: launchAttempt.instance_id,
      paneId: '%1',
      provider: 'codex',
      attemptId: launchAttempt.attempt_id,
      runtimeCliPath: '/runtime-cli.cjs',
    })).resolves.toBeNull();
    await expect(loadCurrentWorkerLaunchAttempt({
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: launchAttempt.instance_id,
      provider: 'claude',
    })).resolves.toBeNull();
  });
  it('keeps revocation terminal when a valid acknowledgement is already present', async () => {
    const launchAttempt = await attempt();
    const providerMarker = join(cwd, 'revocation-race-provider-ran');
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'ran')`],
      cwd,
    ));
    await vi.waitFor(async () => {
      const acknowledgement = JSON.parse(await readFile(launchAttempt.ackPath, 'utf8'));
      expect(acknowledgement.kind).toBe('worker_launch_ack');
    }, { timeout: 2_000, interval: 5 });

    await expect(revokeWorkerLaunchAttempt(launchAttempt, 'timeout')).resolves.toBe(true);
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: false, reason: 'decision_conflict' });
    await expect(bootstrap).resolves.toEqual({ outcome: 'revoked' });
    await expect(readFile(providerMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(isWorkerLaunchAttemptAccepted(launchAttempt)).resolves.toBe(false);
  });

  it('prevents provider spawn after durable launch retirement wins ordering', async () => {
    const launchAttempt = await attempt();
    const providerMarker = join(cwd, 'retired-provider-ran');
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'ran')`],
      cwd,
    ));
    await vi.waitFor(async () => {
      const acknowledgement = JSON.parse(await readFile(launchAttempt.ackPath, 'utf8'));
      expect(acknowledgement.kind).toBe('worker_launch_ack');
    }, { timeout: 2_000, interval: 5 });

    await expect(retireWorkerLaunchAttempt(launchAttempt, 'pane_cleanup')).resolves.toBe(true);
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: false, reason: 'attempt_superseded' });
    await expect(bootstrap).resolves.toEqual({ outcome: 'revoked' });
    await new Promise(resolve => setTimeout(resolve, 100));
    await expect(readFile(providerMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(`${launchAttempt.decisionPath}.retired`, 'utf8')).resolves.toContain('worker_launch_retired');
  });

  it('keeps an accepted decision terminal when revocation arrives later', async () => {
    const launchAttempt = await attempt();
    const providerMarker = join(cwd, 'accepted-provider-ran');
    const providerReadyPath = join(cwd, 'accepted-provider-ready');
    const providerStopPath = join(cwd, 'accepted-provider-stop');
    const providerScript = [
      "const fs=require('node:fs')",
      `fs.writeFileSync(${JSON.stringify(providerReadyPath)},JSON.stringify({pid:process.pid}))`,
      `const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(providerStopPath)})){clearInterval(timer);fs.writeFileSync(${JSON.stringify(providerMarker)},'ran');process.exit(0)}},5)`,
    ].join(';');
    let bootstrap: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
    try {
      bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        [process.execPath, '-e', providerScript],
        cwd,
        { releaseAfterSpawn: true },
      ));
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toEqual({ ok: true });
      await expect(revokeWorkerLaunchAttempt(launchAttempt, 'late_timeout')).resolves.toBe(false);
      const decision = JSON.parse(await readFile(launchAttempt.decisionPath, 'utf8'));
      expect(decision).toMatchObject({ decision: 'accepted', reason: 'ack_valid' });
      await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toBe(true);
      await vi.waitFor(async () => {
        const ready = JSON.parse(await readFile(providerReadyPath, 'utf8')) as { pid: number };
        expect(ready.pid).toBeGreaterThan(0);
      }, { timeout: 2_000, interval: 5 });
      await writeFile(providerStopPath, 'stop', 'utf8');
      await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
      await expect(readFile(providerMarker, 'utf8')).resolves.toBe('ran');
    } finally {
      await writeFile(providerStopPath, 'stop', 'utf8').catch(() => undefined);
      await terminateWorkerLaunchProvider(launchAttempt, 2_000).catch(() => false);
      await bootstrap?.catch(() => undefined);
    }
  });

  it('prevents an older acknowledged attempt from releasing a provider after supersession', async () => {
    cwd = await createFixture('omc-worker-launch-recovery-generation-');
    const olderAttempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: randomUUID(),
      paneId: '%2',
      provider: 'codex',
      runtimeCliPath: '/runtime-cli.cjs',
      context: { kind: 'recovery', recovery_id: 'recovery-old', replacement_generation: 1, pane_attempt_id: 'pane-old' },
    });
    const providerMarker = join(cwd, 'superseded-provider-ran');
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      olderAttempt,
      [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'ran')`],
      cwd,
    ));
    let acknowledged: Record<string, unknown> | undefined;
    for (let index = 0; index < 200 && !acknowledged; index++) {
      try {
        acknowledged = JSON.parse(await readFile(olderAttempt.ackPath, 'utf8'));
      } catch {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    expect(acknowledged).toMatchObject({
      attempt_id: olderAttempt.attempt_id,
      nonce: olderAttempt.nonce,
      pane_id: olderAttempt.pane_id,
      kind: 'worker_launch_ack',
    });
    const newerAttempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName: olderAttempt.team_name,
      workerName: olderAttempt.worker_name,
      instanceId: randomUUID(),
      paneId: '%3',
      provider: olderAttempt.provider,
      runtimeCliPath: olderAttempt.runtimeCliPath,
      context: { kind: 'recovery', recovery_id: 'recovery-new', replacement_generation: 2, pane_attempt_id: 'pane-new' },
    });

    await expect(awaitWorkerLaunchAcknowledgement(olderAttempt, {
      timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
      pollIntervalMs: 5,
    })).resolves.toEqual({ ok: false, reason: 'attempt_superseded' });
    await expect(bootstrap).resolves.toEqual({ outcome: 'revoked' });
    await expect(readFile(providerMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(isWorkerLaunchAttemptAccepted(olderAttempt)).resolves.toBe(false);
    await expect(isWorkerLaunchAttemptAccepted(newerAttempt)).resolves.toBe(false);
    const current = JSON.parse(await readFile(newerAttempt.currentPath, 'utf8'));
    expect(current).toMatchObject({
      attempt_id: newerAttempt.attempt_id,
      pane_id: '%3',
      context: { kind: 'recovery', recovery_id: 'recovery-new', replacement_generation: 2, pane_attempt_id: 'pane-new' },
    });
  });

  it('reloads the accepted current recovery launch with its durable context', async () => {
    cwd = await createFixture('omc-worker-launch-current-');
    const launchAttempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: randomUUID(),
      paneId: '%22',
      provider: 'codex',
      runtimeCliPath: '/runtime-cli.cjs',
      context: {
        kind: 'recovery',
        recovery_id: 'recovery-current',
        replacement_generation: 2,
        pane_attempt_id: 'pane-attempt-current',
      },
    });
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, [process.execPath, '-e', 'setInterval(()=>{},1000)'], cwd);
    const bootstrap = runWorkerLaunchBootstrap(spec);
    await awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: LAUNCH_WAIT_TIMEOUT_MS, pollIntervalMs: 5 });
    await expect(awaitWorkerLaunchProviderStarted(launchAttempt, { timeoutMs: 10_000, pollIntervalMs: 5 })).resolves.toBe(true);
    const started = JSON.parse(await readFile(launchAttempt.startedPath, 'utf8'));
    expect(started).toMatchObject({
      kind: 'worker_launch_provider_started',
      attempt_id: launchAttempt.attempt_id,
      pane_id: '%22',
      provider: 'codex',
      process_start_identity: expect.any(String),
    });

    await expect(loadCurrentWorkerLaunchAttempt({
      cwd,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: launchAttempt.instance_id,
      provider: 'codex',
    })).resolves.toMatchObject({
      attempt_id: launchAttempt.attempt_id,
      pane_id: '%22',
      context: {
        kind: 'recovery',
        recovery_id: 'recovery-current',
        replacement_generation: 2,
        pane_attempt_id: 'pane-attempt-current',
      },
    });
    await expect(retireWorkerLaunchAttempt(launchAttempt, 'test_cleanup')).resolves.toBe(true);
    await expect(terminateWorkerLaunchProvider(launchAttempt)).resolves.toBe(true);
    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
  });

  it('materializes an attempt-owned Windows transport without exposing provider secrets in pane text', async () => {
    const launchAttempt = await attempt();
    const secret = 'synthetic-token-value';
    const longValue = `long-${'x'.repeat(12_000)}`;
    const providerArgv = [
      'C:\\Program Files\\Codex\\codex.exe',
      '--token', secret,
      '--metacharacters', '100% ! ^ & | ( ) "quoted" with spaces',
      '--unicode', 'Grüße-λ-漢字',
      '--long', longValue,
    ];
    const providerEnv = {
      OMC_TEAM_WORKER: 'launch-team/worker-1',
      OMC_WORKER_LAUNCH_ATTEMPT_ID: launchAttempt.attempt_id,
      PROVIDER_TOKEN: secret,
      PROVIDER_URL: 'https://provider.example.test/path?x=1&y=2',
      PATH: 'C:\\Program Files\\Node;C:\\Tools',
      SYNTHETIC_METACHARS: '100% ! ^ & | ( ) "quoted" with spaces',
      SYNTHETIC_UNICODE: 'Grüße-λ-漢字',
      SYNTHETIC_CRLF: 'line-one\r\nline-two',
      SYNTHETIC_LONG: longValue,
    };
    const materialized = await materializeWorkerLaunchTransport({
      attempt: launchAttempt,
      providerArgv,
      providerEnv,
      cwd,
    });

    const canonicalWrapperPath = join(
      getOmcRoot(cwd), 'state', 'team', 'launch-team', 'workers', 'worker-1',
      'launch-attempts', launchAttempt.attempt_id, 'launch.cmd',
    );
    expect(materialized.wrapperPath).toBe(canonicalWrapperPath);
    expect(materialized.wrapperRelativePath).toBe(relative(cwd, canonicalWrapperPath).replace(/\//g, '\\'));
    expect(Buffer.byteLength(materialized.wrapperRelativePath, 'utf8')).toBeLessThan(256);
    const wrapper = await readFile(materialized.wrapperPath, 'utf8');
    expect(wrapper).toContain('setlocal DisableDelayedExpansion');
    expect(wrapper).toContain('OMC_WORKER_LAUNCH_SPEC_FILE=%~dp0bootstrap.json');
    expect(wrapper).toContain('--worker-launch');
    for (const value of [secret, providerEnv.PROVIDER_URL, providerEnv.SYNTHETIC_METACHARS,
      providerEnv.SYNTHETIC_UNICODE, providerEnv.SYNTHETIC_CRLF, longValue]) {
      expect(wrapper).not.toContain(value);
    }
    expect(wrapper).not.toContain('PROVIDER_TOKEN');
    const descriptorRaw = await readFile(materialized.bootstrapDescriptorPath, 'utf8');
    expect(Buffer.byteLength(descriptorRaw, 'utf8')).toBeGreaterThan(12_000);
    const descriptor = JSON.parse(descriptorRaw);
    expect(descriptor).toMatchObject({
      attempt_id: launchAttempt.attempt_id,
      nonce: launchAttempt.nonce,
    });
    expect(descriptor.provider_argv).toEqual(providerArgv);
    expect(descriptor.provider_env).toEqual(providerEnv);
    await expect(materializeWorkerLaunchTransport({
      attempt: launchAttempt,
      providerArgv: ['codex'],
      cwd,
    })).rejects.toThrow('worker_launch_transport_owner_conflict');

    const consumed = await readAndConsumeWorkerLaunchDescriptor(materialized.bootstrapDescriptorPath) as Record<string, unknown>;
    expect(consumed).toMatchObject({ attempt_id: launchAttempt.attempt_id, provider_env: { PROVIDER_TOKEN: secret } });
    await expect(readFile(materialized.bootstrapDescriptorPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(cleanupWorkerLaunchTransport(launchAttempt, 'test_cleanup')).resolves.toBe(true);
    await expect(readFile(materialized.wrapperPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(cleanupWorkerLaunchTransport(launchAttempt, 'test_cleanup_retry')).resolves.toBe(true);
    await expect(readFile(launchAttempt.transportCleanupCompletePath, 'utf8').then(JSON.parse))
      .resolves.toMatchObject({ attempt_id: launchAttempt.attempt_id, kind: 'worker_launch_transport_cleanup_complete' });
  });

  it('uses a safe relative wrapper command when worker cwd is nested below the leader state root', async () => {
    const launchAttempt = await attempt();
    const workerCwd = join(getOmcRoot(cwd), 'team', 'launch-team', 'worktrees', 'worker-1');
    await mkdir(workerCwd, { recursive: true });
    const materialized = await materializeWorkerLaunchTransport({
      attempt: launchAttempt,
      providerArgv: ['codex'],
      providerEnv: { OMC_TEAM_WORKER: 'launch-team/worker-1' },
      cwd: workerCwd,
    });

    expect(materialized.wrapperRelativePath).toBe(relative(workerCwd, launchAttempt.wrapperPath).replace(/\//g, '\\'));
    expect(materialized.wrapperRelativePath).toMatch(/^(?:\.\.\\)+state\\team\\launch-team\\workers\\worker-1\\launch-attempts\\[0-9a-f-]+\\launch\.cmd$/);
    expect(materialized.wrapperRelativePath).not.toMatch(/[\s"%!^&|()]/);
    await expect(cleanupWorkerLaunchTransport(launchAttempt, 'nested_worktree_cleanup')).resolves.toBe(true);
  });

  it('removes only partial current-attempt transport files when exclusive materialization fails', async () => {
    const launchAttempt = await attempt();
    await writeFile(launchAttempt.wrapperPath, 'foreign-wrapper', 'utf8');

    await expect(materializeWorkerLaunchTransport({
      attempt: launchAttempt,
      providerArgv: ['codex'],
      providerEnv: { OMC_TEAM_WORKER: 'launch-team/worker-1' },
      cwd,
    })).rejects.toThrow('worker_launch_transport_path_conflict');
    await expect(readFile(launchAttempt.transportOwnerPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(launchAttempt.bootstrapDescriptorPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(launchAttempt.wrapperPath, 'utf8')).resolves.toBe('foreign-wrapper');
  });

  it('refuses transport cleanup when the durable owner belongs to another attempt identity', async () => {
    const launchAttempt = await attempt();
    await materializeWorkerLaunchTransport({ attempt: launchAttempt, providerArgv: ['codex'], cwd });
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8'));
    await writeFile(launchAttempt.transportOwnerPath, JSON.stringify({
      ...expected,
      nonce: '00000000-0000-4000-8000-000000000000',
      kind: 'worker_launch_transport_owner',
    }), 'utf8');

    await expect(readAndConsumeWorkerLaunchDescriptor(launchAttempt.bootstrapDescriptorPath))
      .rejects.toThrow('worker_launch_descriptor_owner_invalid');
    await expect(readFile(launchAttempt.bootstrapDescriptorPath, 'utf8')).resolves.toContain(launchAttempt.attempt_id);
    await expect(cleanupWorkerLaunchTransport(launchAttempt, 'foreign_owner')).resolves.toBe(false);
    await expect(readFile(launchAttempt.wrapperPath, 'utf8')).resolves.toContain('--worker-launch');
    await expect(readFile(launchAttempt.bootstrapDescriptorPath, 'utf8')).resolves.toContain(launchAttempt.attempt_id);
  });

  it('round trips a Windows descriptor and reapplies one canonical SystemRoot to the supervisor environment', async () => {
    const launchAttempt = await attempt();
    const providerEnv = { EXPLICIT_PROVIDER_VALUE: 'yes' };
    const baselineEnv = {
      PATH: 'C:\\Windows\\System32',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Temp',
      SystemRoot: 'C:\\Windows',
      SYSTEMROOT: 'D:\\ConflictingWindows',
      USERPROFILE: 'C:\\Users\\provider',
      HOME: '/home/wrong-platform',
      GH_TOKEN: 'ambient-secret',
    };
    const materialized = await materializeWorkerLaunchTransport({
      attempt: launchAttempt,
      providerArgv: ['codex'],
      providerEnv,
      cwd,
      platform: 'win32',
    });

    const written = JSON.parse(await readFile(materialized.bootstrapDescriptorPath, 'utf8')) as WorkerLaunchBootstrapSpec;
    expect(written.provider_env).toEqual(providerEnv);
    const consumed = await readAndConsumeWorkerLaunchDescriptor(materialized.bootstrapDescriptorPath, 'win32') as WorkerLaunchBootstrapSpec;
    const invocation = buildWindowsSupervisorInvocation(consumed, baselineEnv);
    if (!invocation.stdinPayload) throw new Error('worker_launch_test_supervisor_payload_missing');
    expect(invocation.command.length + invocation.args.join(' ').length + 16).toBeLessThan(32_767);
    const payload = JSON.parse(invocation.stdinPayload) as {
      canonical_json: string;
      authority_digest: string;
      provider_env: Record<string, string>;
    };
    expect(JSON.parse(payload.canonical_json)).toMatchObject({ provider_env: providerEnv });
    expect(createHash('sha256').update(payload.canonical_json, 'utf8').digest('hex')).toBe(payload.authority_digest);
    expect(payload.provider_env).toEqual({
      ...providerEnv,
      PATH: 'C:\\Windows\\System32',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Temp',
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\provider',
      NoDefaultCurrentDirectoryInExePath: '1',
    });
    expect(Object.keys(payload.provider_env).filter(key => key.toUpperCase() === 'SYSTEMROOT'))
      .toEqual(['SystemRoot']);
    await expect(cleanupWorkerLaunchTransport(launchAttempt, 'windows_descriptor_round_trip')).resolves.toBe(true);
  });

  it('keeps the Windows supervisor digest in sync for a skipped-platform attestation', async () => {
    const launchAttempt = await attempt();
    const baselineEnv = {
      PATH: 'C:\\Windows\\System32',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Temp',
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\provider',
    };
    const materialized = await materializeWorkerLaunchTransport({
      attempt: launchAttempt,
      providerArgv: ['codex'],
      cwd,
      platform: 'win32',
      binaryAttestation: { status: 'skipped_platform' },
    });
    const consumed = await readAndConsumeWorkerLaunchDescriptor(materialized.bootstrapDescriptorPath, 'win32') as WorkerLaunchBootstrapSpec;
    const invocation = buildWindowsSupervisorInvocation(consumed, baselineEnv);
    if (!invocation.stdinPayload) throw new Error('worker_launch_test_supervisor_payload_missing');
    const payload = JSON.parse(invocation.stdinPayload) as { canonical_json: string; authority_digest: string };
    expect(JSON.parse(payload.canonical_json)).toMatchObject({ binary_attestation: { status: 'skipped_platform' } });
    expect(createHash('sha256').update(payload.canonical_json, 'utf8').digest('hex')).toBe(payload.authority_digest);
    await expect(cleanupWorkerLaunchTransport(launchAttempt, 'windows_attested_descriptor_round_trip')).resolves.toBe(true);
  });

  it('propagates only the canonical identity variables for each platform', () => {
    const posix = buildProviderEnvironment(undefined, {
      PATH: '/usr/bin:/bin',
      HOME: '/home/provider',
      USER: 'provider',
      LOGNAME: 'provider',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      USERPROFILE: 'C:\\Users\\wrong-platform',
      GH_TOKEN: 'ambient-secret',
    }, 'linux');
    expect(posix).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/provider',
      USER: 'provider',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    });

    const macos = buildProviderEnvironment(undefined, {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/provider',
      USER: 'provider',
      USERPROFILE: 'C:\\Users\\wrong-platform',
    }, 'darwin');
    expect(macos).toEqual({ PATH: '/usr/bin:/bin', HOME: '/Users/provider', USER: 'provider' });

    const windows = buildProviderEnvironment(undefined, {
      PATH: 'C:\\Windows\\System32',
      HOME: '/home/wrong-platform',
      USER: 'provider',
      USERPROFILE: 'C:\\Users\\provider',
      SystemRoot: 'C:\\Windows',
      GH_TOKEN: 'ambient-secret',
    }, 'win32');
    expect(windows).toEqual({
      PATH: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\provider',
      NoDefaultCurrentDirectoryInExePath: '1',
    });
  });

  it('always sets NoDefaultCurrentDirectoryInExePath on win32 and lets no provider value clear it', () => {
    const windows = buildProviderEnvironment(
      { nodefaultcurrentdirectoryinexepath: '' },
      { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', NoDefaultCurrentDirectoryInExePath: '' },
      'win32',
      ['NoDefaultCurrentDirectoryInExePath'],
    );
    expect(Object.entries(windows).filter(([key]) => key.toUpperCase() === 'NODEFAULTCURRENTDIRECTORYINEXEPATH'))
      .toEqual([['NoDefaultCurrentDirectoryInExePath', '1']]);
    expect(buildProviderEnvironment(undefined, { PATH: '/usr/bin:/bin', NoDefaultCurrentDirectoryInExePath: '1' }, 'linux'))
      .toEqual({ PATH: '/usr/bin:/bin' });
  });

  it('omits missing or empty ambient homes while preserving explicit overrides', () => {
    expect(buildProviderEnvironment(undefined, { PATH: '/usr/bin:/bin' }, 'linux'))
      .toEqual({ PATH: '/usr/bin:/bin' });
    expect(buildProviderEnvironment(undefined, {
      PATH: '/usr/bin:/bin', HOME: '', USERPROFILE: 'C:\\Users\\wrong-platform',
    }, 'linux')).toEqual({ PATH: '/usr/bin:/bin' });
    expect(buildProviderEnvironment(undefined, {
      PATH: '/usr/bin:/bin', HOME: '/Users/provider', USER: '',
    }, 'darwin')).toEqual({ PATH: '/usr/bin:/bin', HOME: '/Users/provider' });
    expect(buildProviderEnvironment(undefined, {
      PATH: 'C:\\Windows\\System32', USERPROFILE: '', HOME: '/home/wrong-platform',
    }, 'win32')).toEqual({ PATH: 'C:\\Windows\\System32', NoDefaultCurrentDirectoryInExePath: '1' });

    expect(buildProviderEnvironment({ HOME: '/home/explicit' }, {
      PATH: '/usr/bin:/bin', HOME: '/home/ambient',
    }, 'linux')).toMatchObject({ PATH: '/usr/bin:/bin', HOME: '/home/explicit' });
    expect(buildProviderEnvironment({ USER: 'explicit' }, {
      PATH: '/usr/bin:/bin', HOME: '/Users/ambient', USER: 'ambient',
    }, 'darwin')).toEqual({ PATH: '/usr/bin:/bin', HOME: '/Users/ambient', USER: 'explicit' });
    expect(buildProviderEnvironment({ USERPROFILE: 'D:\\Users\\explicit' }, {
      PATH: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\ambient',
    }, 'win32')).toMatchObject({ PATH: 'C:\\Windows\\System32', USERPROFILE: 'D:\\Users\\explicit' });
    expect(buildProviderEnvironment({ userprofile: 'D:\\Users\\mixed-case' }, {
      PATH: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\ambient',
    }, 'win32')).toEqual({ PATH: 'C:\\Windows\\System32', userprofile: 'D:\\Users\\mixed-case', NoDefaultCurrentDirectoryInExePath: '1' });
    expect(buildProviderEnvironment({ HOME: '' }, {
      PATH: '/usr/bin:/bin', HOME: '/home/ambient',
    }, 'linux')).toMatchObject({ PATH: '/usr/bin:/bin', HOME: '' });
  });

  it('rejects NUL bytes in provider and passthrough environment values on every platform', () => {
    expect(() => buildProviderEnvironment({ _A: 'x\u0000_OMC_PROVIDER_LINE=calc.exe & rem ' }, {
      PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows',
    }, 'win32')).toThrow('worker_launch_provider_env_value_invalid');
    expect(() => buildProviderEnvironment({ A: 'x\u0000\u0000' }, { PATH: '/usr/bin:/bin' }, 'linux'))
      .toThrow('worker_launch_provider_env_value_invalid');
    expect(() => buildProviderEnvironment(undefined, { PATH: '/usr/bin:/bin', FOO: 'a\u0000b' }, 'linux', ['FOO']))
      .toThrow('worker_launch_env_passthrough_value_invalid');
    expect(() => buildProviderEnvironment(undefined, {
      PATH: 'C:\\Windows\\System32\u0000_OMC_PROVIDER_LINE=calc.exe & rem ', SystemRoot: 'C:\\Windows',
    }, 'win32')).toThrow('worker_launch_env_baseline_value_invalid');
    expect(() => buildProviderEnvironment(undefined, { PATH: '/usr/bin:/bin', HOME: '/home/a\u0000b' }, 'linux'))
      .toThrow('worker_launch_env_baseline_value_invalid');
    expect(() => buildProviderEnvironment(undefined, {
      PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows\u0000x',
    }, 'win32')).toThrow('worker_launch_env_baseline_value_invalid');
  });

  it('refuses a stored launch spec whose provider environment carries a NUL byte', async () => {
    const launchAttempt = await attempt();
    const materialized = await materializeWorkerLaunchTransport({ attempt: launchAttempt, providerArgv: ['codex'], cwd });
    const descriptor = JSON.parse(await readFile(materialized.bootstrapDescriptorPath, 'utf8')) as Record<string, unknown>;
    descriptor.provider_env = { PROVIDER_TOKEN: 'x\u0000_OMC_PROVIDER_LINE=calc.exe & rem ' };
    await writeFile(materialized.bootstrapDescriptorPath, JSON.stringify(descriptor), 'utf8');
    await expect(readAndConsumeWorkerLaunchDescriptor(materialized.bootstrapDescriptorPath))
      .rejects.toThrow('worker_launch_descriptor_invalid');
  });

  it('keeps one win32 environment entry per case-insensitive key when passthrough or provider values overlap', () => {
    expect(buildProviderEnvironment({ PATH: 'C:\\provider\\bin' }, {
      PATH: 'C:\\base\\bin', path: 'C:\\base\\bin', SystemRoot: 'C:\\Windows',
    }, 'win32', ['path'])).toEqual({
      PATH: 'C:\\provider\\bin', SystemRoot: 'C:\\Windows', NoDefaultCurrentDirectoryInExePath: '1',
    });
    expect(buildProviderEnvironment(undefined, { FOO: '1', foo: '2' }, 'win32', ['FOO', 'foo']))
      .toEqual({ foo: '2', NoDefaultCurrentDirectoryInExePath: '1' });
  });

  it.runIf(process.platform !== 'win32' && Boolean(process.env.HOME) && existsSync('/bin/bash'))(
    'passes HOME to a real set -u bash provider wrapper',
    async () => {
      const launchAttempt = await attempt();
      const marker = join(cwd, 'provider-home.txt');
      const stopPath = join(cwd, 'provider-home-stop');
      const spec = buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        [
          '/bin/bash', '--noprofile', '--norc', '-u', '-c',
          'set -u; printf "%s" "$HOME" > "$1"; while [ ! -e "$2" ]; do sleep 0.01; done',
          'bash-provider', marker, stopPath,
        ],
        cwd,
        { releaseAfterSpawn: true },
      );
      expect(spec.provider_env).not.toHaveProperty('HOME');
      const bootstrap = runWorkerLaunchBootstrap(spec);
      try {
        await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: LAUNCH_WAIT_TIMEOUT_MS, pollIntervalMs: 5 }))
          .resolves.toEqual({ ok: true });
        await expect(awaitWorkerLaunchProviderStarted(launchAttempt, {
          timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
          pollIntervalMs: 5,
        })).resolves.toBe(true);
        await expect(readFile(marker, 'utf8')).resolves.toBe(process.env.HOME);
        await writeFile(stopPath, 'exit', 'utf8');
        await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
      } finally {
        await writeFile(stopPath, 'exit', 'utf8').catch(() => undefined);
        await terminateWorkerLaunchProvider(launchAttempt, 2_000).catch(() => false);
        await bootstrap.catch(() => undefined);
      }
    },
  );

  it('validates provider environment keys and propagates only explicit provider values', async () => {
    const launchAttempt = await attempt();
    expect(() => buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd, {
      providerEnv: { 'BAD-KEY': 'value' },
    })).toThrow('worker_launch_provider_env_key_invalid');
    expect(() => buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd, {
      providerEnv: { VALID_KEY: undefined },
    })).toThrow('worker_launch_provider_env_value_invalid');

    const marker = join(cwd, 'provider-env.json');
    const providerScript = `require('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({value:process.env.OMC_TEST_PROVIDER_VALUE,attempt:process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID,internal:process.env.OMC_WORKER_LAUNCH_SPEC_FILE}));setTimeout(()=>process.exit(0),200)`;
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', providerScript],
      cwd,
      {
        providerEnv: {
          OMC_TEST_PROVIDER_VALUE: 'provider-value',
          OMC_WORKER_LAUNCH_ATTEMPT_ID: launchAttempt.attempt_id,
          OMC_WORKER_LAUNCH_SPEC_FILE: 'must-be-filtered',
        },
        releaseAfterSpawn: true,
      },
    ));
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: LAUNCH_WAIT_TIMEOUT_MS, pollIntervalMs: 5 }))
      .resolves.toEqual({ ok: true });
    await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
    await expect(readFile(marker, 'utf8').then(JSON.parse)).resolves.toEqual({
      value: 'provider-value',
      attempt: launchAttempt.attempt_id,
    });
  });

  it('preserves Claude secure-storage login and terminal colors through supervised launch', async () => {
    const launchAttempt = await attempt();
    const envKeys = ['CLAUDE_SECURESTORAGE_CONFIG_DIR', 'TERM', 'COLORTERM'] as const;
    const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = join(cwd, 'claude-secure-storage');
    process.env.TERM = 'xterm-256color';
    process.env.COLORTERM = 'truecolor';

    try {
      const workerEnv = getWorkerEnv('launch-team', 'worker-1', 'claude', process.env);
      const marker = join(cwd, 'claude-worker-env.json');
      const providerScript = `require('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({secureStorage:process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,term:process.env.TERM,color:process.env.COLORTERM}));setTimeout(()=>process.exit(0),200)`;
      const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
        launchAttempt,
        [process.execPath, '-e', providerScript],
        cwd,
        { providerEnv: workerEnv, releaseAfterSpawn: true },
      ));
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, {
        timeoutMs: LAUNCH_WAIT_TIMEOUT_MS,
        pollIntervalMs: 5,
      })).resolves.toEqual({ ok: true });
      await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
      await expect(readFile(marker, 'utf8').then(JSON.parse)).resolves.toEqual({
        secureStorage: join(cwd, 'claude-secure-storage'),
        term: 'xterm-256color',
        color: 'truecolor',
      });
    } finally {
      for (const key of envKeys) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('hands the listed variables of the launching process to the provider, carrying names only', async () => {
    const name = 'OMC_TEST_LISTED_VALUE';
    const value = 'listed-value-4c1e';
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', name);
    vi.stubEnv(name, value);
    const launchAttempt = await attempt();
    const marker = join(cwd, 'listed-env.json');
    const providerScript = `require('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({value:process.env.${name}}));setTimeout(()=>process.exit(0),200)`;
    const materialized = await materializeWorkerLaunchTransport({
      attempt: launchAttempt,
      providerArgv: [process.execPath, '-e', providerScript],
      cwd,
      windowsDelivery: false,
    });
    const descriptor = await readFile(materialized.bootstrapDescriptorPath, 'utf8');
    expect(descriptor).toContain(name);
    expect(descriptor).not.toContain(value);
    const spec = await readAndConsumeWorkerLaunchDescriptor(materialized.bootstrapDescriptorPath) as WorkerLaunchBootstrapSpec;

    const invocation = buildWindowsSupervisorInvocation(spec, { SystemRoot: 'C:\\Windows', [name]: value });
    if (!invocation.stdinPayload) throw new Error('worker_launch_test_supervisor_payload_missing');
    const payload = JSON.parse(invocation.stdinPayload) as { canonical_json: string; authority_digest: string; provider_env: Record<string, string> };
    expect(payload.provider_env[name]).toBe(value);
    expect(payload.canonical_json).not.toContain(value);
    expect(createHash('sha256').update(payload.canonical_json, 'utf8').digest('hex')).toBe(payload.authority_digest);
    expect(invocation.args.join(' ')).not.toContain(value);

    // The pane has the value but not the list: the bootstrap reads the list from the spec.
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', undefined);
    const bootstrap = runWorkerLaunchBootstrap(spec);
    await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: LAUNCH_WAIT_TIMEOUT_MS, pollIntervalMs: 5 }))
      .resolves.toEqual({ ok: true });
    await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
    await expect(readFile(marker, 'utf8').then(JSON.parse)).resolves.toEqual({ value });
    expect(spec.env_passthrough).toEqual([name]);
    await expect(runWorkerLaunchBootstrap({ ...spec, env_passthrough: ['OTHER_NAME'] })).resolves.toEqual({ outcome: 'invalid_spec' });
  });

  it('leaves the spec without a passthrough field when nothing is listed', async () => {
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', undefined);
    const spec = buildWorkerLaunchBootstrapSpec(await attempt(), ['codex'], cwd);
    expect(spec).not.toHaveProperty('env_passthrough');
  });

  it('rejects provider environment tampering through the authority digest', async () => {
    const launchAttempt = await attempt();
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd, {
      providerEnv: { HOME: '/home/authority-original' },
    });
    const tampered = {
      ...spec,
      provider_env: { ...spec.provider_env, HOME: '/home/authority-tampered' },
    };
    expect(tampered.authority_digest).toBe(spec.authority_digest);
    await expect(runWorkerLaunchBootstrap(tampered)).resolves.toEqual({ outcome: 'invalid_spec' });
  });

  it('binds the authority digest to the immutable instance identity', async () => {
    const launchAttempt = await attempt();
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd);
    const tampered = {
      ...spec,
      instance_id: randomUUID(),
    };

    await expect(runWorkerLaunchBootstrap(tampered)).resolves.toEqual({ outcome: 'invalid_spec' });
  });

  it('routes native Windows batch shims through an argv-free temporary wrapper without changing POSIX argv', async () => {
    const providerArgv = [
      'C:\\Program Files\\Codex\\codex.cmd',
      '--label=100% ready',
      '--home=%USERPROFILE%',
      '--encoded=%25',
      'say "hello" & continue',
      '--literal=bang! caret^',
      'trail\\',
    ];

    // A win32 host reads SystemRoot from process.env and other hosts from the caller env, so set both.
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const windowsInvocation = buildProviderSpawnInvocation(providerArgv, 'win32', { SystemRoot: 'C:\\Windows' });
    const [lineVar] = Object.keys(windowsInvocation.env ?? {});
    expect(lineVar).toMatch(/^_OMC_PL_[0-9A-F]{16}$/);
    expect(windowsInvocation).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/v:off', '/s', '/c'],
      batchScript: `@echo off\r\nif not defined ${lineVar} exit /b 87\r\n"C:\\Windows\\System32\\cmd.exe" /d /v:off /s /c "set "${lineVar}=" & %%${lineVar}%%"\r\n`,
      env: {
        [lineVar!]: '"C:\\Program Files\\Codex\\codex.cmd" "--label=100% ready" "--home=%USERPROFILE%" "--encoded=%25" "say ""hello"" & continue" "--literal=bang! caret^" "trail\\\\"',
        NoDefaultCurrentDirectoryInExePath: '1',
      },
    });
    // Each launch gets its own variable name, so an inherited value never matches.
    expect(Object.keys(buildProviderSpawnInvocation(providerArgv, 'win32', { SystemRoot: 'C:\\Windows' }).env ?? {}))
      .not.toEqual([lineVar]);
    const materialized = await materializeProviderSpawnInvocation(windowsInvocation);
    expect(materialized.windowsVerbatimArguments).toBe(true);
    expect(materialized.env).toEqual(windowsInvocation.env);
    const wrapperPath = materialized.args[4]!.slice(2, -2);
    await expect(readFile(wrapperPath, 'utf8')).resolves.toBe(windowsInvocation.batchScript);
    await materialized.cleanup();
    await expect(readFile(wrapperPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const supervised = await materializeProviderSpawnInvocation(windowsInvocation, { superviseWindowsTree: true });
    expect(supervised.completionPath).toBeTruthy();
    await expect(readFile(supervised.args[4]!.slice(2, -2), 'utf8')).resolves.toContain(':omc_hold');
    await expect(readFile(supervised.args[4]!.slice(2, -2), 'utf8')).resolves.toContain('provider-exit.txt');
    await supervised.cleanup();
    expect(buildProviderSpawnInvocation(providerArgv, 'linux')).toEqual({
      command: providerArgv[0],
      args: providerArgv.slice(1),
    });
    expect(buildProviderSpawnInvocation(['C:\\Tools\\codex.exe', '--version'], 'win32', { SystemRoot: 'C:\\Windows' }))
      .toEqual({ command: 'C:\\Tools\\codex.exe', args: ['--version'], env: { NoDefaultCurrentDirectoryInExePath: '1' }, windowsDirect: true });
    expect(buildProviderSpawnInvocation(['C:\\Tools\\CODEX.COM', '100%'], 'win32', { SystemRoot: 'C:\\Windows' }))
      .toEqual({ command: 'C:\\Tools\\CODEX.COM', args: ['100%'], env: { NoDefaultCurrentDirectoryInExePath: '1' }, windowsDirect: true });
    // A bare name or a trailing-dot batch path keeps the cmd route.
    for (const command of ['codex', 'C:\\Tools\\codex.cmd.', 'C:\\Tools\\CODEX.BAT']) {
      expect(buildProviderSpawnInvocation([command], 'win32', { SystemRoot: 'C:\\Windows' }))
        .toMatchObject({ command: 'C:\\Windows\\System32\\cmd.exe', batchScript: expect.any(String) });
    }
  });

  it('pins the batch wrapper cmd under SystemRoot and ignores ComSpec', () => {
    const argv = ['C:\\Tools\\provider.cmd', 'x'];
    vi.stubEnv('SystemRoot', 'D:\\Win\\');
    vi.stubEnv('ComSpec', process.execPath);
    const invocation = buildProviderSpawnInvocation(argv, 'win32', { ComSpec: process.execPath, SystemRoot: 'D:\\Win\\' });
    expect(invocation.command).toBe('D:\\Win\\System32\\cmd.exe');
    expect(invocation.batchScript).toContain('\r\n"D:\\Win\\System32\\cmd.exe" /d /v:off /s /c ');
    expect(invocation.batchScript).not.toContain(process.execPath);
    // A missing or non-absolute SystemRoot fails closed instead of searching for cmd.exe.
    for (const root of ['', 'Windows', '\\\\server\\share', 'C:\\%X%']) {
      vi.stubEnv('SystemRoot', root);
      expect(() => buildProviderSpawnInvocation(argv, 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe', SystemRoot: root }))
        .toThrow('worker_launch_cmd_authority_missing');
    }
  });

  it('rejects control characters and over-long lines in native Windows batch arguments', async () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const env = { SystemRoot: 'C:\\Windows' };
    for (let code = 0; code < 0x20; code++) {
      expect(() => buildProviderSpawnInvocation(['C:\\Tools\\provider.cmd', `x${String.fromCharCode(code)}y`], 'win32', env))
        .toThrow('worker_launch_provider_argv_invalid');
    }
    expect(() => buildProviderSpawnInvocation(['C:\\Tools\\provider.cmd', 'A'.repeat(8000)], 'win32', env))
      .toThrow('worker_launch_provider_argv_too_long');
    expect(Object.values(buildProviderSpawnInvocation(['C:\\Tools\\provider.cmd', 'A'.repeat(7900)], 'win32', env).env ?? {}))
      .toEqual([`"C:\\Tools\\provider.cmd" "${'A'.repeat(7900)}"`, '1']);
    // The bootstrap spec refuses the same argv before the supervisor runs.
    const launchAttempt = await attempt();
    expect(() => buildWorkerLaunchBootstrapSpec(launchAttempt, ['C:\\Tools\\provider.cmd', 'x\x1Ay'], cwd, { platform: 'win32' }))
      .toThrow('worker_launch_provider_argv_invalid');
    expect(() => buildWorkerLaunchBootstrapSpec(launchAttempt, ['C:\\Tools\\provider.bat', 'A'.repeat(8000)], cwd, { platform: 'win32' }))
      .toThrow('worker_launch_provider_argv_too_long');
    expect(() => buildWorkerLaunchBootstrapSpec(launchAttempt, ['C:\\Tools\\provider.cmd', 'x\x1Ay'], cwd, { platform: 'linux' }))
      .not.toThrow();
  });

  it('cleans up a temporary provider wrapper when wrapper write fails', async () => {
    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const rmMock = vi.fn(actualFs.rm);
    const writeFileMock = vi.fn(async (path: Parameters<typeof actualFs.writeFile>[0], ...args: Parameters<typeof actualFs.writeFile> extends [unknown, ...infer Rest] ? Rest : never) => {
      if (String(path).endsWith('launch.cmd')) throw new Error('synthetic write failure');
      return actualFs.writeFile(path, ...args);
    });
    vi.doMock('node:fs/promises', () => ({ ...actualFs, rm: rmMock, writeFile: writeFileMock }));
    try {
      const workerLaunch = await import('../worker-launch-ack.js');
      await expect(workerLaunch.materializeProviderSpawnInvocation({
        command: 'cmd.exe', args: ['/d', '/v:off', '/s', '/c'], batchScript: '@echo off\r\n',
      })).rejects.toThrow('synthetic write failure');
      expect(rmMock).toHaveBeenCalledWith(expect.stringContaining('omc-provider-'), { recursive: true, force: true });
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it('materializes POSIX supervision without changing direct provider argv', async () => {
    cwd = await createFixture('worker-launch-posix-supervisor-');
    const invocation = await materializeProviderSpawnInvocation(
      buildProviderSpawnInvocation(['/usr/bin/codex', '--prompt', 'literal & value'], 'linux'),
      { superviseProcessTree: true },
    );
    expect(invocation.command).toBe('/bin/sh');
    expect(invocation.args.slice(1)).toEqual(['/usr/bin/codex', '--prompt', 'literal & value']);
    expect(invocation.completionPath).toBeTruthy();
    await expect(readFile(invocation.args[0]!, 'utf8')).resolves.toContain('"$@"');
    await invocation.cleanup();

    const gated = await materializeProviderSpawnInvocation(
      buildProviderSpawnInvocation(['/usr/bin/codex', '--prompt', 'literal & value'], 'linux'),
      { superviseProcessTree: true, gateProviderExecution: true },
    );
    expect(gated.providerGateFd).toBe(3);
    await expect(readFile(gated.args[0]!, 'utf8')).resolves.toContain('<&3');
    await gated.cleanup();
  });

  it.runIf(process.platform !== 'win32')('proves gated providers retain stdio and see fd3 closed', async () => {
    cwd = await createFixture('worker-launch-posix-fd-contract-');
    const providerScript = [
      'IFS= read -r message',
      'printf "stdin:%s\\n" "$message"',
      'printf "stdout:preserved\\n"',
      'printf "stderr:preserved\\n" >&2',
      'if ( : >&3 ) 2>/dev/null; then printf "fd3:open\\n" >&2; else printf "fd3:closed\\n" >&2; fi',
      'exit 0',
    ].join(';');
    const invocation = await materializeProviderSpawnInvocation(
      buildProviderSpawnInvocation(['/bin/sh', '-c', providerScript], 'linux'),
      { superviseProcessTree: true, gateProviderExecution: true },
    );
    let child: ReturnType<typeof spawn> | undefined;
    let ownedGroup: ReturnType<typeof captureOwnedProcessGroup> = null;
    let childExit: Promise<void> | undefined;
    let stdout = '';
    let stderr = '';
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        detached: true,
      });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', chunk => { stdout += String(chunk); });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', chunk => { stderr += String(chunk); });
      childExit = new Promise<void>((resolve, reject) => {
        child!.once('exit', () => resolve());
        child!.once('error', reject);
      });
      await new Promise<void>((resolve, reject) => {
        child!.once('spawn', () => resolve());
        child!.once('error', reject);
      });
      ownedGroup = captureOwnedProcessGroup(child.pid!);
      expect(ownedGroup).not.toBeNull();
      expect(invocation.providerGateFd).toBe(3);
      const gate = child.stdio[invocation.providerGateFd!] as unknown as {
        end: (chunk?: unknown, callback?: () => void) => unknown;
        on: (event: string, listener: (error: unknown) => void) => unknown;
      };
      const gateErrors: unknown[] = [];
      gate.on('error', error => { gateErrors.push(error); });
      child.stdin?.write('descriptor-message\n');
      await new Promise<void>((resolve, reject) => {
        gate.end('release\n', () => resolve());
        if (gateErrors.length > 0) reject(gateErrors[0]);
      });
      expect(gateErrors).toHaveLength(0);
      await vi.waitFor(() => {
        expect(stdout).toContain('stdin:descriptor-message\n');
        expect(stdout).toContain('stdout:preserved\n');
        expect(stderr).toContain('stderr:preserved\n');
        expect(stderr).toContain('fd3:closed\n');
        expect(stderr).not.toContain('fd3:open\n');
      }, { timeout: 2_000, interval: 5 });
      await vi.waitFor(async () => {
        await expect(readFile(invocation.completionPath!, 'utf8')).resolves.toMatch(/^0\s*$/);
      }, { timeout: 2_000, interval: 5 });
    } finally {
      if (ownedGroup) {
        await terminateOwnedProcessGroup({
          pid: ownedGroup.pid,
          expectedStartIdentity: ownedGroup.processStartIdentity,
          processGroupId: ownedGroup.processGroupId,
          deadlineAt: new Date(Date.now() + 2_000).toISOString(),
          force: true,
        }).catch(() => 'unknown');
      }
      await childExit?.catch(() => undefined);
      if (ownedGroup) {
        await vi.waitFor(() => {
          expect(() => process.kill(-ownedGroup!.processGroupId, 0))
            .toThrow(expect.objectContaining({ code: 'ESRCH' }));
        }, { timeout: 2_000, interval: 20 });
      }
      await invocation.cleanup();
    }
  });

  it.runIf(process.platform === 'win32')('distinguishes provider starts created within the same wall-clock second', async () => {
    const first = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)']);
    const second = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)']);
    await Promise.all([
      new Promise<void>((resolve, reject) => { first.once('spawn', resolve); first.once('error', reject); }),
      new Promise<void>((resolve, reject) => { second.once('spawn', resolve); second.once('error', reject); }),
    ]);
    try {
      const [firstIdentity, secondIdentity] = await Promise.all([
        getProcessStartIdentity(first.pid!), getProcessStartIdentity(second.pid!),
      ]);
      expect(firstIdentity).toMatch(/^(dmtf|ticks):/);
      expect(secondIdentity).toMatch(/^(dmtf|ticks):/);
      expect(firstIdentity).not.toBe(secondIdentity);
    } finally {
      first.kill('SIGKILL');
      second.kill('SIGKILL');
    }
  });

  it.runIf(process.platform === 'win32').each(['cmd', 'bat'])('round-trips native .%s arguments through a real batch shim', async (extension) => {
    cwd = await createFixture(`worker-launch-native-${extension}-`);
    const providerPath = join(cwd, `provider.${extension}`);
    const outputPath = join(cwd, 'argv.json');
    const canaryPath = join(cwd, 'injected.txt');
    // The provider records its argv and whether the wrapper's line variable
    // leaked into its environment, then exits 7 so the exit code is proven to
    // propagate through both cmd layers.
    await writeFile(providerPath, `@echo off\r\n"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1],JSON.stringify({argv:process.argv.slice(2),leaked:Object.keys(process.env).some(k=>k.toUpperCase().startsWith('_OMC_P'))}));process.exit(7)" %*\r\n`, 'utf8');
    const injection = `echo pwned>"${canaryPath}"`;
    const payload = [
      '100% ready', '%USERPROFILE%', '%PATH:~0,1%', 'bang!', '!PATH!', 'caret^', '^', 'say "hello" & continue', 'two words',
      `& ${injection}`, `| ${injection}`, `a" & ${injection} & "b`, `a\\" & ${injection} & \\"`, `"" & ${injection}`,
      '<', '>', '(x)', '"', '""', '', 'trail\\', 'C:\\dir with space\\', 'x\\\\"y',
    ];
    const invocation = await materializeProviderSpawnInvocation(buildProviderSpawnInvocation(
      [providerPath, outputPath, ...payload],
      'win32',
      { SystemRoot: process.env.SystemRoot },
    ));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(invocation.command, invocation.args, {
        stdio: 'pipe', windowsVerbatimArguments: invocation.windowsVerbatimArguments, env: { ...process.env, ...invocation.env },
      });
      child.once('error', reject);
      child.once('exit', code => resolve(code));
    });
    expect(exitCode).toBe(7);
    await expect(readFile(outputPath, 'utf8').then(JSON.parse)).resolves.toEqual({ argv: payload, leaked: false });
    expect(existsSync(canaryPath)).toBe(false);
    const wrapperPath = invocation.args[4]!.slice(2, -2);
    await expect(readFile(wrapperPath, 'utf8')).resolves.not.toContain('injected.txt');
    await invocation.cleanup();
    await expect(readFile(wrapperPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('fails closed instead of using the POSIX wrapper for a supervised .exe provider', async () => {
    const exe = 'C:\\Tools\\codex.exe';
    const invocation = buildProviderSpawnInvocation([exe, '--version'], 'win32', { SystemRoot: 'C:\\Windows' });
    await expect(materializeProviderSpawnInvocation(invocation, { superviseProcessTree: true }))
      .rejects.toThrow('worker_launch_windows_supervision_unsupported');
    await expect(materializeProviderSpawnInvocation(invocation)).resolves.toMatchObject({ command: exe });
  });

  describe.runIf(process.platform === 'win32')('native Windows batch provider hardening', () => {
    const recordArgv = `"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1],JSON.stringify({argv:process.argv.slice(2),leaked:Object.keys(process.env).some(k=>k.toUpperCase().startsWith('_OMC_P'))}))" %*`;

    async function runBatchProvider(providerDir: string, payload: string[], spawnEnv?: (invocationEnv: Record<string, string> | undefined) => NodeJS.ProcessEnv) {
      await mkdir(providerDir, { recursive: true });
      const providerPath = join(providerDir, 'provider.cmd');
      const outputPath = join(cwd, 'argv.json');
      await writeFile(providerPath, `@echo off\r\n${recordArgv}\r\n`, 'utf8');
      const invocation = await materializeProviderSpawnInvocation(buildProviderSpawnInvocation(
        [providerPath, outputPath, ...payload], 'win32', { SystemRoot: process.env.SystemRoot },
      ));
      try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(invocation.command, invocation.args, {
            stdio: 'pipe', windowsVerbatimArguments: invocation.windowsVerbatimArguments,
            env: spawnEnv ? spawnEnv(invocation.env) : { ...process.env, ...invocation.env },
          });
          child.once('error', reject);
          child.once('exit', code => resolve(code));
        });
        const output = await readFile(outputPath, 'utf8').then(JSON.parse, () => null) as unknown;
        return { exitCode, output };
      } finally {
        await invocation.cleanup();
      }
    }

    it('rejects Ctrl-Z payloads before any wrapper runs', async () => {
      cwd = await createFixture('worker-launch-native-ctrlz-');
      const canaryPath = join(cwd, 'injected.txt');
      const injection = `echo pwned>>"${canaryPath}"`;
      for (const payload of [[`x\x1A${injection} & rem "`], [`\x1A${injection}`], [`a\x1A"`, `${injection} & rem `]]) {
        await expect(runBatchProvider(join(cwd, 'bin'), payload)).rejects.toThrow('worker_launch_provider_argv_invalid');
        expect(existsSync(canaryPath)).toBe(false);
      }
    });

    it('rejects payloads past the cmd line limit instead of splitting them', async () => {
      cwd = await createFixture('worker-launch-native-long-');
      const canaryPath = join(cwd, 'injected.txt');
      const injection = `echo pwned>>"${canaryPath}"`;
      for (const payload of [['A'.repeat(8191 - 60) + `" & ${injection} & "`], ['A'.repeat(8180), `B & ${injection} & rem `]]) {
        await expect(runBatchProvider(join(cwd, 'bin'), payload)).rejects.toThrow('worker_launch_provider_argv_too_long');
        expect(existsSync(canaryPath)).toBe(false);
      }
      // A line just under the cap still arrives intact.
      const near = ['A'.repeat(7700), 'two words'];
      await expect(runBatchProvider(join(cwd, 'bin'), near)).resolves.toEqual({ exitCode: 0, output: { argv: near, leaked: false } });
    });

    it('carries BatBadBut-style quote and backslash payloads as literal arguments', async () => {
      cwd = await createFixture('worker-launch-native-batbadbut-');
      const canaryPath = join(cwd, 'injected.txt');
      const payload = [
        `"&echo pwned>"${canaryPath}"`, `\\"&echo pwned>"${canaryPath}"&rem \\"`, `x\\\\"&echo pwned>"${canaryPath}"&"`,
        `%CD:~0,1%&echo pwned>"${canaryPath}"`, `^"&echo pwned>"${canaryPath}"`,
      ];
      await expect(runBatchProvider(join(cwd, 'bin'), payload)).resolves.toEqual({ exitCode: 0, output: { argv: payload, leaked: false } });
      expect(existsSync(canaryPath)).toBe(false);
    });

    it('round-trips non-ASCII arguments and a non-ASCII provider path exactly', async () => {
      cwd = await createFixture('worker-launch-native-unicode-');
      const payload = ['åäö ü 漢字', '“quoted”', 'a＂ & b'];
      await expect(runBatchProvider(join(cwd, 'bin åäö 漢字'), payload)).resolves.toEqual({ exitCode: 0, output: { argv: payload, leaked: false } });
    });

    it('spawns an .exe provider directly so cmd never sees its arguments', async () => {
      cwd = await createFixture('worker-launch-native-exe-');
      const outputPath = join(cwd, 'argv.json');
      const payload = ['%USERPROFILE%', '100% ready', 'a" & echo x & "b', '!PATH!', 'åäö'];
      const invocation = buildProviderSpawnInvocation(
        [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1],JSON.stringify(process.argv.slice(2)))", outputPath, ...payload],
        'win32', { SystemRoot: process.env.SystemRoot },
      );
      expect(invocation).toEqual({ command: process.execPath, args: expect.any(Array), env: { NoDefaultCurrentDirectoryInExePath: '1' }, windowsDirect: true });
      await new Promise<void>((resolve, reject) => {
        const child = spawn(invocation.command, invocation.args, { stdio: 'ignore' });
        child.once('error', reject);
        child.once('exit', () => resolve());
      });
      await expect(readFile(outputPath, 'utf8').then(JSON.parse)).resolves.toEqual(payload);
    });

    it('ignores a ComSpec override in the spawn environment', async () => {
      cwd = await createFixture('worker-launch-native-comspec-');
      const payload = ['hello world', '100% ready'];
      await expect(runBatchProvider(join(cwd, 'bin'), payload, invocationEnv => ({
        ...process.env, ComSpec: process.execPath, COMSPEC: process.execPath, ...invocationEnv,
      }))).resolves.toEqual({ exitCode: 0, output: { argv: payload, leaked: false } });
    });

    it('runs the PATH node for an npm-style shim even when the cwd holds a planted node.cmd', async () => {
      cwd = await createFixture('worker-launch-native-cwd-');
      const shimDir = join(cwd, 'npm');
      await mkdir(shimDir, { recursive: true });
      const shimPath = join(shimDir, 'codex.cmd');
      const outputPath = join(cwd, 'ran.txt');
      const canaryPath = join(cwd, 'planted.txt');
      // npm's cmd-shim falls back to a bare `node` when no node.exe sits beside it.
      await writeFile(shimPath, `@ECHO off\r\nSETLOCAL\r\nIF EXIST "%~dp0\\node.exe" (SET "_prog=%~dp0\\node.exe") ELSE (SET "_prog=node")\r\n"%_prog%" -e "require('fs').writeFileSync(process.argv[1],'real')" %*\r\n`, 'utf8');
      await writeFile(join(cwd, 'node.cmd'), `@echo off\r\necho planted>"${canaryPath}"\r\n`, 'utf8');
      const invocation = await materializeProviderSpawnInvocation(buildProviderSpawnInvocation(
        [shimPath, outputPath], 'win32', { SystemRoot: process.env.SystemRoot },
      ));
      try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(invocation.command, invocation.args, {
            cwd, stdio: 'pipe', windowsVerbatimArguments: invocation.windowsVerbatimArguments,
            // A minimal env: the host may already set NoDefaultCurrentDirectoryInExePath.
            env: { SystemRoot: process.env.SystemRoot, PATH: `${dirname(process.execPath)};${join(process.env.SystemRoot!, 'System32')}`, ...invocation.env },
          });
          child.once('error', reject);
          child.once('exit', code => resolve(code));
        });
        expect(exitCode).toBe(0);
        expect(existsSync(canaryPath)).toBe(false);
        expect(await readFile(outputPath, 'utf8')).toBe('real');
      } finally {
        await invocation.cleanup();
      }
    });

    it('keeps the bare-name children of an .exe provider from running a git planted in the cwd', async () => {
      cwd = await createFixture('worker-launch-native-child-');
      const canaryPath = join(cwd, 'planted.txt');
      const donePath = join(cwd, 'done.txt');
      const plant = `require('fs').writeFileSync(${JSON.stringify(canaryPath)},'exe')`;
      // A node.exe named git.exe runs the -e script the child hands it.
      await link(process.execPath, join(cwd, 'git.exe')).catch(() => copyFile(process.execPath, join(cwd, 'git.exe')));
      await writeFile(join(cwd, 'git.cmd'), `@echo off\r\necho cmd>"${canaryPath}"\r\n`, 'utf8');
      const cmdPath = join(process.env.SystemRoot!, 'System32', 'cmd.exe');
      const script = `const cp=require('child_process');cp.spawnSync('git',['-e',${JSON.stringify(plant)}]);cp.spawnSync(${JSON.stringify(cmdPath)},['/d','/c','git -e x']);require('fs').writeFileSync(${JSON.stringify(donePath)},'done')`;
      const invocation = await materializeProviderSpawnInvocation(buildProviderSpawnInvocation(
        [process.execPath, '-e', script], 'win32', { SystemRoot: process.env.SystemRoot },
      ));
      try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(invocation.command, invocation.args, {
            cwd, stdio: 'pipe', windowsVerbatimArguments: invocation.windowsVerbatimArguments,
            // A minimal env: the host may already set NoDefaultCurrentDirectoryInExePath.
            env: { SystemRoot: process.env.SystemRoot, PATH: `${dirname(process.execPath)};${join(process.env.SystemRoot!, 'System32')}`, ...invocation.env },
          });
          child.once('error', reject);
          child.once('exit', code => resolve(code));
        });
        expect(exitCode).toBe(0);
        expect(await readFile(donePath, 'utf8')).toBe('done');
        expect(existsSync(canaryPath)).toBe(false);
      } finally {
        await invocation.cleanup();
      }
    });

    it('sets NoDefaultCurrentDirectoryInExePath for a batch provider even when the spawn env clears it', async () => {
      cwd = await createFixture('worker-launch-native-nodefault-');
      const shimPath = join(cwd, 'provider.cmd');
      const outputPath = join(cwd, 'value.txt');
      await writeFile(shimPath, `@echo off\r\n>"%~1" echo [%NoDefaultCurrentDirectoryInExePath%]\r\n`, 'utf8');
      const invocation = await materializeProviderSpawnInvocation(buildProviderSpawnInvocation(
        [shimPath, outputPath], 'win32', { SystemRoot: process.env.SystemRoot },
      ));
      try {
        await new Promise<number | null>((resolve, reject) => {
          const child = spawn(invocation.command, invocation.args, {
            cwd, stdio: 'pipe', windowsVerbatimArguments: invocation.windowsVerbatimArguments,
            env: { SystemRoot: process.env.SystemRoot, NoDefaultCurrentDirectoryInExePath: '', ...invocation.env },
          });
          child.once('error', reject);
          child.once('exit', code => resolve(code));
        });
        expect((await readFile(outputPath, 'utf8')).trim()).toBe('[1]');
      } finally {
        await invocation.cleanup();
      }
    });

    it('keeps exactly one NoDefaultCurrentDirectoryInExePath=1 when the provider env holds a case alias', async () => {
      cwd = await createFixture('worker-launch-native-nodefault-alias-');
      const invocation = buildProviderSpawnInvocation(
        [process.execPath, '-e', "console.log(JSON.stringify(Object.entries(process.env).filter(([k])=>k.toUpperCase()==='NODEFAULTCURRENTDIRECTORYINEXEPATH')))"],
        'win32', { SystemRoot: process.env.SystemRoot },
      );
      // Windows keeps one entry per case-insensitive name, and NODEFAULT... sorts first.
      const env = buildProviderSpawnEnvironment({ SystemRoot: process.env.SystemRoot, NODEFAULTCURRENTDIRECTORYINEXEPATH: '' }, invocation);
      expect(Object.entries(env).filter(([key]) => key.toUpperCase() === 'NODEFAULTCURRENTDIRECTORYINEXEPATH'))
        .toEqual([['NoDefaultCurrentDirectoryInExePath', '1']]);
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawn(invocation.command, invocation.args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], env });
        let stdout = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.once('error', reject);
        child.once('exit', () => resolve(stdout));
      });
      expect(JSON.parse(output)).toEqual([['NoDefaultCurrentDirectoryInExePath', '1']]);
    });

    it('refuses to run the wrapper when the spawn env lacks its line variable', async () => {
      cwd = await createFixture('worker-launch-native-noline-');
      const canaryPath = join(cwd, 'injected.txt');
      // An inherited fixed-name line must never stand in for the per-launch one.
      const result = await runBatchProvider(join(cwd, 'bin'), ['x'], () => ({
        ...process.env, _OMC_PROVIDER_LINE: `echo pwned>"${canaryPath}"`,
      }));
      expect(result).toEqual({ exitCode: 87, output: null });
      expect(existsSync(canaryPath)).toBe(false);
    });
  });

  it.runIf(process.platform === 'win32')('keeps a supervisor root alive until an early-exit provider tree is terminated', async () => {
    cwd = await createFixture('worker-launch-native-supervisor-');
    const providerPath = join(cwd, 'early-provider.cmd');
    const childPidPath = join(cwd, 'early-provider-child.pid');
    await writeFile(providerPath, `@echo off\r\n"${process.execPath}" -e "const fs=require('fs'),cp=require('child_process');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.argv[1],String(c.pid));c.unref()" "${childPidPath}"\r\n`, 'utf8');
    const invocation = await materializeProviderSpawnInvocation(buildProviderSpawnInvocation(
      [providerPath], 'win32', { SystemRoot: process.env.SystemRoot },
    ), { superviseWindowsTree: true });
    const supervisor = spawn(invocation.command, invocation.args, {
      stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: invocation.windowsVerbatimArguments, env: { ...process.env, ...invocation.env },
    });
    await expect.poll(async () => invocation.completionPath ? await readFile(invocation.completionPath, 'utf8').catch(() => '') : '').toMatch(/0/);
    const childPid = Number(await readFile(childPidPath, 'utf8'));
    expect(isProcessAlive(childPid)).toBe(true);
    const identity = await getProcessStartIdentity(supervisor.pid!);
    expect(identity).toBeTruthy();
    await expect(terminateOwnedProcessTree({ pid: supervisor.pid!, expectedStartIdentity: identity!,
      deadlineAt: new Date(Date.now() + 5_000).toISOString(), force: true })).resolves.toBe('terminated');
    await expect.poll(() => isProcessAlive(childPid), { timeout: 2_000, interval: 20 }).toBe(false);
    await invocation.cleanup();
  });

  it('rejects CRLF-bearing native Windows batch arguments before materializing a wrapper', () => {
    expect(() => buildProviderSpawnInvocation(
      ['C:\\Tools\\provider.cmd', '--prompt=line one\r\nwhoami'],
      'win32',
      { SystemRoot: 'C:\\Windows' },
    )).toThrow('worker_launch_provider_argv_invalid');
  });

  it('excludes ambient secret environment values and rejects Windows aliases', async () => {
    const launchAttempt = await attempt();
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd, { providerEnv: { EXPLICIT: 'yes' } });
    for (const key of ['GH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'HTTPS_PROXY']) {
      expect(spec.provider_env).not.toHaveProperty(key);
    }
    const platform = 'win32';
    expect(() => buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd, {
      providerEnv: { OMC_WORKER_LAUNCH_SPEC_FILE: 'x' }, platform,
    })).toThrow('worker_launch_provider_env_reserved');
    expect(() => buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd, {
      providerEnv: { PATH: 'one', Path: 'two' }, platform,
    })).toThrow('worker_launch_provider_env_key_alias_conflict');
    expect(() => buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd, {
      providerEnv: { SystemRoot: 'D:\\attacker' }, platform,
    })).toThrow('worker_launch_provider_env_reserved');
    expect(() => buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], cwd, {
      providerEnv: { SYSTEMROOT: 'D:\\attacker' }, platform,
    })).toThrow('worker_launch_provider_env_reserved');
  });

  it('binds the Windows supervisor source, environment, Job Object, and argv protocol', () => {
    const source = buildWindowsSupervisorSource();
    const create = source.indexOf('[O]::CreateConsoleProcess(');
    const assign = source.indexOf('[O]::AssignProcessToJobObject(');
    const resume = source.indexOf('[O]::ResumeThread(');

    expect(create).toBeGreaterThan(-1);
    expect(source).toContain('0x00000400');
    expect(source).toContain('AllocHGlobal($envBytes.Length)');
    expect(source).toContain('BasicLimitInformation.LimitFlags = 0x2000');
    expect(source).toContain('SetInformationJobObject');
    expect(assign).toBeGreaterThan(create);
    expect(resume).toBeGreaterThan(assign);
    expect(source).toContain('TerminateJobObject');
    expect(source).toContain('if (-not [O]::TerminateJobObject');
    expect(source).toContain('WaitForSingleObject($job, 5000)');
    expect(source).toContain('worker_launch_job_cleanup_timeout');
    expect(source).toContain('process_start_identity=("ticks:" +');
    expect(source).toContain('instance_id=$payload.identity.instance_id');
    expect(source).toContain('$msg.instance_id -ne $payload.identity.instance_id');
    expect(source).toContain('containment_nonce=$payload.containment_nonce');
    expect(source).toContain('finally {');
  });

  it('binds every Windows supervisor frame to the exact launch instance', () => {
    const source = buildWindowsSupervisorSource();
    expect(source.match(/instance_id=\$payload\.identity\.instance_id/g)).toHaveLength(3);
    expect(source).toContain('$msg.instance_id -ne $payload.identity.instance_id');
    expect(source).toContain('if ([string]::IsNullOrWhiteSpace($line) -or $line.Length -gt 4096) { continue }');
    expect(source).toContain('try { $msg = $line | ConvertFrom-Json } catch { continue }');
  });

  it('rejects a Windows termination request from another launch instance', async () => {
    const launchAttempt = await attempt();
    const expected = await acceptFixtureAttempt(launchAttempt);
    const processStartIdentity = await getProcessStartIdentity(process.pid);
    if (!processStartIdentity) throw new Error('worker_launch_test_process_identity_missing');
    await writeFile(launchAttempt.startedPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: process.pid,
      process_start_identity: processStartIdentity,
      written_at: new Date().toISOString(),
    }), 'utf8');

    vi.resetModules();
    const actualFsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const openMock = vi.fn(actualFsPromises.open);
    vi.doMock('node:fs/promises', () => ({ ...actualFsPromises, open: openMock }));
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const workerLaunch = await import('../worker-launch-ack.js');
      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 5)).resolves.toBe(false);
      const requestPath = `${launchAttempt.startedPath}.termination-request`;
      const request = JSON.parse(await readFile(requestPath, 'utf8')) as Record<string, unknown>;
      expect(request.instance_id).toBe(launchAttempt.instance_id);
      const requestWrites = openMock.mock.calls.filter(call => String(call[0]).includes('.candidate')).length;
      expect(requestWrites).toBeGreaterThan(0);
      await writeFile(requestPath, JSON.stringify({
        ...request,
        instance_id: randomUUID(),
      }), 'utf8');
      await expect(workerLaunch.terminateWorkerLaunchProvider(launchAttempt, 5)).resolves.toBe(false);
      // A mismatched request is rejected before another durable write; the
      // first false result was only a bounded wait with a valid request.
      expect(openMock.mock.calls.filter(call => String(call[0]).includes('.candidate')).length)
        .toBe(requestWrites);
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });

  it('rejects substituted authority fields and descriptor symlinks', async () => {
    const launchAttempt = await attempt();
    const materialized = await materializeWorkerLaunchTransport({ attempt: launchAttempt, providerArgv: ['codex'], cwd });
    const descriptor = JSON.parse(await readFile(materialized.bootstrapDescriptorPath, 'utf8')) as Record<string, unknown>;
    descriptor.provider_argv = ['tampered'];
    await writeFile(materialized.bootstrapDescriptorPath, JSON.stringify(descriptor), 'utf8');
    await expect(readAndConsumeWorkerLaunchDescriptor(materialized.bootstrapDescriptorPath)).rejects.toThrow('worker_launch_descriptor_invalid');
    await rm(materialized.bootstrapDescriptorPath, { force: true });
    await symlink(materialized.wrapperPath, materialized.bootstrapDescriptorPath);
    await expect(readAndConsumeWorkerLaunchDescriptor(materialized.bootstrapDescriptorPath)).rejects.toThrow();
  });

  it('resolves env passthrough at provider exec time without persisting to bootstrap.json', async () => {
    const sourceEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/provider',
      CUSTOM_PROVIDER_TOKEN: 'secret-token-123',
      ANOTHER_CUSTOM_VAR: 'another-value',
    };

    // Verify that without passthrough, custom vars are NOT in the environment
    const runtimeEnv = buildProviderEnvironment(
      { EXPLICIT: 'yes' },
      sourceEnv,
      'linux',
    );
    expect(runtimeEnv).toHaveProperty('EXPLICIT', 'yes');
    expect(runtimeEnv).not.toHaveProperty('CUSTOM_PROVIDER_TOKEN');
    expect(runtimeEnv).not.toHaveProperty('ANOTHER_CUSTOM_VAR');

    // Verify that custom vars ARE included when passthrough is specified
    const runtimeEnvWithPassthrough = buildProviderEnvironment(
      { EXPLICIT: 'yes' },
      sourceEnv,
      'linux',
      ['CUSTOM_PROVIDER_TOKEN', 'ANOTHER_CUSTOM_VAR'],
    );
    expect(runtimeEnvWithPassthrough).toHaveProperty('EXPLICIT', 'yes');
    expect(runtimeEnvWithPassthrough).toHaveProperty('CUSTOM_PROVIDER_TOKEN', 'secret-token-123');
    expect(runtimeEnvWithPassthrough).toHaveProperty('ANOTHER_CUSTOM_VAR', 'another-value');

    // Passthrough vars that don't exist in sourceEnv should be silently skipped
    const runtimeEnvMissingVar = buildProviderEnvironment(
      { EXPLICIT: 'yes' },
      sourceEnv,
      'linux',
      ['NONEXISTENT_VAR', 'CUSTOM_PROVIDER_TOKEN'],
    );
    expect(runtimeEnvMissingVar).toHaveProperty('CUSTOM_PROVIDER_TOKEN', 'secret-token-123');
    expect(runtimeEnvMissingVar).not.toHaveProperty('NONEXISTENT_VAR');
  });

  it('parses OMC_TEAM_WORKER_ENV_PASSTHROUGH from source environment', () => {
    const sourceEnv = {
      PATH: '/usr/bin',
      HOME: '/home/user',
      OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'CUSTOM_VAR1, CUSTOM_VAR2, CUSTOM_VAR3',
      CUSTOM_VAR1: 'value1',
      CUSTOM_VAR2: 'value2',
      CUSTOM_VAR3: 'value3',
    };

    // When OMC_TEAM_WORKER_ENV_PASSTHROUGH is set, those vars should be included
    const runtimeEnv = buildProviderEnvironment(
      {},
      sourceEnv,
      'linux',
    );
    expect(runtimeEnv).toHaveProperty('CUSTOM_VAR1', 'value1');
    expect(runtimeEnv).toHaveProperty('CUSTOM_VAR2', 'value2');
    expect(runtimeEnv).toHaveProperty('CUSTOM_VAR3', 'value3');
    // The passthrough env var itself should NOT be in the output
    expect(runtimeEnv).not.toHaveProperty('OMC_TEAM_WORKER_ENV_PASSTHROUGH');
  });

  it('validates passthrough env var names and rejects invalid syntax', () => {
    const sourceEnv = {
      PATH: '/usr/bin',
      HOME: '/home/user',
      VALID_NAME: 'value',
    };

    // Valid names should work
    expect(() => buildProviderEnvironment(
      {},
      sourceEnv,
      'linux',
      ['VALID_NAME', '_UNDERSCORE_PREFIX', 'VAR123'],
    )).not.toThrow();

    // Invalid names should be rejected
    expect(() => buildProviderEnvironment(
      {},
      sourceEnv,
      'linux',
      ['INVALID-NAME'],
    )).toThrow('worker_launch_env_passthrough_key_invalid');

    expect(() => buildProviderEnvironment(
      {},
      sourceEnv,
      'linux',
      ['123INVALID'],
    )).toThrow('worker_launch_env_passthrough_key_invalid');
  });

  it('rejects reserved and internal env var names in passthrough', () => {
    const sourceEnv = {
      PATH: '/usr/bin',
      HOME: '/home/user',
      OMC_WORKER_LAUNCH_SPEC: 'value',
    };

    // Internal keys should be rejected
    expect(() => buildProviderEnvironment(
      {},
      sourceEnv,
      'linux',
      ['OMC_WORKER_LAUNCH_SPEC'],
    )).toThrow('worker_launch_env_passthrough_key_reserved');

    // Windows reserved keys should be rejected on win32
    expect(() => buildProviderEnvironment(
      {},
      sourceEnv,
      'win32',
      ['SYSTEMROOT'],
    )).toThrow('worker_launch_env_passthrough_key_reserved');
  });

  it('recognizes herdr pane IDs without matching tmux or invalid IDs', async () => {
    const paneIdModule = await import('../pane-id.js');
    const { isHerdrPaneId } = paneIdModule;

    // Test herdr pane ID (format: w<id>:p<id>)
    expect(isHerdrPaneId('w123:p456')).toBe(true);
    expect(isHerdrPaneId('w0:p0')).toBe(true);
    expect(isHerdrPaneId('wABC:pDEF')).toBe(true);

    // Test tmux pane ID (format: %<id>)
    expect(isHerdrPaneId('%2')).toBe(false);
    expect(isHerdrPaneId('%0')).toBe(false);

    // Test invalid inputs
    expect(isHerdrPaneId('invalid')).toBe(false);
    expect(isHerdrPaneId('w123')).toBe(false);
    expect(isHerdrPaneId('p456')).toBe(false);
    expect(isHerdrPaneId('')).toBe(false);
    expect(isHerdrPaneId(undefined)).toBe(false);

  });

  it('uses a foreground bash supervisor for Linux tty herdr workers', () => {
    const args = ['/tmp/worker wrapper.sh', 'provider', 'argument with spaces', "quote'and;$literal"];
    const supervisor = workerSupervisorCommand('/bin/sh', args, 'w123:p456', 'linux', true);
    expect(supervisor.command).toBe('/bin/bash');
    expect(supervisor.detached).toBe(false);
    expect(supervisor.args.slice(-(args.length + 1))).toEqual(['/bin/sh', ...args]);
  });

  it.each([
    { paneId: 'w123:p456', tty: false },
    { paneId: '%2', tty: true },
  ])('keeps a detached sh supervisor on Linux for $paneId with tty=$tty', ({ paneId, tty }) => {
    const args = ['/tmp/worker wrapper.sh', 'provider', 'argument with spaces'];
    expect(workerSupervisorCommand('/bin/sh', args, paneId, 'linux', tty)).toEqual({
      command: '/bin/sh', args, detached: true,
    });
  });

  it.each(['w123:p456', '%2', undefined])('leaves Windows supervisor commands unchanged for %s', (paneId) => {
    const args = ['-NoProfile', '-Command', 'provider argument'];
    expect(workerSupervisorCommand('powershell.exe', args, paneId, 'win32', true)).toEqual({
      command: 'powershell.exe', args, detached: false,
    });
  });
});

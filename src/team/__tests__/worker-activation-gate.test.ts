import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { attestBinary } from '../binary-attestation.js';
import { runWorkerActivationGate } from '../worker-activation-gate.js';
import {
  awaitWorkerLaunchAcknowledgement,
  awaitWorkerLaunchProviderStarted,
  buildWorkerLaunchBootstrapSpec,
  materializeProviderSpawnInvocation,
  observeWorkerLaunchProvider,
  prepareWorkerLaunchAttempt,
  retireAndCleanupCurrentWorkerLaunchAttempt,
  runWorkerLaunchBootstrap,
} from '../worker-launch-ack.js';
import { isProcessAlive } from '../../platform/process-utils.js';

// The spy passes every call through; the alert test reads the completion identity the gate hands to it.
vi.mock('../worker-launch-ack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-launch-ack.js')>();
  return { ...actual, materializeProviderSpawnInvocation: vi.fn(actual.materializeProviderSpawnInvocation) };
});

const fsFault = vi.hoisted(() => ({
  target: undefined as string | undefined,
  remaining: 0,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (
      path: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2],
    ) => {
      if (
        fsFault.target &&
        fsFault.remaining > 0 &&
        String(path).startsWith(`${fsFault.target}.tmp.`)
      ) {
        fsFault.remaining -= 1;
        throw Object.assign(new Error('transient write failure'), { code: 'EIO' });
      }
      return actual.writeFile(path, data, options);
    },
  };
});


let cwd: string;
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'recovery-gate-'));
  vi.stubEnv('OMC_STATE_DIR', join(cwd, 'state'));
  // The gate runs under the bootstrap's sanitized env. npm exports keys like npm_package_bin_oh-my-claudecode,
  // which a bash /bin/sh (macOS) passes on to tests and dash drops.
  for (const key of Object.keys(process.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) vi.stubEnv(key, undefined);
  }
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function acceptedAttempt(workerName: string, paneId: string, recoveryId: string, generation: number, paneAttemptId: string) {
  const attempt = await prepareWorkerLaunchAttempt({
    cwd,
    teamName: 'recovery-gate-team',
    workerName,
    instanceId: INSTANCE_ID,
    paneId,
    provider: 'codex',
    runtimeCliPath: '/runtime-cli.cjs',
    context: { kind: 'recovery', recovery_id: recoveryId, replacement_generation: generation, pane_attempt_id: paneAttemptId },
  });
  const expected = JSON.parse(readFileSync(attempt.expectedPath, 'utf8'));
  writeFileSync(attempt.ackPath, JSON.stringify({ ...expected, kind: 'worker_launch_ack', written_at: new Date().toISOString() }));
  await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 1_000, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
  return attempt;
}

describe('worker recovery activation gate', () => {
  it('fails closed before direct provider spawn on Windows', async () => {
    const launchAttempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName: 'team',
      workerName: 'worker-1',
      instanceId: INSTANCE_ID,
      paneId: '%1',
      provider: 'codex',
      runtimeCliPath: join(cwd, 'runtime-cli.cjs'),
      context: { kind: 'recovery', recovery_id: 'recovery-windows', replacement_generation: 1, pane_attempt_id: 'pane-windows' },
    });
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(runWorkerActivationGate({
        recoveryId: 'recovery-windows', workerName: 'worker-1', replacementGeneration: 1,
        paneAttemptId: 'pane-windows', readyPath: join(cwd, 'ready'), activatePath: join(cwd, 'activate'),
        runPath: join(cwd, 'run'), providerArgv: [process.execPath, '-e', 'process.exit(0)'],
        launchAttempt, cwd,
      })).resolves.toEqual({ outcome: 'provider_cleanup_unverified' });
      expect(isProcessAlive(process.pid)).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });
  it('spawns the provider only after matching activate and run records and publishes launched evidence', async () => {
    const readyPath = join(cwd, 'ready.json');
    const activatePath = join(cwd, 'activate.json');
    const runPath = join(cwd, 'run.json');
    const launchAttempt = await acceptedAttempt('worker-1', '%2', 'recovery-a', 2, 'attempt-a');
    const record = { recovery_id: 'recovery-a', worker_name: 'worker-1', replacement_generation: 2,
      pane_attempt_id: 'attempt-a', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-a',
      workerName: 'worker-1',
      replacementGeneration: 2,
      paneAttemptId: 'attempt-a',
      readyPath,
      activatePath,
      runPath,
      providerArgv: [process.execPath, '-e', 'setTimeout(() => process.exit(0), 350)'],
      launchAttempt,
      cwd,
      timeoutMs: 1_000,
      pollIntervalMs: 5,
    })).resolves.toMatchObject({ outcome: 'ran', exitCode: 0 });

    expect(existsSync(readyPath)).toBe(true);
    expect(existsSync(`${readyPath}.adoption-ready`)).toBe(true);
    expect(existsSync(`${runPath}.launched`)).toBe(true);
    expect(JSON.parse(readFileSync(`${runPath}.launched`, 'utf8'))).toMatchObject({
      launch_attempt_id: launchAttempt.attempt_id,
      launch_nonce: launchAttempt.nonce,
      pane_attempt_id: 'attempt-a',
    });
  });

  it.runIf(process.platform !== 'win32')('binds the completion identity to the gate env, and still gives the provider the alert env of the process', async () => {
    const readyPath = join(cwd, 'alert-ready.json');
    const activatePath = join(cwd, 'alert-activate.json');
    const runPath = join(cwd, 'alert-run.json');
    const report = join(cwd, 'alert-provider.txt');
    const lead = JSON.stringify({ OMC_TELEGRAM: '1' });
    vi.stubEnv('OMC_WORKER_ALERT_ENV', JSON.stringify({ OMC_TELEGRAM_BOT_TOKEN: 'tok-panel' }));
    const launchAttempt = await acceptedAttempt('worker-1', '%2', 'recovery-alert', 3, 'attempt-alert');
    const record = { recovery_id: 'recovery-alert', worker_name: 'worker-1', replacement_generation: 3,
      pane_attempt_id: 'attempt-alert', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-alert',
      workerName: 'worker-1',
      replacementGeneration: 3,
      paneAttemptId: 'attempt-alert',
      readyPath,
      activatePath,
      runPath,
      providerArgv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(report)},process.env.OMC_WORKER_ALERT_ENV??'');setTimeout(()=>process.exit(0),350)`],
      launchAttempt,
      cwd,
      env: { OMC_WORKER_ALERT_LEAD: lead },
      timeoutMs: 1_000,
      pollIntervalMs: 5,
    })).resolves.toMatchObject({ outcome: 'ran', exitCode: 0 });

    // The provider reads the token from the process env the gate inherits.
    expect(readFileSync(report, 'utf8')).toContain('tok-panel');
    // The completion identity is validated against its own provider_env (materialize refuses a mismatched digest), so it is
    // bound to the gate env: the lead switch is there, and the token from the process env is not.
    const identity = vi.mocked(materializeProviderSpawnInvocation).mock.calls
      .map(([, options]) => options?.completionIdentity)
      .find(spec => spec?.provider_env.OMC_WORKER_ALERT_LEAD === lead);
    expect(identity).toBeDefined();
    expect(JSON.stringify(identity)).not.toContain('tok-panel');
  });

  it.runIf(process.platform !== 'win32')('refuses to spawn a provider whose binary changed after attestation', async () => {
    const readyPath = join(cwd, 'attest-ready.json');
    const activatePath = join(cwd, 'attest-activate.json');
    const runPath = join(cwd, 'attest-run.json');
    const launchAttempt = await acceptedAttempt('worker-1', '%2', 'recovery-attest', 2, 'attempt-attest');
    const record = { recovery_id: 'recovery-attest', worker_name: 'worker-1', replacement_generation: 2,
      pane_attempt_id: 'attempt-attest', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    const binDir = join(cwd, 'bin');
    mkdirSync(binDir);
    const binary = join(binDir, 'codex');
    writeFileSync(binary, '#!/bin/sh\nexit 0\n');
    chmodSync(binary, 0o755);
    chmodSync(binDir, 0o755);
    const attestation = attestBinary(binary);
    writeFileSync(`${binary}.new`, '#!/bin/sh\nexit 1\n');
    chmodSync(`${binary}.new`, 0o755);
    renameSync(`${binary}.new`, binary);

    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-attest', workerName: 'worker-1', replacementGeneration: 2,
      paneAttemptId: 'attempt-attest', readyPath, activatePath, runPath,
      providerArgv: [binary], agentType: 'codex', binaryAttestation: attestation,
      launchAttempt, cwd, timeoutMs: 1_000, pollIntervalMs: 5,
    })).resolves.toMatchObject({ outcome: 'binary_attestation_failed' });
    expect(existsSync(`${runPath}.launched`)).toBe(false);
    expect(JSON.parse(readFileSync(`${runPath}.terminal`, 'utf8'))).toMatchObject({
      outcome: 'binary_attestation_failed',
      cleanup_verified: true,
      provider_pid: null,
      error: expect.stringContaining('worker_binary_attestation_failed:codex:binary_replaced'),
    });
  });

  it.runIf(process.platform !== 'win32')('refuses to spawn a provider without a stored attestation when attestation is required', async () => {
    const readyPath = join(cwd, 'attest-missing-ready.json');
    const activatePath = join(cwd, 'attest-missing-activate.json');
    const runPath = join(cwd, 'attest-missing-run.json');
    const launchAttempt = await acceptedAttempt('worker-1', '%2', 'recovery-attest-missing', 2, 'attempt-attest-missing');
    const record = { recovery_id: 'recovery-attest-missing', worker_name: 'worker-1', replacement_generation: 2,
      pane_attempt_id: 'attempt-attest-missing', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    const binary = join(cwd, 'codex');
    writeFileSync(binary, '#!/bin/sh\nexit 0\n');
    chmodSync(binary, 0o755);

    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-attest-missing', workerName: 'worker-1', replacementGeneration: 2,
      paneAttemptId: 'attempt-attest-missing', readyPath, activatePath, runPath,
      providerArgv: [binary], agentType: 'codex', attestationRequired: true,
      launchAttempt, cwd, timeoutMs: 1_000, pollIntervalMs: 5,
    })).resolves.toMatchObject({ outcome: 'binary_attestation_failed' });
    expect(existsSync(`${runPath}.launched`)).toBe(false);
    expect(JSON.parse(readFileSync(`${runPath}.terminal`, 'utf8'))).toMatchObject({
      outcome: 'binary_attestation_failed',
      cleanup_verified: true,
      provider_pid: null,
      error: expect.stringContaining('worker_binary_attestation_failed:codex:attestation_missing'),
    });
  });

  it.runIf(process.platform !== 'win32')('persists the refusal terminal when its first publication fails transiently', async () => {
    const readyPath = join(cwd, 'attest-retry-ready.json');
    const activatePath = join(cwd, 'attest-retry-activate.json');
    const runPath = join(cwd, 'attest-retry-run.json');
    const launchAttempt = await acceptedAttempt('worker-1', '%2', 'recovery-attest-retry', 2, 'attempt-attest-retry');
    const record = { recovery_id: 'recovery-attest-retry', worker_name: 'worker-1', replacement_generation: 2,
      pane_attempt_id: 'attempt-attest-retry', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    const binDir = join(cwd, 'bin');
    mkdirSync(binDir);
    const binary = join(binDir, 'codex');
    writeFileSync(binary, '#!/bin/sh\nexit 0\n');
    chmodSync(binary, 0o755);
    chmodSync(binDir, 0o755);
    const attestation = attestBinary(binary);
    writeFileSync(`${binary}.new`, '#!/bin/sh\nexit 1\n');
    chmodSync(`${binary}.new`, 0o755);
    renameSync(`${binary}.new`, binary);
    fsFault.target = `${runPath}.terminal`;
    fsFault.remaining = 1;
    try {
      await expect(runWorkerActivationGate({
        recoveryId: 'recovery-attest-retry', workerName: 'worker-1', replacementGeneration: 2,
        paneAttemptId: 'attempt-attest-retry', readyPath, activatePath, runPath,
        providerArgv: [binary], agentType: 'codex', binaryAttestation: attestation,
        launchAttempt, cwd, timeoutMs: 1_000, pollIntervalMs: 5,
      })).resolves.toMatchObject({ outcome: 'binary_attestation_failed' });
      expect(fsFault.remaining).toBe(0);
      expect(JSON.parse(readFileSync(`${runPath}.terminal`, 'utf8'))).toMatchObject({
        outcome: 'binary_attestation_failed',
        cleanup_verified: true,
        provider_pid: null,
        error: expect.stringContaining('worker_binary_attestation_failed:codex:binary_replaced'),
      });
    } finally {
      fsFault.target = undefined;
      fsFault.remaining = 0;
    }
  });

  it.runIf(process.platform !== 'win32')('keeps a nested recovery provider in the durable bootstrap group during rollback', async () => {
    const readyPath = join(cwd, 'nested-bootstrap-ready.json');
    const activatePath = join(cwd, 'nested-bootstrap-activate.json');
    const runPath = join(cwd, 'nested-bootstrap-run.json');
    const gateSpecPath = join(cwd, 'nested-bootstrap-gate.json');
    const childPidPath = join(cwd, 'nested-bootstrap-child.pid');
    const launchAttempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName: 'recovery-gate-team',
      workerName: 'worker-1',
      instanceId: INSTANCE_ID,
      paneId: '%nested',
      provider: 'codex',
      runtimeCliPath: '/runtime-cli.cjs',
      context: { kind: 'recovery', recovery_id: 'recovery-nested-bootstrap', replacement_generation: 3, pane_attempt_id: 'attempt-nested-bootstrap' },
    });
    const record = {
      recovery_id: 'recovery-nested-bootstrap', worker_name: 'worker-1', replacement_generation: 3,
      pane_attempt_id: 'attempt-nested-bootstrap', launch_attempt_id: launchAttempt.attempt_id,
      launch_nonce: launchAttempt.nonce, instance_id: INSTANCE_ID, written_at: new Date().toISOString(),
    };
    const providerScript = [
      "const fs=require('node:fs')",
      "const cp=require('node:child_process')",
      "const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});child.unref()",
      `fs.writeFileSync(${JSON.stringify(childPidPath)},String(child.pid))`,
      'setInterval(()=>{},1000)',
    ].join(';');
    const gate = {
      recoveryId: 'recovery-nested-bootstrap', workerName: 'worker-1', replacementGeneration: 3,
      paneAttemptId: 'attempt-nested-bootstrap', readyPath, activatePath, runPath,
      launchAttempt, providerArgv: [process.execPath, '-e', providerScript], cwd,
      timeoutMs: 5_000, pollIntervalMs: 5,
    };
    writeFileSync(gateSpecPath, JSON.stringify(gate));
    const gateModuleUrl = pathToFileURL(join(process.cwd(), 'src/team/worker-activation-gate.ts')).href;
    const tsxLoader = join(process.cwd(), 'node_modules/tsx/dist/loader.mjs');
    const gateRunner = [
      "import { readFileSync } from 'node:fs'",
      `const { runWorkerActivationGate } = await import(${JSON.stringify(gateModuleUrl)})`,
      `const result = await runWorkerActivationGate(JSON.parse(readFileSync(${JSON.stringify(gateSpecPath)}, 'utf8')))`,
      "if (result.outcome !== 'ran') process.exit(1)",
    ].join(';');
    const spec = buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '--import', tsxLoader, '--input-type=module', '-e', gateRunner],
      cwd,
      { providerEnv: { OMC_RECOVERY_GATE_SPEC: JSON.stringify(gate) }, releaseAfterSpawn: true },
    );
    const bootstrap = runWorkerLaunchBootstrap(spec);
    let rollbackComplete = false;
    try {
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 }))
        .resolves.toEqual({ ok: true });
      await expect(awaitWorkerLaunchProviderStarted(launchAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 }))
        .resolves.toBe(true);
      await expect.poll(() => existsSync(readyPath), { timeout: 2_000, interval: 5 }).toBe(true);
      writeFileSync(activatePath, JSON.stringify(record));
      writeFileSync(runPath, JSON.stringify(record));
      await expect.poll(() => existsSync(`${runPath}.launched`), { timeout: 2_000, interval: 5 }).toBe(true);

      const started = JSON.parse(readFileSync(launchAttempt.startedPath, 'utf8')) as { process_group_id: number };
      const launched = JSON.parse(readFileSync(`${runPath}.launched`, 'utf8')) as {
        provider_pid: number;
        process_group_id: number;
      };
      expect(started.process_group_id).toEqual(expect.any(Number));
      expect(launched).toMatchObject({
        provider_pid: expect.any(Number),
        process_group_id: started.process_group_id,
      });
      const childPid = Number(readFileSync(childPidPath, 'utf8'));
      await expect(retireAndCleanupCurrentWorkerLaunchAttempt(
        launchAttempt,
        'nested_bootstrap_rollback',
        async () => true,
      )).resolves.toBe(true);
      rollbackComplete = true;
      await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
      await expect.poll(() => isProcessAlive(childPid), { timeout: 2_000, interval: 20 }).toBe(false);
      await expect.poll(() => isProcessAlive(launched.provider_pid), { timeout: 2_000, interval: 20 }).toBe(false);
      expect(() => process.kill(-started.process_group_id, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      if (!rollbackComplete) {
        await retireAndCleanupCurrentWorkerLaunchAttempt(launchAttempt, 'nested_bootstrap_rollback_cleanup', async () => true).catch(() => false);
      }
      await bootstrap.catch(() => ({ outcome: 'provider_spawn_failed' as const }));
    }
  });

  // A recovery launch records the gate process, not the provider behind it.
  // Startup settlement reads provider liveness from that record.
  it.runIf(process.platform !== 'win32')('reads a recovery launch as dead once the provider behind its gate exits', async () => {
    const readyPath = join(cwd, 'gated-exit-ready.json');
    const activatePath = join(cwd, 'gated-exit-activate.json');
    const runPath = join(cwd, 'gated-exit-run.json');
    const gateSpecPath = join(cwd, 'gated-exit-gate.json');
    const stopPath = join(cwd, 'gated-exit.stop');
    const launchAttempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName: 'recovery-gate-team',
      workerName: 'worker-1',
      instanceId: INSTANCE_ID,
      paneId: '%gated-exit',
      provider: 'grok',
      runtimeCliPath: '/runtime-cli.cjs',
      context: { kind: 'recovery', recovery_id: 'recovery-gated-exit', replacement_generation: 4, pane_attempt_id: 'attempt-gated-exit' },
    });
    const record = {
      recovery_id: 'recovery-gated-exit', worker_name: 'worker-1', replacement_generation: 4,
      pane_attempt_id: 'attempt-gated-exit', launch_attempt_id: launchAttempt.attempt_id,
      launch_nonce: launchAttempt.nonce, instance_id: INSTANCE_ID, written_at: new Date().toISOString(),
    };
    const providerScript = `setInterval(()=>{if(require('node:fs').existsSync(${JSON.stringify(stopPath)}))process.exit(0)},20)`;
    const gate = {
      recoveryId: 'recovery-gated-exit', workerName: 'worker-1', replacementGeneration: 4,
      paneAttemptId: 'attempt-gated-exit', readyPath, activatePath, runPath,
      launchAttempt, providerArgv: [process.execPath, '-e', providerScript], cwd,
      timeoutMs: 5_000, pollIntervalMs: 5,
    };
    writeFileSync(gateSpecPath, JSON.stringify(gate));
    const gateModuleUrl = pathToFileURL(join(process.cwd(), 'src/team/worker-activation-gate.ts')).href;
    const tsxLoader = join(process.cwd(), 'node_modules/tsx/dist/loader.mjs');
    // Ends the way runtime-cli's --recovery-gate entry does.
    const gateRunner = [
      "import { readFileSync } from 'node:fs'",
      `const { runWorkerActivationGate } = await import(${JSON.stringify(gateModuleUrl)})`,
      `const result = await runWorkerActivationGate(JSON.parse(readFileSync(${JSON.stringify(gateSpecPath)}, 'utf8')))`,
      "if (result.outcome !== 'ran') process.exit(1)",
      'process.exit(result.exitCode ?? 0)',
    ].join(';');
    const spec = buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '--import', tsxLoader, '--input-type=module', '-e', gateRunner],
      cwd,
      { providerEnv: { OMC_RECOVERY_GATE_SPEC: JSON.stringify(gate) }, releaseAfterSpawn: true },
    );
    const bootstrap = runWorkerLaunchBootstrap(spec);
    try {
      await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 }))
        .resolves.toEqual({ ok: true });
      await expect(awaitWorkerLaunchProviderStarted(launchAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 }))
        .resolves.toBe(true);
      await expect.poll(() => existsSync(readyPath), { timeout: 2_000, interval: 5 }).toBe(true);
      writeFileSync(activatePath, JSON.stringify(record));
      writeFileSync(runPath, JSON.stringify(record));
      await expect.poll(() => existsSync(`${runPath}.launched`), { timeout: 2_000, interval: 5 }).toBe(true);
      const started = JSON.parse(readFileSync(launchAttempt.startedPath, 'utf8')) as { pid: number };
      const launched = JSON.parse(readFileSync(`${runPath}.launched`, 'utf8')) as { provider_pid: number };
      expect(started.pid).not.toBe(launched.provider_pid);
      await expect(observeWorkerLaunchProvider(launchAttempt)).resolves.toBe('alive');

      writeFileSync(stopPath, '');

      await expect.poll(() => observeWorkerLaunchProvider(launchAttempt), { timeout: 5_000, interval: 20 }).toBe('dead');
      await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran', exitCode: 0 });
    } finally {
      writeFileSync(stopPath, '');
      await bootstrap.catch(() => ({ outcome: 'provider_spawn_failed' as const }));
    }
  });

  it.each([0, 7])('does not publish launched evidence for a provider that exits immediately with code %s', async exitCode => {
    const readyPath = join(cwd, 'early-exit-ready.json');
    const activatePath = join(cwd, 'early-exit-activate.json');
    const runPath = join(cwd, 'early-exit-run.json');
    const launchAttempt = await acceptedAttempt('worker-1', '%9', 'recovery-early-exit', 9, 'attempt-early-exit');
    const record = { recovery_id: 'recovery-early-exit', worker_name: 'worker-1', replacement_generation: 9,
      pane_attempt_id: 'attempt-early-exit', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));

    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-early-exit', workerName: 'worker-1', replacementGeneration: 9, paneAttemptId: 'attempt-early-exit',
      readyPath, activatePath, runPath, providerArgv: [process.execPath, '-e', `process.exit(${exitCode})`],
      launchAttempt, cwd, timeoutMs: 1_000, pollIntervalMs: 5,
    })).resolves.toEqual({ outcome: 'provider_spawn_failed' });
    expect(existsSync(`${runPath}.launched`)).toBe(false);
    expect(JSON.parse(readFileSync(`${runPath}.terminal`, 'utf8'))).toMatchObject({ outcome: 'exit', exit_code: exitCode });
  });
  it('kills recovery provider descendants when the root exits immediately', async () => {
    const readyPath = join(cwd, 'early-child-ready.json');
    const activatePath = join(cwd, 'early-child-activate.json');
    const runPath = join(cwd, 'early-child-run.json');
    const childPidPath = join(cwd, 'early-child.pid');
    const launchAttempt = await acceptedAttempt('worker-1', '%9', 'recovery-early-child', 9, 'attempt-early-child');
    const record = { recovery_id: 'recovery-early-child', worker_name: 'worker-1', replacement_generation: 9,
      pane_attempt_id: 'attempt-early-child', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    const script = [
      "const fs=require('node:fs')",
      "const cp=require('node:child_process')",
      "const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});child.unref()",
      `fs.writeFileSync(${JSON.stringify(childPidPath)},String(child.pid))`,
    ].join(';');

    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-early-child', workerName: 'worker-1', replacementGeneration: 9, paneAttemptId: 'attempt-early-child',
      readyPath, activatePath, runPath, providerArgv: [process.execPath, '-e', script],
      launchAttempt, cwd, timeoutMs: 1_000, pollIntervalMs: 5,
    })).resolves.toEqual({ outcome: 'provider_spawn_failed' });
    const childPid = Number(readFileSync(childPidPath, 'utf8'));
    await expect.poll(() => isProcessAlive(childPid), { timeout: 2_000, interval: 20 }).toBe(false);
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(existsSync(`${runPath}.launched`)).toBe(false);
  });

  it('does not claim cleanup_verified when a contained provider leaves a background child running', async () => {
    vi.stubEnv('OMC_WORKER_LAUNCH_RECOVERY_GATE_CONTAINED', '1');
    const readyPath = join(cwd, 'contained-child-ready.json');
    const activatePath = join(cwd, 'contained-child-activate.json');
    const runPath = join(cwd, 'contained-child-run.json');
    const childPidPath = join(cwd, 'contained-child.pid');
    const launchAttempt = await acceptedAttempt('worker-1', '%12', 'recovery-contained-child', 12, 'attempt-contained-child');
    const record = { recovery_id: 'recovery-contained-child', worker_name: 'worker-1', replacement_generation: 12,
      pane_attempt_id: 'attempt-contained-child', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    const script = [
      "const fs=require('node:fs')",
      "const cp=require('node:child_process')",
      "const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});child.unref()",
      `fs.writeFileSync(${JSON.stringify(childPidPath)},String(child.pid))`,
      // Stay alive past the gate's 150 ms identity check. A root that exits inside that window is
      // reported as provider_spawn_failed, which would skip the containment path this test covers.
      'setTimeout(()=>process.exit(0),1000)',
    ].join(';');

    const result = await runWorkerActivationGate({
      recoveryId: 'recovery-contained-child', workerName: 'worker-1', replacementGeneration: 12, paneAttemptId: 'attempt-contained-child',
      readyPath, activatePath, runPath, providerArgv: [process.execPath, '-e', script],
      launchAttempt, cwd, timeoutMs: 1_000, pollIntervalMs: 5,
    });
    const childPid = Number(readFileSync(childPidPath, 'utf8'));
    try {
      // Under containment the gate can only signal launch.sh by pid, so the terminal record must say
      // cleanup_unverified with cleanup_verified false. The run result depends on whether the supervisor
      // still finds the provider alive when it terminates it, so only the two possible results are accepted.
      expect(['ran', 'provider_cleanup_unverified']).toContain(result.outcome);
      expect(JSON.parse(readFileSync(`${runPath}.terminal`, 'utf8'))).toMatchObject({ outcome: 'cleanup_unverified', cleanup_verified: false });
    } finally {
      try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });

  it('does not publish launched evidence when the provider executable cannot spawn', async () => {
    const readyPath = join(cwd, 'failed-ready.json');
    const activatePath = join(cwd, 'failed-activate.json');
    const runPath = join(cwd, 'failed-run.json');
    const launchAttempt = await acceptedAttempt('worker-1', '%3', 'recovery-b', 3, 'attempt-b');
    const record = { recovery_id: 'recovery-b', worker_name: 'worker-1', replacement_generation: 3,
      pane_attempt_id: 'attempt-b', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-b', workerName: 'worker-1', replacementGeneration: 3, paneAttemptId: 'attempt-b',
      readyPath, activatePath, runPath, providerArgv: [join(cwd, 'missing-provider')], cwd,
      launchAttempt,
      timeoutMs: 1_000, pollIntervalMs: 5,
    })).resolves.toEqual({ outcome: 'provider_spawn_failed' });
    expect(existsSync(`${runPath}.launched`)).toBe(false);
    expect(JSON.parse(readFileSync(`${runPath}.terminal`, 'utf8'))).toMatchObject({ outcome: 'exit', exit_code: 127, cleanup_verified: true });
  });
  it('kills the provider when durable launched evidence cannot be published', async () => {
    const readyPath = join(cwd, 'marker-failure-ready.json');
    const activatePath = join(cwd, 'marker-failure-activate.json');
    const runPath = join(cwd, 'marker-failure-run.json');
    const launchAttempt = await acceptedAttempt('worker-1', '%10', 'recovery-marker-failure', 10, 'attempt-marker-failure');
    const record = { recovery_id: 'recovery-marker-failure', worker_name: 'worker-1', replacement_generation: 10,
      pane_attempt_id: 'attempt-marker-failure', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    mkdirSync(`${runPath}.launched`);

    const startedAt = Date.now();
    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-marker-failure', workerName: 'worker-1', replacementGeneration: 10,
      paneAttemptId: 'attempt-marker-failure', readyPath, activatePath, runPath,
      providerArgv: [process.execPath, '-e', 'setTimeout(() => process.exit(0), 5000)'],
      launchAttempt, cwd, timeoutMs: 1_000, pollIntervalMs: 5,
    })).resolves.toEqual({ outcome: 'provider_spawn_failed' });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    const terminal = JSON.parse(readFileSync(`${runPath}.terminal`, 'utf8'));
    expect(terminal).toMatchObject({ outcome: 'exit' });
    expect(isProcessAlive(terminal.provider_pid)).toBe(false);
  });

  it.each([
    ['launch_attempt_id', 'wrong-attempt'],
    ['launch_nonce', 'wrong-nonce'],
  ] as const)('rejects recovery markers when only %s differs', async (field, replacement) => {
    const readyPath = join(cwd, `${field}-ready.json`);
    const activatePath = join(cwd, `${field}-activate.json`);
    const runPath = join(cwd, `${field}-run.json`);
    const providerMarker = join(cwd, `${field}-provider-ran`);
    const launchAttempt = await acceptedAttempt('worker-1', '%7', 'recovery-exact', 8, 'attempt-exact');
    const record = {
      recovery_id: 'recovery-exact', worker_name: 'worker-1', replacement_generation: 8,
      pane_attempt_id: 'attempt-exact', launch_attempt_id: launchAttempt.attempt_id,
      launch_nonce: launchAttempt.nonce, instance_id: INSTANCE_ID, written_at: new Date().toISOString(),
      [field]: replacement,
    };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));

    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-exact', workerName: 'worker-1', replacementGeneration: 8, paneAttemptId: 'attempt-exact',
      readyPath, activatePath, runPath,
      providerArgv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'ran')`],
      launchAttempt,
      cwd,
      timeoutMs: 50,
      pollIntervalMs: 5,
    })).resolves.toEqual({ outcome: 'activation_timeout' });
    expect(existsSync(providerMarker)).toBe(false);
    expect(existsSync(`${runPath}.launched`)).toBe(false);
  });

  it('rejects a stale recovery gate before the provider can run', async () => {
    const readyPath = join(cwd, 'stale-ready.json');
    const activatePath = join(cwd, 'stale-activate.json');
    const runPath = join(cwd, 'stale-run.json');
    const providerMarker = join(cwd, 'stale-provider-ran');
    const record = { recovery_id: 'recovery-stale', worker_name: 'worker-1', replacement_generation: 4,
      pane_attempt_id: 'attempt-stale', launch_attempt_id: 'stale-launch', launch_nonce: 'stale-nonce',
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));
    writeFileSync(runPath, JSON.stringify(record));
    const launchAttempt = await acceptedAttempt('worker-1', '%4', 'recovery-current', 5, 'attempt-current');

    await expect(runWorkerActivationGate({
      recoveryId: 'recovery-stale', workerName: 'worker-1', replacementGeneration: 4, paneAttemptId: 'attempt-stale',
      readyPath, activatePath, runPath,
      providerArgv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'ran')`],
      launchAttempt,
      cwd,
      timeoutMs: 1_000,
      pollIntervalMs: 5,
    })).resolves.toEqual({ outcome: 'superseded' });
    expect(existsSync(providerMarker)).toBe(false);
    expect(existsSync(`${runPath}.launched`)).toBe(false);
  });

  it('blocks a gate superseded after activation but before provider spawn', async () => {
    const readyPath = join(cwd, 'superseded-ready.json');
    const activatePath = join(cwd, 'superseded-activate.json');
    const runPath = join(cwd, 'superseded-run.json');
    const providerMarker = join(cwd, 'superseded-provider-ran');
    const launchAttempt = await acceptedAttempt('worker-1', '%5', 'recovery-old', 6, 'attempt-old');
    const record = { recovery_id: 'recovery-old', worker_name: 'worker-1', replacement_generation: 6,
      pane_attempt_id: 'attempt-old', launch_attempt_id: launchAttempt.attempt_id, launch_nonce: launchAttempt.nonce,
      instance_id: INSTANCE_ID, written_at: new Date().toISOString() };
    writeFileSync(activatePath, JSON.stringify(record));

    const gate = runWorkerActivationGate({
      recoveryId: 'recovery-old', workerName: 'worker-1', replacementGeneration: 6, paneAttemptId: 'attempt-old',
      readyPath, activatePath, runPath,
      providerArgv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(providerMarker)}, 'ran')`],
      launchAttempt,
      cwd,
      timeoutMs: 2_000,
      pollIntervalMs: 5,
    });
    for (let index = 0; index < 200 && !existsSync(`${readyPath}.adoption-ready`); index++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(existsSync(`${readyPath}.adoption-ready`)).toBe(true);
    await prepareWorkerLaunchAttempt({
      cwd,
      teamName: launchAttempt.team_name,
      workerName: launchAttempt.worker_name,
      instanceId: INSTANCE_ID,
      paneId: '%6',
      provider: launchAttempt.provider,
      runtimeCliPath: launchAttempt.runtimeCliPath,
      context: { kind: 'recovery', recovery_id: 'recovery-new', replacement_generation: 7, pane_attempt_id: 'attempt-new' },
    });
    writeFileSync(runPath, JSON.stringify(record));

    await expect(gate).resolves.toEqual({ outcome: 'superseded' });
    expect(existsSync(providerMarker)).toBe(false);
    expect(existsSync(`${runPath}.launched`)).toBe(false);
  });

});

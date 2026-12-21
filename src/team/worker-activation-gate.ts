import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  buildProviderSpawnEnvironment,
  buildProviderSpawnInvocation,
  buildWorkerLaunchBootstrapSpec,
  materializeProviderSpawnInvocation,
  readProviderCompletionExitCode,
  withWorkerLaunchAttemptFence,
  WORKER_LAUNCH_RECOVERY_GATE_CONTAINED_ENV,
  type WorkerLaunchAttempt,
} from './worker-launch-ack.js';
import { captureOwnedProcessGroup, getProcessStartIdentitySync, isProcessAlive, terminateOwnedProcessTree } from '../platform/process-utils.js';
import { assertWorkerBinaryAttested, isWorkerBinaryAttestEnabled, type WorkerBinaryAttestation } from './binary-attestation.js';
export interface RecoveryActivationGate {
  recoveryId: string;
  workerName: string;
  replacementGeneration: number;
  paneAttemptId: string;
  readyPath: string;
  activatePath: string;
  runPath: string;
  launchAttempt?: WorkerLaunchAttempt;
  providerArgv: string[];
  agentType?: string;
  /** The worker type and binary identity attested at preflight; re-verified at the actual provider spawn. */
  binaryAttestation?: WorkerBinaryAttestation;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

export type RecoveryActivationGateResult =
  | { outcome: 'ran'; exitCode: number | null; signal: NodeJS.Signals | null }
  | { outcome: 'binary_attestation_failed'; error: string }
  | { outcome: 'activation_timeout' | 'run_timeout' | 'invalid_provider_argv' | 'provider_spawn_failed' | 'provider_cleanup_unverified' | 'superseded' };

interface GateRecord {
  recovery_id: string;
  worker_name: string;
  replacement_generation: number;
  pane_attempt_id: string;
  launch_attempt_id: string;
  launch_nonce: string;
  written_at: string;
}

async function writeAtomic(path: string, value: object): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(temporary, JSON.stringify(value), 'utf8');
  await rename(temporary, path);
}

/**
 * Waits for the record at `path`. A matching record at `stopPath` (the gate's terminal record) ends the wait
 * as `stopped`, distinct from a plain `timeout`: only the former proves the provider ended.
 */
export async function waitForRecoveryGateRecord(path: string, expected: Omit<GateRecord, 'written_at'>, timeoutMs: number, pollIntervalMs = 100, stopPath?: string): Promise<'matched' | 'stopped' | 'timeout'> {
  const matches = async (recordPath: string): Promise<boolean> => {
    try {
      const value = JSON.parse(await readFile(recordPath, 'utf8')) as Partial<GateRecord>;
      return value.recovery_id === expected.recovery_id && value.worker_name === expected.worker_name
        && value.replacement_generation === expected.replacement_generation && value.pane_attempt_id === expected.pane_attempt_id
        && value.launch_attempt_id === expected.launch_attempt_id && value.launch_nonce === expected.launch_nonce;
    } catch { return false; /* absent or incomplete publication; keep waiting */ }
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await matches(path)) return 'matched';
    if (stopPath && await matches(stopPath)) return 'stopped';
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }
  return 'timeout';
}

/**
 * Provider-independent activation barrier. The provider process is not created
 * until the runtime owner has first published activate and then run for this
 * exact pane attempt. Credentials are deliberately not written by this runner.
 */
export async function runWorkerActivationGate(gate: RecoveryActivationGate): Promise<RecoveryActivationGateResult> {
  const launchAttempt = gate.launchAttempt;
  const launchContext = launchAttempt?.context;
  if (!launchAttempt || launchContext?.kind !== 'recovery'
    || launchAttempt.worker_name !== gate.workerName
    || launchContext.recovery_id !== gate.recoveryId
    || launchContext.replacement_generation !== gate.replacementGeneration
    || launchContext.pane_attempt_id !== gate.paneAttemptId) return { outcome: 'superseded' };
  const expected: GateRecord = {
    recovery_id: gate.recoveryId,
    worker_name: gate.workerName,
    replacement_generation: gate.replacementGeneration,
    pane_attempt_id: gate.paneAttemptId,
    launch_attempt_id: launchAttempt.attempt_id,
    launch_nonce: launchAttempt.nonce,
    written_at: new Date().toISOString(),
  };
  const matchesTerminal = async (): Promise<boolean> => {
    try {
      const value = JSON.parse(await readFile(`${gate.runPath}.terminal`, 'utf8')) as Partial<GateRecord>;
      return value.recovery_id === expected.recovery_id && value.worker_name === expected.worker_name
        && value.replacement_generation === expected.replacement_generation && value.pane_attempt_id === expected.pane_attempt_id
        && value.launch_attempt_id === expected.launch_attempt_id && value.launch_nonce === expected.launch_nonce;
    } catch { return false; }
  };
  type RefusalOutcome = Exclude<RecoveryActivationGateResult['outcome'], 'ran' | 'binary_attestation_failed'>;
  const refuse = async (
    outcome: RefusalOutcome,
    extra: Record<string, unknown> = {},
  ): Promise<RecoveryActivationGateResult> => {
    try {
      await writeAtomic(`${gate.runPath}.terminal`, {
        ...expected,
        provider_pid: null,
        outcome,
        cleanup_verified: outcome !== 'provider_cleanup_unverified',
        ...extra,
        written_at: new Date().toISOString(),
      });
    } catch { /* owner may have already cleaned terminal attempt state */ }
    return { outcome };
  };
  if (gate.providerArgv.length === 0 || !gate.providerArgv[0]) return refuse('invalid_provider_argv');
  if (process.platform === 'win32') return refuse('provider_cleanup_unverified');
  const timeoutMs = gate.timeoutMs ?? 30_000;
  const pollIntervalMs = gate.pollIntervalMs ?? 100;
  await writeAtomic(gate.readyPath, expected);
  if (await waitForRecoveryGateRecord(gate.activatePath, expected, timeoutMs, pollIntervalMs) !== 'matched') return refuse('activation_timeout');
  // This marker proves the pane is gated and can be safely adopted by the owner.
  await writeAtomic(`${gate.readyPath}.adoption-ready`, { ...expected, written_at: new Date().toISOString() });
  if (await waitForRecoveryGateRecord(gate.runPath, expected, timeoutMs, pollIntervalMs) !== 'matched') return refuse('run_timeout');
  const fenced = await withWorkerLaunchAttemptFence(launchAttempt, async () => {
    const {
      OMC_RECOVERY_GATE_SPEC: _recoveryGateSpec,
      OMC_RECOVERY_GATE_SPEC_B64: _encodedRecoveryGateSpec,
      [WORKER_LAUNCH_RECOVERY_GATE_CONTAINED_ENV]: containedByBootstrap,
      ...providerProcessEnv
    } = process.env;
    const containedByDurableBootstrap = containedByBootstrap === '1';
    const providerEnv = { ...providerProcessEnv, ...gate.env };
    delete providerEnv[WORKER_LAUNCH_RECOVERY_GATE_CONTAINED_ENV];
    let invocation: Awaited<ReturnType<typeof materializeProviderSpawnInvocation>>;
    try {
      invocation = await materializeProviderSpawnInvocation(buildProviderSpawnInvocation(gate.providerArgv, process.platform, providerEnv), {
        superviseProcessTree: true,
        completionIdentity: buildWorkerLaunchBootstrapSpec(
          launchAttempt,
          gate.providerArgv,
          gate.cwd,
          { providerEnv },
        ),
      });
    } catch {
      return { outcome: 'provider_spawn_failed' as const };
    }
    // Revalidate at the actual provider-spawn boundary: the owner's check ran before this gate was
    // launched, and activation, adoption and service reconciliation can take long enough to swap the CLI.
    // A missing attestation is also a refusal while the switch is on: the launch must fail closed.
    if (gate.binaryAttestation !== undefined || isWorkerBinaryAttestEnabled()) {
      try {
        assertWorkerBinaryAttested(gate.agentType ?? 'worker', gate.binaryAttestation, true);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await invocation.cleanup().catch(() => undefined);
        const refusalTerminal = {
          ...expected,
          provider_pid: null,
          outcome: 'binary_attestation_failed',
          cleanup_verified: true,
          error: message,
          written_at: new Date().toISOString(),
        };
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            await writeAtomic(`${gate.runPath}.terminal`, refusalTerminal);
            break;
          } catch {
            if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1)));
          }
        }
        return { outcome: 'binary_attestation_failed' as const, error: message };
      }
    }
    const child = spawn(invocation.command, invocation.args, {
      cwd: gate.cwd,
      env: buildProviderSpawnEnvironment(providerEnv, invocation),
      stdio: 'inherit',
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      // A recovery gate already runs inside the durable worker-launch
      // bootstrap group. Keep the actual provider in that group so teardown's
      // group-absence proof covers the provider rather than only the gate.
      // Direct gate callers retain the pre-bootstrap detached cleanup path.
      detached: process.platform !== 'win32' && !containedByDurableBootstrap,
    });
    let settled = false;
    let providerPid: number | undefined;
    let providerStartIdentity: string | null = null;
    let providerProcessGroupId: number | undefined;
    let supervisedExitCode: number | null = null;
    let supervisorTimer: NodeJS.Timeout | undefined;
    let terminationResult: Promise<Awaited<ReturnType<typeof terminateOwnedProcessTree>>> | null = null;
    let finishCompletion!: (result: RecoveryActivationGateResult, terminal: Record<string, unknown>) => Promise<void>;
    const completion = new Promise<RecoveryActivationGateResult>(resolve => {
      const finish = async (
        result: RecoveryActivationGateResult,
        terminal: Record<string, unknown>,
      ) => {
        if (settled) return;
        settled = true;
        if (supervisorTimer) clearInterval(supervisorTimer);
        try {
          await writeAtomic(`${gate.runPath}.terminal`, { ...expected, provider_pid: child.pid ?? null, ...terminal,
            ...(providerProcessGroupId !== undefined ? { process_group_id: providerProcessGroupId } : {}),
            written_at: new Date().toISOString() });
        } catch { /* owner may have already cleaned terminal attempt state */ }
        await invocation.cleanup().catch(() => undefined);
        resolve(result);
      };
      finishCompletion = finish;
      child.once('exit', async (exitCode, signal) => {
        const effectiveExitCode = supervisedExitCode ?? exitCode;
        const effectiveSignal = supervisedExitCode === null ? signal : null;
        const cleanupVerified = terminationResult ? await terminationResult === 'terminated' : false;
        await finish(cleanupVerified
          ? { outcome: 'ran', exitCode: effectiveExitCode, signal: effectiveSignal }
          : { outcome: 'provider_cleanup_unverified' },
        { outcome: cleanupVerified ? 'exit' : 'cleanup_unverified', cleanup_verified: cleanupVerified,
          exit_code: effectiveExitCode, signal: effectiveSignal });
      });
      child.once('error', () => {
        void finish({ outcome: 'provider_spawn_failed' }, { outcome: 'error', cleanup_verified: false });
      });
    });
    const terminateProvider = async (): Promise<boolean> => {
      if (settled) return true;
      if (providerPid && providerStartIdentity) {
        terminationResult ??= terminateOwnedProcessTree({
          pid: providerPid,
          expectedStartIdentity: providerStartIdentity,
          deadlineAt: new Date(Date.now() + 2_000).toISOString(),
          force: true,
        });
        const terminated = await terminationResult === 'terminated';
        const completed = await new Promise<boolean>(resolve => {
          const timer = setTimeout(() => resolve(false), 2_000);
          void completion.then(result => {
            clearTimeout(timer);
            resolve(result.outcome !== 'provider_cleanup_unverified');
          });
        });
        return terminated && completed;
      }
      // Pre-identity creation-bound containment via the spawn handle.
      try {
        if (child.pid && process.platform !== 'win32') {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        } else {
          child.kill('SIGKILL');
        }
      } catch { /* already dead */ }
      const completed = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), 2_000);
        void completion.then(() => {
          clearTimeout(timer);
          resolve(true);
        });
        if (settled) { clearTimeout(timer); resolve(true); }
      });
      return completed;
    };
    const cleanupSignals: NodeJS.Signals[] = ['SIGHUP', 'SIGINT', 'SIGTERM'];
    const onGateSignal = () => { void terminateProvider(); };
    const ownsSignalLifecycle = Boolean(process.env.OMC_RECOVERY_GATE_SPEC || process.env.OMC_RECOVERY_GATE_SPEC_B64);
    if (ownsSignalLifecycle) {
      for (const signal of cleanupSignals) process.once(signal, onGateSignal);
      void completion.finally(() => {
        for (const signal of cleanupSignals) process.removeListener(signal, onGateSignal);
      });
    }

    const spawned = await new Promise<boolean>(resolve => {
      child.once('spawn', () => resolve(true));
      child.once('error', () => resolve(false));
    });
    if (!spawned) {
      const failed = await completion;
      await invocation.cleanup();
      return failed.outcome === 'provider_spawn_failed'
        ? { outcome: 'provider_spawn_failed' as const }
        : failed;
    }
    try {
      // Bind identity IMMEDIATELY after spawn, before any await that races exit/PID reuse.
      providerPid = child.pid;
      providerStartIdentity = providerPid ? getProcessStartIdentitySync(providerPid) : null;
      providerProcessGroupId = providerPid ? captureOwnedProcessGroup(providerPid)?.processGroupId : undefined;
      if (!providerPid || !providerStartIdentity || settled || !isProcessAlive(providerPid)) {
        if (!await terminateProvider()) return { outcome: 'provider_cleanup_unverified' as const };
        return { outcome: 'provider_spawn_failed' as const };
      }
      if (!providerProcessGroupId) {
        if (!await terminateProvider()) return { outcome: 'provider_cleanup_unverified' as const };
        return { outcome: 'provider_spawn_failed' as const };
      }
      if (containedByDurableBootstrap) {
        const gateProcessGroupId = captureOwnedProcessGroup(process.pid)?.processGroupId;
        if (!gateProcessGroupId || gateProcessGroupId !== providerProcessGroupId) {
          if (!await terminateProvider()) return { outcome: 'provider_cleanup_unverified' as const };
          return { outcome: 'provider_cleanup_unverified' as const };
        }
      }
      await new Promise(resolve => setTimeout(resolve, 150));
      if (settled) return await completion;
      const reboundIdentity = getProcessStartIdentitySync(providerPid);
      if (!reboundIdentity || reboundIdentity !== providerStartIdentity || !isProcessAlive(providerPid)) {
        if (!await terminateProvider()) return { outcome: 'provider_cleanup_unverified' as const };
        return { outcome: 'provider_spawn_failed' as const };
      }
      if (invocation.completionPath && await readFile(invocation.completionPath, 'utf8').then(() => true).catch(() => false)) {
        const exitCode = await readProviderCompletionExitCode(
          invocation.completionPath,
          invocation.completionBinding,
        );
        if (exitCode !== undefined) supervisedExitCode = exitCode;
        if (!await terminateProvider()) return { outcome: 'provider_cleanup_unverified' as const };
        return { outcome: 'provider_spawn_failed' as const };
      }
      await writeAtomic(`${gate.runPath}.launched`, {
        ...expected,
        provider_pid: providerPid,
        provider_start_identity: providerStartIdentity,
        process_group_id: providerProcessGroupId,
        written_at: new Date().toISOString(),
        ...(invocation.completionPath ? { supervisor_completion_path: invocation.completionPath } : {}),
      });
      if (invocation.completionPath) {
        let pollingCompletion = false;
        supervisorTimer = setInterval(() => {
          if (pollingCompletion || settled || !providerStartIdentity || !providerPid) return;
          pollingCompletion = true;
          void readFile(invocation.completionPath!, 'utf8').then(async () => {
            const exitCode = await readProviderCompletionExitCode(
              invocation.completionPath!,
              invocation.completionBinding,
            );
            if (exitCode === undefined) return;
            supervisedExitCode = exitCode;
            const cleaned = await terminateProvider();
            if (!cleaned && !settled) {
              await finishCompletion({ outcome: 'provider_cleanup_unverified' },
                { outcome: 'cleanup_unverified', cleanup_verified: false, exit_code: exitCode, signal: null });
            }
          }).catch(() => undefined).finally(() => { pollingCompletion = false; });
        }, pollIntervalMs);
        supervisorTimer.unref();
      }
      return { completion };
    } catch {
      if (!await terminateProvider()) return { outcome: 'provider_cleanup_unverified' as const };
      return { outcome: 'provider_spawn_failed' as const };
    }
  });
  if (!fenced.ok) return { outcome: 'superseded' };
  if ('completion' in fenced.value) {
    if (!fenced.value.completion) return refuse('provider_spawn_failed');
    return await fenced.value.completion;
  }
  if (fenced.value.outcome !== 'superseded' && fenced.value.outcome !== 'ran'
    && fenced.value.outcome !== 'binary_attestation_failed' && !await matchesTerminal()) {
    return refuse(fenced.value.outcome);
  }
  return fenced.value;
}

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { absPath, TeamPaths } from '../state-paths.js';
import { wakeTeam } from '../team-wake.js';
import { setRuntimeOwnerRecoveryClient, type RuntimeOwnerRecoveryClient } from '../runtime-v2.js';
import {
  awaitWorkerLaunchAcknowledgement,
  awaitWorkerLaunchProviderStarted,
  buildWorkerLaunchBootstrapSpec,
  prepareWorkerLaunchAttempt,
  retireAndCleanupCurrentWorkerLaunchAttempt,
  runWorkerLaunchBootstrap,
} from '../worker-launch-ack.js';
import type { RecoverDeadWorkerV2Result, TeamConfig, WorkerInfo, WorkerParked } from '../types.js';

// These tests run real child processes and real launch-attempt files, so they are skipped on Windows.
describe.skipIf(process.platform === 'win32')('wakeTeam on real launch records', () => {
  const teamName = 'wake-real-team';
  const INSTANCE = '44444444-4444-4444-8444-444444444444';
  const NOW = '2026-12-31T06:00:00.000Z';
  const DEAD_OWNER = { pid: 999_999, process_started_at: 'linux:1' };
  const RUNTIME_CLI = '/wake-real/runtime-cli.cjs';

  let cwd: string;
  let previousHome: string | undefined;
  let previousSession: string | undefined;
  let previousRuntimeCli: string | undefined;
  let previousPreflight: string | undefined;

  const configPath = (): string => absPath(cwd, TeamPaths.config(teamName));

  function worker(name: string, index: number, fields: Partial<WorkerInfo> = {}): WorkerInfo {
    return { name, index, role: 'executor', assigned_tasks: [], worker_cli: 'claude', ...fields };
  }

  function parked(fields: Partial<WorkerParked> = {}): WorkerParked {
    return {
      pane_id: '%1', reason: 'sleep', interrupted: false, parked_at: NOW,
      conversation: { provider: 'claude', session_id: 's-1', transcript_path: null }, ...fields,
    };
  }

  function writeConfig(workers: WorkerInfo[]): void {
    const config: TeamConfig = {
      name: teamName,
      instance_id: INSTANCE,
      lifecycle_state: 'active',
      task: 'wake real test',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: workers.length,
      max_workers: 20,
      workers,
      created_at: NOW,
      tmux_session: `${teamName}:0`,
      leader_session_id: 'session-1',
      next_task_id: 1,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      state_revision: 1,
      sleep: { phase: 'asleep', reason: 'user', owner: DEAD_OWNER, requested_at: NOW, updated_at: NOW },
    };
    mkdirSync(join(configPath(), '..'), { recursive: true });
    writeFileSync(configPath(), JSON.stringify(config));
  }

  function readConfigFile(): TeamConfig {
    return JSON.parse(readFileSync(configPath(), 'utf8')) as TeamConfig;
  }

  // Every return attempt fails at once, so the recovery itself is never run; only the proof of the provider's death is read.
  const failingClient: RuntimeOwnerRecoveryClient = {
    requestRuntimeOwnerRecovery: async (input): Promise<RecoverDeadWorkerV2Result> => ({
      outcome: 'failed', committed: false, error: 'launch_descriptor_unresolvable', requestId: input.requestId,
      recoveryId: 'rec-real', teamName: input.teamName, workerName: input.workerName, updatedAt: NOW,
    }),
  };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'team-wake-real-'));
    previousHome = process.env.HOME;
    previousSession = process.env.CLAUDE_CODE_SESSION_ID;
    previousRuntimeCli = process.env.OMC_RUNTIME_CLI_PATH;
    previousPreflight = process.env.OMC_TEAM_PREFLIGHT;
    process.env.HOME = cwd;
    delete process.env.CLAUDE_CODE_SESSION_ID;
    delete process.env.OMC_TEAM_PREFLIGHT;
    // The launch record stores the runtime path it was prepared with; the wake must read it back with the same value.
    process.env.OMC_RUNTIME_CLI_PATH = RUNTIME_CLI;
    setRuntimeOwnerRecoveryClient(failingClient);
  });

  afterEach(() => {
    setRuntimeOwnerRecoveryClient(undefined);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = previousSession;
    if (previousRuntimeCli === undefined) delete process.env.OMC_RUNTIME_CLI_PATH;
    else process.env.OMC_RUNTIME_CLI_PATH = previousRuntimeCli;
    if (previousPreflight === undefined) delete process.env.OMC_TEAM_PREFLIGHT;
    else process.env.OMC_TEAM_PREFLIGHT = previousPreflight;
    rmSync(cwd, { recursive: true, force: true });
  });

  it('proves a provider dead from its launch record after the cleanup of that launch, and moves the pane to the parked record', async () => {
    // A launch on pane %5 whose provider exits, then retired the way a restart retires it: the current pointer is removed.
    const attempt = await prepareWorkerLaunchAttempt({
      cwd, teamName, workerName: 'worker-1', instanceId: INSTANCE, paneId: '%5', provider: 'claude', runtimeCliPath: RUNTIME_CLI,
    });
    // The provider lives until the test creates the stop file after the start is confirmed, so it cannot exit inside the start window.
    const stopPath = join(cwd, `${teamName}-provider-stop`);
    const providerScript = [
      "const fs=require('node:fs')",
      `const stopPath=${JSON.stringify(stopPath)}`,
      'const deadline=Date.now()+30000',
      'const timer=setInterval(()=>{if(fs.existsSync(stopPath)){clearInterval(timer);process.exit(0)}if(Date.now()>deadline){clearInterval(timer);process.exit(2)}},10)',
    ].join(';');
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(attempt, [process.execPath, '-e', providerScript], cwd));
    try {
      await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 5_000, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
      await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 5_000, pollIntervalMs: 5 })).resolves.toBe(true);
      writeFileSync(stopPath, 'stop');
      await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran', exitCode: 0 });
    } finally {
      writeFileSync(stopPath, 'stop');
      await bootstrap.catch(() => undefined);
    }
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'test_retired_before_wake', async () => true)).resolves.toBe(true);

    // The record keeps the attempt and its pane; the parked pane is an older one that no longer belongs to the worker.
    writeConfig([worker('worker-1', 1, {
      parked: parked({ pane_id: '%1' }),
      pane_id: '%5',
      launch_attempt_id: attempt.attempt_id,
    })]);

    const result = await wakeTeam(teamName, cwd);

    const saved = readConfigFile().workers[0]!;
    expect(saved).not.toHaveProperty('pane_id');
    expect(saved.parked).toMatchObject({ pane_id: '%5', conversation: { provider: 'claude', session_id: 's-1', transcript_path: null } });
    expect(result.code).toBe(4);
    expect(result.report?.workers[0]).toMatchObject({ outcome: 'not_returned', reason: 'launch_descriptor_unresolvable' });
  });
});

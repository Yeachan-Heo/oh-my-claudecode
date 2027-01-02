import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync as rawMkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  buildCliOutput,
  buildTerminalCliResult,
  captureTerminalCliResult,
  handleRecoverDeadWorkerV2Owner,
  fenceAllDeadRecoveryExpiry,
  hasPendingRecoveryAdmissionBeforeDeadline,
  hasPendingRecoveryIntentBeforeDeadline,
  updateAllDeadRecoveryGrace,
  isTerseFinalSummary,
  processPendingRecoveryIntents,
  refreshRuntimeWorkerPaneIds,
  classifyAllDeadRecoveryEvidence,
  readTaskOutputFallback,
  writeResultArtifact,
  runPersistentRecoveryOwnerLoop,
  finalizeRuntimeShutdown,
  createRuntimeStartupShutdownBarrier,
  runWorkerLaunchFromEnvironment,
  selectRuntimeCliMode,
  settleRecoveryOwnerBeforeExit,
} from '../runtime-cli.js';
import { aliasActiveRecoveryRequest, canonicalRecoveryPayloadHash, readRecoveryOutcome, reserveRecoveryRequest, writeRecoveryFinal } from '../recovery-request-store.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { reserveTeamInstance } from '../team-instance.js';
import { leaderInboxPath } from '../leader-inbox.js';
import { currentProcessStartIdentity } from '../team-owner-epoch.js';
import type { RecoveryCallerEnvironment, RecoveryIntentRecord, RecoveryRaiserIdentity } from '../runtime-owner-client.js';

let fixtureRoot: string | undefined;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_INSTANCE_ID = '44444444-4444-4444-8444-444444444444';

function mkdtempSync(prefix: string): string {
  const root = rawMkdtempSync(prefix);
  if (!fixtureRoot) {
    fixtureRoot = root;
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    delete process.env.OMC_STATE_DIR;
  }
  return root;
}

beforeEach(() => { fixtureRoot = undefined; });
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousStateDir;
  fixtureRoot = undefined;
  previousHome = undefined;
  previousUserProfile = undefined;
  previousStateDir = undefined;
});

describe('runtime-cli v2 shutdown publication', () => {
  it('captures an instance-bound snapshot before shutdown and publishes it afterward', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-shutdown-order-'));
    try {
      const teamName = 'shutdown-order';
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const stateRoot = join(cwd, '.omc', 'state', 'team', teamName);
      const tasksDir = join(stateRoot, 'tasks');
      mkdirSync(tasksDir, { recursive: true });
      writeFileSync(join(stateRoot, 'manifest.json'), JSON.stringify({
        schema_version: 2,
        name: teamName,
        instance_id: INSTANCE_ID,
      }), 'utf-8');
      writeFileSync(join(tasksDir, '1.json'), JSON.stringify({
        id: '1',
        status: 'completed',
        result: 'pre-shutdown task result',
      }), 'utf-8');

      const phases: string[] = [];
      let published: { instanceId?: string; taskResults: Array<{ taskId: string; status: string; summary: string }> } | undefined;
      const completing = finalizeRuntimeShutdown(
        async () => {
          phases.push('collect');
          return buildCliOutput(stateRoot, teamName, 'completed', 1, Date.now() - 1_000, INSTANCE_ID);
        },
        async () => {
          phases.push('shutdown');
          rmSync(stateRoot, { recursive: true, force: true });
        },
        async output => {
          phases.push('publish');
          published = output;
        },
        { teamName, cwd, instanceId: INSTANCE_ID },
      );

      const output = await completing;
      expect(phases).toEqual(['collect', 'shutdown', 'publish']);
      expect(existsSync(stateRoot)).toBe(false);
      expect(output.taskResults).toEqual([
        { taskId: '1', status: 'completed', summary: 'pre-shutdown task result' },
      ]);
      expect(output.instanceId).toBe(INSTANCE_ID);
      expect(published?.instanceId).toBe(INSTANCE_ID);
      expect(published?.taskResults).toEqual(output.taskResults);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('captures terminal output only under the reserved instance authority', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-terminal-snapshot-'));
    try {
      const teamName = 'terminal-snapshot';
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const stateRoot = join(cwd, '.omc', 'state', 'team', teamName);
      mkdirSync(join(stateRoot, 'tasks'), { recursive: true });
      writeFileSync(join(stateRoot, 'manifest.json'), JSON.stringify({
        schema_version: 2,
        name: teamName,
        instance_id: INSTANCE_ID,
      }), 'utf-8');
      writeFileSync(join(stateRoot, 'tasks', '1.json'), JSON.stringify({
        id: '1',
        status: 'completed',
        result: 'snapshot result',
      }), 'utf-8');

      const result = await captureTerminalCliResult(
        cwd,
        stateRoot,
        teamName,
        'complete',
        1,
        Date.now() - 1_000,
        INSTANCE_ID,
      );

      expect(result.output.instanceId).toBe(INSTANCE_ID);
      expect(result.output.taskResults).toEqual([
        { taskId: '1', status: 'completed', summary: 'snapshot result' },
      ]);
      expect(result.exitCode).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('holds signal-triggered shutdown until startup ownership settles', async () => {
    const barrier = createRuntimeStartupShutdownBarrier();
    barrier.requestShutdown();
    let released = false;
    const waiting = barrier.waitForStartup().then(() => { released = true; });
    await Promise.resolve();
    expect(barrier.isShutdownRequested()).toBe(true);
    expect(released).toBe(false);
    barrier.settleStartup();
    await waiting;
    expect(released).toBe(true);
  });

  it('does not publish a terminal result when shutdown cleanup fails', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-shutdown-failure-'));
    try {
      const teamName = 'shutdown-failure';
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const phases: string[] = [];
      await expect(finalizeRuntimeShutdown(
        async () => { phases.push('collect'); return { status: 'failed' }; },
        async () => { phases.push('shutdown'); throw new Error('team_shutdown_provider_cleanup_unverified:worker-1'); },
        async () => { phases.push('publish'); },
        { teamName, cwd, instanceId: INSTANCE_ID },
      )).rejects.toThrow('team_shutdown_provider_cleanup_unverified:worker-1');
      expect(phases).toEqual(['collect', 'shutdown']);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

});
describe('runtime-cli worker launch bootstrap', () => {
  it('rejects malformed launch JSON without echoing its secret payload', async () => {
    process.env.OMC_WORKER_LAUNCH_SPEC = '{"provider_argv":["codex","--token","SUPERSECRET"],';
    try {
      await expect(runWorkerLaunchFromEnvironment()).rejects.toThrow('worker_launch_invalid_spec_json');
    } finally {
      delete process.env.OMC_WORKER_LAUNCH_SPEC;
    }
  });

  it('fails closed when inline and descriptor launch-spec sources conflict', async () => {
    process.env.OMC_WORKER_LAUNCH_SPEC = '{}';
    process.env.OMC_WORKER_LAUNCH_SPEC_FILE = join(tmpdir(), 'conflicting-worker-launch.json');
    try {
      await expect(runWorkerLaunchFromEnvironment()).rejects.toThrow('worker_launch_spec_source_conflict');
    } finally {
      delete process.env.OMC_WORKER_LAUNCH_SPEC;
      delete process.env.OMC_WORKER_LAUNCH_SPEC_FILE;
    }
  });

  it('fails closed when the attempt-owned descriptor is missing', async () => {
    process.env.OMC_WORKER_LAUNCH_SPEC_FILE = join(tmpdir(), 'missing-worker-launch.json');
    try {
      await expect(runWorkerLaunchFromEnvironment()).rejects.toThrow('worker_launch_descriptor_missing');
    } finally {
      delete process.env.OMC_WORKER_LAUNCH_SPEC_FILE;
    }
  });

  it('prioritizes explicit worker launch and recovery gate modes over inherited owner state', () => {
    const inheritedOwner = { OMC_RECOVERY_OWNER_INPUT: '{"requestId":"stale"}' };

    expect(selectRuntimeCliMode(['node', 'runtime-cli.cjs', '--worker-launch'], inheritedOwner)).toBe('worker-launch');
    expect(selectRuntimeCliMode(['node', 'runtime-cli.cjs', '--recovery-gate'], inheritedOwner)).toBe('recovery-gate');
    expect(selectRuntimeCliMode(['node', 'runtime-cli.cjs'], inheritedOwner)).toBe('recovery-owner');
  });
});

describe('runtime-cli result artifact writer', () => {
  it('writes result artifact via tmp+rename with required fields', async () => {
    const jobsDir = mkdtempSync(join(tmpdir(), 'runtime-cli-artifact-'));
    const jobId = 'job-123';
    const finishedAt = '2026-03-02T12:00:00.000Z';
    try {
      await writeResultArtifact(
        {
          status: 'completed',
          teamName: 'team-a',
          instanceId: INSTANCE_ID,
          taskResults: [{ taskId: '1', status: 'completed', summary: 'ok' }],
          duration: 1.25,
          workerCount: 2,
        },
        finishedAt,
        jobId,
        jobsDir,
      );

      const resultPath = join(jobsDir, `${jobId}-result.json`);
      const tmpPath = `${resultPath}.tmp`;

      expect(existsSync(resultPath)).toBe(true);
      expect(existsSync(tmpPath)).toBe(false);

      const payload = JSON.parse(readFileSync(resultPath, 'utf-8')) as Record<string, unknown>;
      expect(payload.status).toBe('completed');
      expect(payload.teamName).toBe('team-a');
      expect(payload.instanceId).toBe(INSTANCE_ID);
      expect(payload.duration).toBe(1.25);
      expect(payload.workerCount).toBe(2);
      expect(payload.finishedAt).toBe(finishedAt);
      expect(Array.isArray(payload.taskResults)).toBe(true);
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  it('no-ops when job id or jobs dir is missing', async () => {
    const jobsDir = mkdtempSync(join(tmpdir(), 'runtime-cli-artifact-noop-'));
    try {
      await writeResultArtifact(
        {
          status: 'failed',
          teamName: 'team-b',
          instanceId: INSTANCE_ID,
          taskResults: [],
          duration: 0.1,
          workerCount: 1,
        },
        '2026-03-02T12:00:00.000Z',
        undefined,
        jobsDir,
      );
      expect(existsSync(join(jobsDir, 'undefined-result.json'))).toBe(false);
      expect(readdirSync(jobsDir)).toEqual([]);
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  it('no-ops when jobs dir is missing even if job id is provided', async () => {
    const jobsDir = mkdtempSync(join(tmpdir(), 'runtime-cli-artifact-missing-dir-'));
    const previousJobsDir = process.env.OMC_JOBS_DIR;
    delete process.env.OMC_JOBS_DIR;
    try {
      await writeResultArtifact(
        {
          status: 'completed',
          teamName: 'team-c',
          instanceId: INSTANCE_ID,
          taskResults: [{ taskId: '1', status: 'completed', summary: 'ok' }],
          duration: 0.2,
          workerCount: 1,
        },
        '2026-03-02T12:00:00.000Z',
        'job-999',
        undefined,
      );

      expect(readdirSync(jobsDir)).toEqual([]);
    } finally {
      if (previousJobsDir === undefined) delete process.env.OMC_JOBS_DIR;
      else process.env.OMC_JOBS_DIR = previousJobsDir;
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  it('rejects result publication without a valid instance identity', async () => {
    const jobsDir = mkdtempSync(join(tmpdir(), 'runtime-cli-artifact-invalid-identity-'));
    try {
      await expect(writeResultArtifact(
        {
          status: 'completed',
          teamName: 'team-invalid',
          instanceId: 'not-a-uuid',
          taskResults: [],
          duration: 0,
          workerCount: 0,
        },
        '2026-03-02T12:00:00.000Z',
        'omc-invalid',
        jobsDir,
      )).rejects.toThrow('result_artifact_instance_identity_missing');
      expect(readdirSync(jobsDir)).toEqual([]);
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });
});

describe('runtime-cli terminal preservation helper', () => {
  it('preserves team state for completed terminal output', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-terminal-complete-'));
    try {
      const teamName = 'runtime-cli-preserve-complete';
      const stateRoot = join(cwd, '.omc', 'state', 'team', teamName);
      const tasksDir = join(stateRoot, 'tasks');
      mkdirSync(tasksDir, { recursive: true });
      writeFileSync(
        join(tasksDir, '1.json'),
        JSON.stringify({
          id: '1',
          status: 'completed',
          result: 'PASS: complete without shutdown',
        }),
        'utf-8',
      );

      const result = buildTerminalCliResult(stateRoot, teamName, 'complete', 1, Date.now() - 1_000, INSTANCE_ID);

      expect(existsSync(stateRoot)).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.output.status).toBe('completed');
      expect(result.output.teamName).toBe(teamName);
      expect(result.output.instanceId).toBe(INSTANCE_ID);
      expect(result.output.taskResults).toEqual([
        {
          taskId: '1',
          status: 'completed',
          summary: 'PASS: complete without shutdown',
        },
      ]);
      expect(result.notice).toContain('preserving team state');
      expect(result.notice).toContain(`omc team shutdown ${teamName}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('reports cancelled terminal phases without deleting team state', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-terminal-cancelled-'));
    try {
      const teamName = 'runtime-cli-preserve-cancelled';
      const stateRoot = join(cwd, '.omc', 'state', 'team', teamName);
      const tasksDir = join(stateRoot, 'tasks');
      mkdirSync(tasksDir, { recursive: true });
      writeFileSync(
        join(tasksDir, '1.json'),
        JSON.stringify({
          id: '1',
          status: 'blocked',
          summary: 'team stopped for inspection',
        }),
        'utf-8',
      );

      const result = buildTerminalCliResult(stateRoot, teamName, 'cancelled', 1, Date.now() - 1_000, INSTANCE_ID);

      expect(existsSync(stateRoot)).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.output.status).toBe('failed');
      expect(result.output.teamName).toBe(teamName);
      expect(result.output.instanceId).toBe(INSTANCE_ID);
      expect(result.output.taskResults).toEqual([
        {
          taskId: '1',
          status: 'blocked',
          summary: 'team stopped for inspection',
        },
      ]);
      expect(result.notice).toContain('phase=cancelled');
      expect(result.notice).toContain(`omc team shutdown ${teamName}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('runtime-cli terse-final output fallback', () => {
  function seedTask(
    cwd: string,
    teamName: string,
    task: { id: string; status?: string; result?: string; summary?: string },
  ): string {
    const stateRoot = join(cwd, '.omc', 'state', 'team', teamName);
    const tasksDir = join(stateRoot, 'tasks');
    mkdirSync(tasksDir, { recursive: true });
    writeFileSync(
      join(tasksDir, `${task.id}.json`),
      JSON.stringify({ status: 'completed', ...task }),
      'utf-8',
    );
    return stateRoot;
  }

  function writeOutputFile(cwd: string, teamName: string, taskId: string, content: string): void {
    const outputsDir = join(cwd, '.omc', 'outputs');
    mkdirSync(outputsDir, { recursive: true });
    const suffix = Math.random().toString(36).slice(2, 8);
    writeFileSync(
      join(outputsDir, `team-${teamName}-task-${taskId}-${Date.now()}-${suffix}.md`),
      content,
      'utf-8',
    );
  }

  describe('isTerseFinalSummary', () => {
    it('treats empty / whitespace-only finals as terse', () => {
      expect(isTerseFinalSummary('')).toBe(true);
      expect(isTerseFinalSummary('   \n\t ')).toBe(true);
    });

    it('treats bare acknowledgements as terse regardless of punctuation/case', () => {
      expect(isTerseFinalSummary('Done.')).toBe(true);
      expect(isTerseFinalSummary('ready')).toBe(true);
      expect(isTerseFinalSummary('OK!')).toBe(true);
      expect(isTerseFinalSummary('Task complete.')).toBe(true);
    });

    it('preserves substantive finals', () => {
      expect(isTerseFinalSummary('PASS: complete without shutdown')).toBe(false);
      expect(isTerseFinalSummary('Done refactoring the auth module; added 3 tests.')).toBe(false);
    });
  });

  describe('readTaskOutputFallback', () => {
    it('returns null when the outputs directory is missing', () => {
      const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-fallback-none-'));
      try {
        expect(
          readTaskOutputFallback(join(cwd, '.omc', 'outputs'), 'team-x', '1'),
        ).toBeNull();
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it('does not match a different task whose id is a prefix', () => {
      const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-fallback-prefix-'));
      try {
        writeOutputFile(cwd, 'team-x', '10', 'output for task ten');
        expect(
          readTaskOutputFallback(join(cwd, '.omc', 'outputs'), 'team-x', '1'),
        ).toBeNull();
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  });

  it('substitutes the task output file when the final is empty', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-fallback-empty-'));
    try {
      const teamName = 'fallback-empty';
      const stateRoot = seedTask(cwd, teamName, { id: '1', status: 'completed', result: '' });
      writeOutputFile(cwd, teamName, '1', 'Implemented the parser fix and added regression coverage.');

      const output = buildCliOutput(stateRoot, teamName, 'completed', 1, Date.now() - 1_000, INSTANCE_ID);

      expect(output.taskResults).toEqual([
        {
          taskId: '1',
          status: 'completed',
          summary: 'Implemented the parser fix and added regression coverage.',
        },
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('substitutes the task output file when the final is a terse ack', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-fallback-ack-'));
    try {
      const teamName = 'fallback-ack';
      const stateRoot = seedTask(cwd, teamName, { id: '2', status: 'completed', result: 'Done.' });
      writeOutputFile(cwd, teamName, '2', 'Detailed worker report with real findings.');

      const output = buildCliOutput(stateRoot, teamName, 'completed', 1, Date.now() - 1_000, INSTANCE_ID);

      expect(output.taskResults[0]?.summary).toBe('Detailed worker report with real findings.');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('preserves a substantive final even when an output file exists', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-fallback-preserve-'));
    try {
      const teamName = 'fallback-preserve';
      const stateRoot = seedTask(cwd, teamName, {
        id: '3',
        status: 'completed',
        result: 'PASS: complete without shutdown',
      });
      writeOutputFile(cwd, teamName, '3', 'Some other longer output that must NOT override the final.');

      const output = buildCliOutput(stateRoot, teamName, 'completed', 1, Date.now() - 1_000, INSTANCE_ID);

      expect(output.taskResults[0]?.summary).toBe('PASS: complete without shutdown');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('leaves a terse final untouched when no output file is available', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-fallback-missing-'));
    try {
      const teamName = 'fallback-missing';
      const stateRoot = seedTask(cwd, teamName, { id: '4', status: 'completed', result: 'Done.' });

      const output = buildCliOutput(stateRoot, teamName, 'completed', 1, Date.now() - 1_000, INSTANCE_ID);

      expect(output.taskResults[0]?.summary).toBe('Done.');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('runtime-cli recovery pane refresh', () => {
  it('includes a committed replacement pane in cleanup evidence and never treats it as dead while alive or unknown', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-pane-refresh-'));
    try {
      const teamName = 'replacement-team';
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify({
        name: teamName,
        instance_id: INSTANCE_ID,
        worker_count: 1,
        workers: [{ name: 'worker-1', index: 1, pane_id: '%replacement', launch_attempt_id: 'attempt-replacement' }],
        agent_type: 'claude',
        created_at: new Date().toISOString(),
        tmux_session: `${teamName}:0`,
        state_revision: 2,
      }));
      const runtime = { workerPaneIds: ['%startup'] };

      const refresh = await refreshRuntimeWorkerPaneIds(runtime, teamName, cwd, INSTANCE_ID);

      expect(refresh).toEqual({ authoritativePaneIds: ['%replacement'], allWorkerPaneIdsKnown: true });
      expect(runtime.workerPaneIds).toEqual(['%startup', '%replacement']);
      expect(classifyAllDeadRecoveryEvidence(refresh!, [{ liveness: 'alive' }] as never, true)).not.toBe('all_dead');
      expect(classifyAllDeadRecoveryEvidence(refresh!, [{ liveness: 'unknown' }] as never, true)).not.toBe('all_dead');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('rejects authoritative pane refresh from a replacement instance', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-pane-mismatch-'));
    try {
      const teamName = 'replacement-mismatch';
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify({
        name: teamName,
        instance_id: OTHER_INSTANCE_ID,
        worker_count: 1,
        workers: [{ name: 'worker-1', index: 1, pane_id: '%replacement', launch_attempt_id: 'attempt-replacement' }],
        agent_type: 'claude',
        created_at: new Date().toISOString(),
        tmux_session: `${teamName}:0`,
        state_revision: 2,
      }));

      await expect(refreshRuntimeWorkerPaneIds(
        { workerPaneIds: [] },
        teamName,
        cwd,
        INSTANCE_ID,
      )).rejects.toThrow('team_instance_identity_mismatch');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('runtime-cli recovery intent cleanup', () => {
  function seedFinal(cwd: string, requestId: string, recoveryId: string): void {
    writeRecoveryFinal(cwd, {
      schema_version: 1,
      kind: 'final',
      request_id: requestId,
      recovery_id: recoveryId,
      team_name: 'intent-team',
      worker_name: 'worker-1',
      outcome: 'failed',
      result: { outcome: 'failed', committed: false, error: 'worker_not_found', requestId, recoveryId,
        teamName: 'intent-team', workerName: 'worker-1', updatedAt: new Date().toISOString() },
      error: { code: 'worker_not_found', commit_uncertain: false },
      continuation: 'none',
      adoption: 'not_started',
      services: 'terminal_degraded',
      manifest: 'repair_required',
      completed_at: new Date().toISOString(),
      expires_at: '2099-01-01T00:00:00.000Z',
    });
  }

  async function seedIntent(cwd: string, requestId: string, recoveryId: string, resumeConversation = false): Promise<string> {
    const stateRoot = join(cwd, '.omc', 'state', 'team', 'intent-team');
    if (!existsSync(stateRoot)) {
      await reserveTeamInstance({ teamName: 'intent-team', cwd, instanceId: INSTANCE_ID });
    }
    const configPath = join(stateRoot, 'config.json');
    if (!existsSync(configPath)) {
      mkdirSync(stateRoot, { recursive: true });
      writeFileSync(configPath, JSON.stringify({
        name: 'intent-team',
        instance_id: INSTANCE_ID,
      }), 'utf-8');
    }
    const workspaceHash = createHash('sha256').update(cwd).digest('hex');
    const payload = {
      operation: 'recover-worker' as const,
      workspaceHash,
      teamName: 'intent-team',
      workerName: 'worker-1',
      instanceId: INSTANCE_ID,
    };
    reserveRecoveryRequest(cwd, requestId, payload, recoveryId);
    const path = absPath(cwd, TeamPaths.recoveryIntent('intent-team', recoveryId));
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ schema_version: 1, kind: 'recover-worker', request_id: requestId,
      recovery_id: recoveryId, operation: payload.operation, workspace_hash: workspaceHash,
      payload_hash: canonicalRecoveryPayloadHash(payload), team_name: 'intent-team', worker_name: 'worker-1',
      instance_id: INSTANCE_ID,
      ...(resumeConversation ? { resume_conversation: true } : {}),
      created_at: new Date().toISOString() }));
    return path;
  }

  async function seedExpiredAllDeadGrace(
    cwd: string,
    deadline: number,
    instanceId: string = INSTANCE_ID,
  ): Promise<string> {
    await reserveTeamInstance({ teamName: 'intent-team', cwd, instanceId });
    const configPath = absPath(cwd, TeamPaths.config('intent-team'));
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ name: 'intent-team', instance_id: instanceId, worker_count: 0, workers: [], agent_type: 'claude',
      created_at: new Date().toISOString(), tmux_session: 'intent-team:0', lifecycle_state: 'active', state_revision: 4,
      all_dead_recovery: { detected_at: new Date(deadline - 300_000).toISOString(), deadline_at: new Date(deadline).toISOString(), state_revision: 4 } }));
    return configPath;
  }

  function seedPredeadlineReservation(cwd: string, requestId: string, recoveryId: string, deadline: number): { path: string; repairedBytes: string } {
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName: 'intent-team',
      workerName: 'worker-1', instanceId: INSTANCE_ID }, recoveryId);
    const path = absPath(cwd, TeamPaths.recoveryRequestPending(requestId));
    const repairedBytes = readFileSync(path, 'utf8').replace(/"created_at":"[^"]+"/,
      `"created_at":"${new Date(deadline - 1_000).toISOString()}"`);
    return { path, repairedBytes };
  }

  function seedPendingAdmission(
    cwd: string,
    requestId: string,
    recoveryId: string,
    teamName: string,
    instanceId: string,
    deadline: number,
  ): { path: string; bytes: string } {
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId,
    }, recoveryId);
    const path = absPath(cwd, TeamPaths.recoveryRequestPending(requestId));
    const bytes = readFileSync(path, 'utf8').replace(/"created_at":"[^"]+"/,
      `"created_at":"${new Date(deadline - 1_000).toISOString()}"`);
    writeFileSync(path, bytes);
    return { path, bytes };
  }

  it('removes an intent only after a matching final recovery id exists', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-intent-match-'));
    try {
      const path = await seedIntent(cwd, 'request-a', 'recovery-a');
      seedFinal(cwd, 'request-a', 'recovery-a');
      await processPendingRecoveryIntents('intent-team', cwd, undefined, INSTANCE_ID);
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('retains an intent when the durable final belongs to another recovery id', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-intent-mismatch-'));
    try {
      const path = await seedIntent(cwd, 'request-a', 'recovery-a');
      seedFinal(cwd, 'request-a', 'recovery-a');
      const finalPath = absPath(cwd, TeamPaths.recoveryRequestResult('request-a'));
      const mismatched = JSON.parse(readFileSync(finalPath, 'utf8')) as { recovery_id: string; result: { recoveryId: string } };
      mismatched.recovery_id = 'recovery-b';
      mismatched.result.recoveryId = 'recovery-b';
      writeFileSync(finalPath, JSON.stringify(mismatched));
      await processPendingRecoveryIntents('intent-team', cwd, undefined, INSTANCE_ID);
      expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('retains the intent when another recovery currently owns team mutation', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-intent-busy-'));
    try {
      const path = await seedIntent(cwd, 'request-busy', 'recovery-busy');
      await processPendingRecoveryIntents('intent-team', cwd, async input => {
        expect(input.instanceId).toBe(INSTANCE_ID);
        return {
          outcome: 'failed', committed: false, error: 'team_mutation_busy', requestId: 'request-busy',
          recoveryId: 'recovery-busy', teamName: 'intent-team', workerName: 'worker-1', updatedAt: new Date().toISOString(),
        };
      }, INSTANCE_ID);
      expect(existsSync(path)).toBe(true);
      expect(readRecoveryOutcome(cwd, 'request-busy')).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('retains an intent whose filename recovery id disagrees with its record', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-intent-path-mismatch-'));
    try {
      const path = await seedIntent(cwd, 'request-path', 'recovery-path');
      const record = JSON.parse(readFileSync(path, 'utf8'));
      record.recovery_id = 'other-recovery';
      writeFileSync(path, JSON.stringify(record));
      const execute = vi.fn();
      await processPendingRecoveryIntents('intent-team', cwd, execute, INSTANCE_ID);
      expect(execute).not.toHaveBeenCalled();
      expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('retains an intent whose worker tuple disagrees with its canonical reservation', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-intent-worker-mismatch-'));
    try {
      const path = await seedIntent(cwd, 'request-worker', 'recovery-worker');
      const record = JSON.parse(readFileSync(path, 'utf8'));
      record.worker_name = 'worker-2';
      writeFileSync(path, JSON.stringify(record));
      const execute = vi.fn();
      await processPendingRecoveryIntents('intent-team', cwd, execute, INSTANCE_ID);
      expect(execute).not.toHaveBeenCalled();
      expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });


  it('retains an intent whose request tuple disagrees with its canonical reservation', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-intent-request-mismatch-'));
    try {
      const path = await seedIntent(cwd, 'request-canonical', 'recovery-request');
      const record = JSON.parse(readFileSync(path, 'utf8'));
      record.request_id = 'request-other';
      writeFileSync(path, JSON.stringify(record));
      const execute = vi.fn();
      await processPendingRecoveryIntents('intent-team', cwd, execute, INSTANCE_ID);
      expect(execute).not.toHaveBeenCalled();
      expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it.each([
    ['unversioned', JSON.stringify({ request_id: 'request-bad', recovery_id: 'recovery-bad',
      team_name: 'intent-team', worker_name: 'worker-1' })],
    ['truncated', '{"schema_version":1'],
  ])('retains a %s intent without executing it', async (_kind, bytes) => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-intent-malformed-'));
    try {
      const path = absPath(cwd, TeamPaths.recoveryIntent('intent-team', 'recovery-bad'));
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, bytes);
      const execute = vi.fn();
      await processPendingRecoveryIntents('intent-team', cwd, execute, INSTANCE_ID);
      expect(execute).not.toHaveBeenCalled();
      expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each(['missing reservation', 'wrong workspace', 'wrong payload hash', 'incomplete schema'] as const)(
    'retains a matching-final intent with %s', async corruption => {
      const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-recovery-final-invalid-reservation-'));
      try {
        const requestId = `request-${corruption.replaceAll(' ', '-')}`;
        const recoveryId = `recovery-${corruption.replaceAll(' ', '-')}`;
        const path = await seedIntent(cwd, requestId, recoveryId);
        seedFinal(cwd, requestId, recoveryId);
        const reservationPath = absPath(cwd, TeamPaths.recoveryRequestPending(requestId));
        if (corruption === 'missing reservation') {
          rmSync(reservationPath, { force: true });
        } else {
          const reservation = JSON.parse(readFileSync(reservationPath, 'utf8'));
          if (corruption === 'wrong workspace') reservation.workspace_hash = 'wrong-workspace';
          else if (corruption === 'wrong payload hash') reservation.payload_hash = 'wrong-payload';
          else delete reservation.expires_at;
          writeFileSync(reservationPath, JSON.stringify(reservation));
        }
        const execute = vi.fn();
        await processPendingRecoveryIntents('intent-team', cwd, execute, INSTANCE_ID);
        expect(execute).not.toHaveBeenCalled();
        expect(existsSync(path)).toBe(true);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it.each(['malformed intent', 'path mismatch', 'workspace mismatch', 'incomplete reservation'] as const)(
    'blocks immediate installed-owner dispatch for %s', async corruption => {
      const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-direct-owner-invalid-'));
      try {
        const requestId = `request-direct-${corruption.replaceAll(' ', '-')}`;
        const recoveryId = `recovery-direct-${corruption.replaceAll(' ', '-')}`;
        const path = await seedIntent(cwd, requestId, recoveryId);
        if (corruption === 'malformed intent') {
          writeFileSync(path, '{"schema_version":1');
        } else if (corruption === 'path mismatch') {
          const intent = JSON.parse(readFileSync(path, 'utf8'));
          intent.recovery_id = 'other-recovery';
          writeFileSync(path, JSON.stringify(intent));
        } else {
          const reservationPath = absPath(cwd, TeamPaths.recoveryRequestPending(requestId));
          const reservation = JSON.parse(readFileSync(reservationPath, 'utf8'));
          if (corruption === 'workspace mismatch') reservation.workspace_hash = 'wrong-workspace';
          else delete reservation.created_at;
          writeFileSync(reservationPath, JSON.stringify(reservation));
        }
        const execute = vi.fn();
        await expect(handleRecoverDeadWorkerV2Owner({
          teamName: 'intent-team', cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID,
        }, execute))
          .rejects.toThrow('invalid_persisted_state');
        expect(execute).not.toHaveBeenCalled();
        expect(existsSync(path)).toBe(true);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );


  it('resumes the conversation only when the verified intent records it', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-resume-from-intent-'));
    try {
      const requestId = 'request-resume-intent';
      await seedIntent(cwd, requestId, 'recovery-resume-intent', true);
      const execute = vi.fn();
      await handleRecoverDeadWorkerV2Owner({
        teamName: 'intent-team', cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID,
      }, execute);
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ requestId, resumeConversation: true }));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('starts fresh when the verified intent lacks the resume mark, whatever the caller passes', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-fresh-from-intent-'));
    try {
      const requestId = 'request-fresh-intent';
      await seedIntent(cwd, requestId, 'recovery-fresh-intent');
      const execute = vi.fn();
      await handleRecoverDeadWorkerV2Owner({
        teamName: 'intent-team', cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID, resumeConversation: true,
      }, execute);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0][0]).not.toHaveProperty('resumeConversation');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('retains an intent and skips execution for a tuple-matching but incomplete final', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-incomplete-final-'));
    try {
      const path = await seedIntent(cwd, 'request-incomplete-final', 'recovery-incomplete-final');
      const finalPath = absPath(cwd, TeamPaths.recoveryRequestResult('request-incomplete-final'));
      writeFileSync(finalPath, JSON.stringify({ schema_version: 1, kind: 'final', request_id: 'request-incomplete-final',
        recovery_id: 'recovery-incomplete-final', team_name: 'intent-team', worker_name: 'worker-1', outcome: 'failed',
        result: { outcome: 'failed', requestId: 'request-incomplete-final', recoveryId: 'recovery-incomplete-final',
          teamName: 'intent-team', workerName: 'worker-1', updatedAt: new Date().toISOString() },
        error: { code: 'worker_not_found', commit_uncertain: false }, continuation: 'none', adoption: 'not_started',
        services: 'terminal_degraded', manifest: 'repair_required', completed_at: new Date().toISOString(),
        expires_at: '2099-01-01T00:00:00.000Z' }));
      const execute = vi.fn();
      await processPendingRecoveryIntents('intent-team', cwd, execute, INSTANCE_ID);
      expect(execute).not.toHaveBeenCalled();
      expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('retains an intent when a complete final has contradictory embedded error metadata', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-cross-field-final-'));
    try {
      const path = await seedIntent(cwd, 'request-cross-field', 'recovery-cross-field');
      const finalPath = absPath(cwd, TeamPaths.recoveryRequestResult('request-cross-field'));
      writeFileSync(finalPath, JSON.stringify({ schema_version: 1, kind: 'final', request_id: 'request-cross-field',
        recovery_id: 'recovery-cross-field', team_name: 'intent-team', worker_name: 'worker-1', outcome: 'failed',
        result: { outcome: 'failed', committed: false, error: 'worker_not_found', message: 'inner',
          requestId: 'request-cross-field', recoveryId: 'recovery-cross-field', teamName: 'intent-team',
          workerName: 'worker-1', updatedAt: new Date().toISOString() },
        error: { code: 'worker_not_found', message: 'outer', commit_uncertain: false }, continuation: 'none',
        adoption: 'not_started', services: 'terminal_degraded', manifest: 'repair_required',
        completed_at: new Date().toISOString(), expires_at: '2099-01-01T00:00:00.000Z' }));
      const execute = vi.fn();
      await processPendingRecoveryIntents('intent-team', cwd, execute, INSTANCE_ID);
      expect(execute).not.toHaveBeenCalled();
      expect(existsSync(path)).toBe(true);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  it('persists one all-dead grace deadline across successor-style reloads and clears it on recovery', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-durable-all-dead-grace-'));
    try {
      await reserveTeamInstance({ teamName: 'intent-team', cwd, instanceId: INSTANCE_ID });
      const configPath = absPath(cwd, TeamPaths.config('intent-team'));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify({ name: 'intent-team', instance_id: INSTANCE_ID, worker_count: 1,
        workers: [{ name: 'worker-1', index: 1 }], agent_type: 'claude', created_at: new Date().toISOString(),
        tmux_session: 'intent-team:0', state_revision: 4 }));
      await expect(updateAllDeadRecoveryGrace('intent-team', cwd, 'all_dead', 1_000, INSTANCE_ID))
        .resolves.toEqual({ deadlineAt: 301_000, expired: false });
      await expect(updateAllDeadRecoveryGrace('intent-team', cwd, 'all_dead', 200_000, INSTANCE_ID))
        .resolves.toEqual({ deadlineAt: 301_000, expired: false });
      await expect(updateAllDeadRecoveryGrace('intent-team', cwd, 'all_dead', 301_000, INSTANCE_ID))
        .resolves.toEqual({ deadlineAt: 301_000, expired: true });
      await expect(updateAllDeadRecoveryGrace('intent-team', cwd, 'alive', 302_000, INSTANCE_ID))
        .resolves.toEqual({ deadlineAt: null, expired: false });
      expect(JSON.parse(readFileSync(configPath, 'utf8')).all_dead_recovery).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it('preserves all-dead grace for unknown evidence but clears it for all-alive or mixed alive/unknown evidence', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-all-dead-evidence-'));
    try {
      await reserveTeamInstance({ teamName: 'intent-team', cwd, instanceId: INSTANCE_ID });
      const configPath = absPath(cwd, TeamPaths.config('intent-team'));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify({ name: 'intent-team', instance_id: INSTANCE_ID, worker_count: 1,
        workers: [{ name: 'worker-1', index: 1, pane_id: '%worker-1' }], agent_type: 'claude',
        created_at: new Date().toISOString(), tmux_session: 'intent-team:0', state_revision: 4 }));
      await expect(updateAllDeadRecoveryGrace('intent-team', cwd, 'all_dead', 1_000, INSTANCE_ID))
        .resolves.toEqual({ deadlineAt: 301_000, expired: false });
      expect(classifyAllDeadRecoveryEvidence({ authoritativePaneIds: ['%worker-1'], allWorkerPaneIdsKnown: true },
        [{ liveness: 'unknown' }] as never, true)).toBe('unknown');
      await expect(updateAllDeadRecoveryGrace('intent-team', cwd, 'unknown', 350_000, INSTANCE_ID))
        .resolves.toEqual({ deadlineAt: 301_000, expired: false });
      expect(classifyAllDeadRecoveryEvidence({ authoritativePaneIds: [], allWorkerPaneIdsKnown: false },
        [{ liveness: 'dead' }] as never, true)).toBe('unknown');
      await expect(updateAllDeadRecoveryGrace('intent-team', cwd, 'unknown', 400_000, INSTANCE_ID))
        .resolves.toEqual({ deadlineAt: 301_000, expired: false });
      expect(JSON.parse(readFileSync(configPath, 'utf8')).all_dead_recovery.deadline_at)
        .toBe(new Date(301_000).toISOString());
      expect(classifyAllDeadRecoveryEvidence({ authoritativePaneIds: ['%worker-1', '%worker-2'], allWorkerPaneIdsKnown: true },
        [{ liveness: 'alive' }, { liveness: 'unknown' }] as never, true)).toBe('alive');
      expect(classifyAllDeadRecoveryEvidence({ authoritativePaneIds: ['%worker-1'], allWorkerPaneIdsKnown: true },
        [{ liveness: 'alive' }] as never, true)).toBe('alive');
      await expect(updateAllDeadRecoveryGrace('intent-team', cwd, 'alive', 400_000, INSTANCE_ID))
        .resolves.toEqual({ deadlineAt: null, expired: false });
      expect(JSON.parse(readFileSync(configPath, 'utf8')).all_dead_recovery).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('classifies all-dead evidence from provider liveness before pane liveness', () => {
    const refresh = { authoritativePaneIds: ['%worker-1', '%worker-2'], allWorkerPaneIdsKnown: true };
    expect(classifyAllDeadRecoveryEvidence(refresh, [
      { liveness: 'alive', providerLiveness: 'dead' },
      { liveness: 'alive', providerLiveness: 'dead' },
    ] as never, true)).toBe('all_dead');
    expect(classifyAllDeadRecoveryEvidence(refresh, [
      { liveness: 'alive', providerLiveness: 'dead' },
      { liveness: 'dead', providerLiveness: 'unknown' },
    ] as never, true)).toBe('all_dead');
    expect(classifyAllDeadRecoveryEvidence(refresh, [
      { liveness: 'dead', providerLiveness: 'alive' },
      { liveness: 'dead', providerLiveness: 'dead' },
    ] as never, true)).toBe('alive');
    expect(classifyAllDeadRecoveryEvidence(refresh, [
      { liveness: 'alive', providerLiveness: 'unknown' },
      { liveness: 'dead', providerLiveness: 'dead' },
    ] as never, true)).toBe('alive');
    expect(classifyAllDeadRecoveryEvidence(refresh, [
      { liveness: 'alive', providerLiveness: 'dead' },
      { liveness: 'unknown', providerLiveness: 'unknown' },
    ] as never, true)).toBe('unknown');
    expect(classifyAllDeadRecoveryEvidence(refresh, [
      { liveness: 'dead' },
      { liveness: 'dead' },
    ] as never, true)).toBe('all_dead');
  });

  it('does not let workers stopped on purpose vote in all-dead evidence', () => {
    const refresh = { authoritativePaneIds: ['%worker-1', '%worker-2'], allWorkerPaneIdsKnown: true };
    expect(classifyAllDeadRecoveryEvidence(refresh, [
      { liveness: 'dead', providerLiveness: 'dead', stoppedOnPurpose: true },
      { liveness: 'dead', providerLiveness: 'dead', stoppedOnPurpose: true },
    ] as never, true)).toBe('clear');
    expect(classifyAllDeadRecoveryEvidence(refresh, [
      { liveness: 'dead', providerLiveness: 'dead', stoppedOnPurpose: true },
      { liveness: 'dead', providerLiveness: 'dead' },
    ] as never, true)).toBe('all_dead');
    expect(classifyAllDeadRecoveryEvidence(refresh, [
      { liveness: 'dead', providerLiveness: 'dead', stoppedOnPurpose: true },
      { liveness: 'alive', providerLiveness: 'alive' },
    ] as never, true)).toBe('alive');
  });

  it('clears all-dead evidence when every worker is stopped on purpose, even with no known worker pane', () => {
    // Stopped workers have no pane by design, so a team of them has nothing to judge: clear, not unknown.
    expect(classifyAllDeadRecoveryEvidence({ authoritativePaneIds: [], allWorkerPaneIdsKnown: false },
      [{ liveness: 'unknown', stoppedOnPurpose: true }, { liveness: 'unknown', stoppedOnPurpose: true }] as never, true)).toBe('clear');
    expect(classifyAllDeadRecoveryEvidence({ authoritativePaneIds: [], allWorkerPaneIdsKnown: false },
      [] as never, true)).toBe('unknown');
  });

  it('suspends expired all-dead terminalization for a valid predeadline recovery intent', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-pending-intent-'));
    try {
      await seedIntent(cwd, 'request-grace', 'recovery-grace');
      const deadline = Date.now() + 60_000;
      expect(hasPendingRecoveryIntentBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(true);
      seedFinal(cwd, 'request-grace', 'recovery-grace');
      expect(hasPendingRecoveryIntentBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('fences terminalization when a canonical reservation predates intent publication', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-reservation-'));
    try {
      const teamName = 'intent-team';
      const deadline = Date.now() - 1_000;
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify({ name: teamName, instance_id: INSTANCE_ID, worker_count: 0, workers: [], agent_type: 'claude',
        created_at: new Date().toISOString(), tmux_session: 'intent-team:0', lifecycle_state: 'active', state_revision: 4,
        all_dead_recovery: { detected_at: new Date(deadline - 300_000).toISOString(), deadline_at: new Date(deadline).toISOString(), state_revision: 4 } }));
      reserveRecoveryRequest(cwd, 'request-reserved', { operation: 'recover-worker',
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1',
        instanceId: INSTANCE_ID }, 'recovery-reserved');
      const reservationPath = absPath(cwd, TeamPaths.recoveryRequestPending('request-reserved'));
      const reservation = JSON.parse(readFileSync(reservationPath, 'utf8')) as { created_at: string };
      reservation.created_at = new Date(deadline - 1_000).toISOString();
      writeFileSync(reservationPath, JSON.stringify(reservation));

      expect(hasPendingRecoveryAdmissionBeforeDeadline(teamName, cwd, deadline, INSTANCE_ID)).toBe(true);
      await expect(fenceAllDeadRecoveryExpiry(teamName, cwd, deadline, INSTANCE_ID)).resolves.toBe(false);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('active');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('expires instance B while retaining a valid predeadline admission owned by instance A', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-foreign-instance-'));
    try {
      const deadline = Date.now() - 1_000;
      const configPath = await seedExpiredAllDeadGrace(cwd, deadline, OTHER_INSTANCE_ID);
      const { path, bytes } = seedPendingAdmission(
        cwd,
        'request-foreign-instance',
        'recovery-foreign-instance',
        'intent-team',
        INSTANCE_ID,
        deadline,
      );

      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, OTHER_INSTANCE_ID)).toBe(false);
      await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, OTHER_INSTANCE_ID)).resolves.toBe(true);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('shutting_down');
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps expiry fenced by a valid predeadline admission owned by the current instance', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-matching-instance-'));
    try {
      const deadline = Date.now() - 1_000;
      const configPath = await seedExpiredAllDeadGrace(cwd, deadline, OTHER_INSTANCE_ID);
      const { path, bytes } = seedPendingAdmission(
        cwd,
        'request-matching-instance',
        'recovery-matching-instance',
        'intent-team',
        OTHER_INSTANCE_ID,
        deadline,
      );

      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, OTHER_INSTANCE_ID)).toBe(true);
      await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, OTHER_INSTANCE_ID)).resolves.toBe(false);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('active');
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps expiry fenced by unidentifiable predeadline admission evidence', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-corrupt-admission-'));
    try {
      const deadline = Date.now() - 1_000;
      const configPath = await seedExpiredAllDeadGrace(cwd, deadline, OTHER_INSTANCE_ID);
      const { path } = seedPendingAdmission(
        cwd,
        'request-corrupt-admission',
        'recovery-corrupt-admission',
        'intent-team',
        INSTANCE_ID,
        deadline,
      );
      const corruptBytes = '{"schema_version":1';
      writeFileSync(path, corruptBytes, 'utf-8');
      utimesSync(path, new Date(deadline - 1_000), new Date(deadline - 1_000));

      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, OTHER_INSTANCE_ID)).toBe(true);
      await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, OTHER_INSTANCE_ID)).resolves.toBe(false);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('active');
      expect(readFileSync(path, 'utf8')).toBe(corruptBytes);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('allows all-dead cleanup when a predeadline alias resolves to its canonical final', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-terminal-alias-'));
    try {
      const deadline = Date.now() - 60_000;
      const configPath = await seedExpiredAllDeadGrace(cwd, deadline);
      const payload = { operation: 'recover-worker' as const,
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName: 'intent-team',
        workerName: 'worker-1', instanceId: INSTANCE_ID };
      const canonical = reserveRecoveryRequest(cwd, 'request-alias-canonical', payload, 'recovery-alias').reservation;
      const canonicalPath = absPath(cwd, TeamPaths.recoveryRequestPending('request-alias-canonical'));
      writeFileSync(canonicalPath, readFileSync(canonicalPath, 'utf8').replace(/"created_at":"[^"]+"/,
        `"created_at":"${new Date(deadline - 1_000).toISOString()}"`));
      aliasActiveRecoveryRequest(cwd, 'request-alias-predeadline', payload, canonical);
      const aliasPath = absPath(cwd, TeamPaths.recoveryRequestPending('request-alias-predeadline'));
      writeFileSync(aliasPath, readFileSync(aliasPath, 'utf8').replace(/"created_at":"[^"]+"/,
        `"created_at":"${new Date(deadline - 1_000).toISOString()}"`));
      seedFinal(cwd, 'request-alias-canonical', 'recovery-alias');

      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(false);
      await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, INSTANCE_ID)).resolves.toBe(true);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('shutting_down');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each(['cycle', 'canonical tuple mismatch'] as const)(
    'keeps all-dead cleanup fenced for an alias %s', kind => {
      const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-invalid-alias-'));
      try {
        const deadline = Date.now() + 60_000;
        const slug = kind.replaceAll(' ', '-');
        const payload = { operation: 'recover-worker' as const,
          workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName: 'intent-team',
          workerName: 'worker-1', instanceId: INSTANCE_ID };
        const canonical = reserveRecoveryRequest(cwd, `request-alias-${slug}`, payload, `recovery-alias-${slug}`).reservation;
        aliasActiveRecoveryRequest(cwd, `request-alias-target-${slug}`, payload, canonical);
        const aliasPath = absPath(cwd, TeamPaths.recoveryRequestPending(`request-alias-target-${slug}`));
        const alias = JSON.parse(readFileSync(aliasPath, 'utf8')) as Record<string, string>;
        if (kind === 'cycle') alias.alias_of_request_id = `request-alias-target-${slug}`;
        else alias.recovery_id = `recovery-other-${slug}`;
        writeFileSync(aliasPath, JSON.stringify(alias));

        expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(true);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it('keeps a predeadline malformed admission fenced after a postdeadline corruption touch', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-touched-malformed-admission-'));
    try {
      const deadline = Date.now() + 100;
      const { path } = seedPredeadlineReservation(cwd, 'request-touched-corrupt', 'recovery-touched-corrupt', deadline);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      const reservation = JSON.parse(readFileSync(path, 'utf8')) as { payload_hash: string };
      reservation.payload_hash = '0'.repeat(64);
      writeFileSync(path, JSON.stringify(reservation));

      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it.each(['team_name', 'workspace_hash'] as const)(
    'keeps a predeadline admission fenced when a postdeadline corruption changes %s without its payload hash', field => {
      const cwd = mkdtempSync(join(tmpdir(), `runtime-cli-grace-touched-${field}-`));
      try {
        const deadline = Date.now() + 100;
        const { path } = seedPredeadlineReservation(cwd, `request-touched-${field}`, `recovery-touched-${field}`, deadline);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        const reservation = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
        reservation[field] = field === 'team_name' ? 'foreign-team' : '0'.repeat(64);
        writeFileSync(path, JSON.stringify(reservation));

        expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(true);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it.each(['truncated', 'tuple-corrupt', 'hash-corrupt'] as const)(
    'keeps lifecycle active for a %s predeadline canonical admission before intent publication',
    async corruption => {
      const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-malformed-admission-'));
      try {
        const deadline = Date.now() - 60_000;
        const configPath = await seedExpiredAllDeadGrace(cwd, deadline);
        const { path, repairedBytes } = seedPredeadlineReservation(cwd, `request-${corruption}`, `recovery-${corruption}`, deadline);
        writeFileSync(path, corruption === 'truncated'
          ? '{"schema_version":1'
          : corruption === 'tuple-corrupt'
            ? repairedBytes.replace('"worker_name":"worker-1"', '"worker_name":"worker-2"')
            : repairedBytes.replace(/"payload_hash":"[a-f0-9]{64}"/, `"payload_hash":"${'0'.repeat(64)}"`));
        utimesSync(path, new Date(deadline - 1_000), new Date(deadline - 1_000));

        expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(true);
        await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, INSTANCE_ID)).resolves.toBe(false);
        expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('active');
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it('allows cleanup after a malformed predeadline admission is durably repaired and terminally resolved', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-repaired-admission-'));
    try {
      const deadline = Date.now() - 60_000;
      const configPath = await seedExpiredAllDeadGrace(cwd, deadline);
      const { path, repairedBytes } = seedPredeadlineReservation(cwd, 'request-repaired', 'recovery-repaired', deadline);
      writeFileSync(path, '{"schema_version":1');
      utimesSync(path, new Date(deadline - 1_000), new Date(deadline - 1_000));
      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(true);

      writeFileSync(path, repairedBytes);
      seedFinal(cwd, 'request-repaired', 'recovery-repaired');
      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(false);
      await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, INSTANCE_ID)).resolves.toBe(true);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('shutting_down');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not let a clearly postdeadline malformed canonical admission suspend all-dead cleanup', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-new-malformed-admission-'));
    try {
      const deadline = Date.now() - 60_000;
      const configPath = await seedExpiredAllDeadGrace(cwd, deadline);
      const path = absPath(cwd, TeamPaths.recoveryRequestPending('request-new-malformed'));
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, '{"schema_version":1');

      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(false);
      await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, INSTANCE_ID)).resolves.toBe(true);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('shutting_down');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('ignores noncanonical and fully self-consistent foreign predeadline admission files', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-noncanonical-admission-'));
    try {
      const deadline = Date.now() - 60_000;
      const configPath = await seedExpiredAllDeadGrace(cwd, deadline);
      const path = join(absPath(cwd, TeamPaths.recoveryRequestsRoot()), 'foreign!.pending.json');
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, '{"schema_version":1');
      utimesSync(path, new Date(deadline - 1_000), new Date(deadline - 1_000));
      reserveRecoveryRequest(cwd, 'request-foreign', { operation: 'recover-worker',
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName: 'foreign-team',
        workerName: 'worker-1', instanceId: INSTANCE_ID }, 'recovery-foreign');
      const foreignPath = absPath(cwd, TeamPaths.recoveryRequestPending('request-foreign'));
      const foreignReservation = JSON.parse(readFileSync(foreignPath, 'utf8')) as { created_at: string };
      foreignReservation.created_at = new Date(deadline - 1_000).toISOString();
      writeFileSync(foreignPath, JSON.stringify(foreignReservation));

      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(false);
      await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, INSTANCE_ID)).resolves.toBe(true);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('shutting_down');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it('blocks all-dead cleanup for a malformed predeadline team intent until its terminal repair is verified', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-malformed-intent-'));
    try {
      const teamName = 'intent-team';
      const deadline = Date.now() - 60_000;
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify({ name: teamName, instance_id: INSTANCE_ID, worker_count: 0, workers: [], agent_type: 'claude',
        created_at: new Date().toISOString(), tmux_session: 'intent-team:0', lifecycle_state: 'active', state_revision: 4,
        all_dead_recovery: { detected_at: new Date(deadline - 300_000).toISOString(), deadline_at: new Date(deadline).toISOString(), state_revision: 4 } }));
      const path = await seedIntent(cwd, 'request-malformed-grace', 'recovery-malformed-grace');
      const intent = JSON.parse(readFileSync(path, 'utf8')) as { payload_hash: string };
      intent.payload_hash = '0'.repeat(64);
      writeFileSync(path, JSON.stringify(intent));
      utimesSync(path, new Date(deadline - 1_000), new Date(deadline - 1_000));

      expect(hasPendingRecoveryIntentBeforeDeadline(teamName, cwd, deadline, INSTANCE_ID)).toBe(true);
      await expect(fenceAllDeadRecoveryExpiry(teamName, cwd, deadline, INSTANCE_ID)).resolves.toBe(false);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('active');

      seedFinal(cwd, 'request-malformed-grace', 'recovery-malformed-grace');
      expect(hasPendingRecoveryIntentBeforeDeadline(teamName, cwd, deadline, INSTANCE_ID)).toBe(false);
      await expect(fenceAllDeadRecoveryExpiry(teamName, cwd, deadline, INSTANCE_ID)).resolves.toBe(true);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('shutting_down');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not let a clearly postdeadline malformed canonical intent suspend all-dead cleanup', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-new-malformed-intent-'));
    try {
      const teamName = 'intent-team';
      const deadline = Date.now() - 60_000;
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify({ name: teamName, instance_id: INSTANCE_ID, worker_count: 0, workers: [], agent_type: 'claude',
        created_at: new Date().toISOString(), tmux_session: 'intent-team:0', lifecycle_state: 'active', state_revision: 4,
        all_dead_recovery: { detected_at: new Date(deadline - 300_000).toISOString(), deadline_at: new Date(deadline).toISOString(), state_revision: 4 } }));
      const path = await seedIntent(cwd, 'request-new-malformed', 'recovery-new-malformed');
      const intent = JSON.parse(readFileSync(path, 'utf8')) as { payload_hash: string };
      intent.payload_hash = '0'.repeat(64);
      writeFileSync(path, JSON.stringify(intent));

      expect(hasPendingRecoveryAdmissionBeforeDeadline('intent-team', cwd, deadline, INSTANCE_ID)).toBe(false);
      await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, INSTANCE_ID)).resolves.toBe(true);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('shutting_down');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not expire all-dead recovery of a team that started sleeping after its monitor read', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-grace-sleeping-team-'));
    try {
      const deadline = Date.now() - 60_000;
      const configPath = await seedExpiredAllDeadGrace(cwd, deadline);
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      const stamp = new Date(deadline - 1_000).toISOString();
      config.sleep = { phase: 'asleep', reason: 'user', owner: { pid: 4242, process_started_at: 'start-a' },
        requested_at: stamp, updated_at: stamp };
      writeFileSync(configPath, JSON.stringify(config));

      await expect(fenceAllDeadRecoveryExpiry('intent-team', cwd, deadline, INSTANCE_ID)).resolves.toBe(false);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('active');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
describe('detached persistent recovery owner', () => {
  function ownerLoopConfig(teamName: string, overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      name: teamName, instance_id: INSTANCE_ID, task: 'recovery owner test', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 0, max_workers: 20, workers: [], created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`, next_task_id: 1, lifecycle_state: 'active', ...overrides,
    };
  }
  it('enters persistent maintenance after a transient bootstrap retry clears the durable attempt', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-persistent-owner-'));
    try {
      const teamName = 'persistent-team';
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      const owner = { epoch: 2, nonce: 'successor', pid: process.pid,
        process_started_at: 'linux:1', created_at: new Date().toISOString() };
      writeFileSync(configPath, JSON.stringify(ownerLoopConfig(teamName, { state_revision: 1, runtime_owner_epoch: owner,
        active_recovery: { request_id: 'bootstrap-intent', recovery_id: 'bootstrap-recovery', worker_name: 'worker-1',
          owner_epoch: 2, owner_nonce: 'successor', phase: 'reserved', state_revision: 1,
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() } })));
      const handled: string[] = [];
      const services = vi.fn(async () => 'synced' as const);
      let drainedBootstrap = false;
      let laterIntentProcessed = false;
      await runPersistentRecoveryOwnerLoop({ teamName, cwd, workerName: 'worker-1', requestId: 'bootstrap-intent', instanceId: INSTANCE_ID, bootstrap: {
        expectedEpoch: 2, predecessorEpoch: 1, predecessorNonce: 'dead-owner', predecessorPid: 99,
        predecessorProcessStartedAt: 'linux:99', pid: process.pid, processStartedAt: 'linux:1',
        nonce: 'successor', recoveryId: 'bootstrap-recovery',
      } }, {
        expectedEpoch: 2,
        execute: async input => {
          handled.push(input.requestId);
          return { outcome: 'failed', committed: false, error: 'team_mutation_busy', requestId: input.requestId,
            recoveryId: 'bootstrap-recovery', teamName, workerName: input.workerName, updatedAt: new Date().toISOString(),
            message: 'Transient owner contention.' };
        },
        processIntents: async () => {
          if (!drainedBootstrap) {
            drainedBootstrap = true;
            writeFileSync(configPath, JSON.stringify(ownerLoopConfig(teamName, { state_revision: 2, runtime_owner_epoch: owner })));
          } else if (!laterIntentProcessed) {
            laterIntentProcessed = true;
            handled.push('later-intent');
          }
        },
        reconcileServices: services,
        monitor: async () => null,
        verifyFence: (_input, fence, expectedEpoch) => fence.epoch === expectedEpoch && fence.nonce === 'successor',
        shouldContinue: iteration => iteration < 2,
        sleep: async () => undefined,
      });
      expect(handled).toEqual(['bootstrap-intent', 'later-intent']);
      expect(services).toHaveBeenCalledTimes(2);
      expect(drainedBootstrap).toBe(true);
      expect(laterIntentProcessed).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not execute bootstrap effects when the authoritative config lacks the exact PID/start binding', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-bootstrap-config-fence-'));
    try {
      const teamName = 'persistent-team';
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify(ownerLoopConfig(teamName, { state_revision: 2,
        runtime_owner_epoch: { epoch: 1, nonce: 'owner', pid: 1, process_started_at: 'linux:1',
          created_at: new Date().toISOString() },
        active_recovery: { request_id: 'request-1', recovery_id: 'recovery-1', worker_name: 'worker-1',
          owner_epoch: 1, owner_nonce: 'owner', phase: 'reserved', state_revision: 2,
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() } })));
      const execute = vi.fn();
      const services = vi.fn();
      await runPersistentRecoveryOwnerLoop({ teamName, cwd, workerName: 'worker-1', requestId: 'request-1', instanceId: INSTANCE_ID, bootstrap: {
        expectedEpoch: 1, predecessorEpoch: 0, predecessorNonce: null, predecessorPid: null,
        predecessorProcessStartedAt: null, pid: process.pid, processStartedAt: 'linux:999', nonce: 'owner', recoveryId: 'recovery-1',
      } }, {
        expectedEpoch: 1, execute, reconcileServices: services, processIntents: vi.fn(), monitor: async () => null,
        verifyFence: () => true, shouldContinue: () => true,
      });
      expect(execute).not.toHaveBeenCalled();
      expect(services).not.toHaveBeenCalled();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    ['intervening epoch', { epoch: 3, nonce: 'winner' }, 2, () => true],
    ['nonce fence loss', { epoch: 2, nonce: 'wrong-owner' }, 2, () => false],
  ])('does not execute or maintain when bootstrap verification fails: %s', async (_name, owner, expectedEpoch, verifyFence) => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-bootstrap-fence-'));
    try {
      const teamName = 'persistent-team';
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify(ownerLoopConfig(teamName, { state_revision: 1,
        runtime_owner_epoch: { ...owner, pid: process.pid, process_started_at: 'linux:1',
          created_at: new Date().toISOString() } })));
      const execute = vi.fn();
      const services = vi.fn();
      const intents = vi.fn();
      await runPersistentRecoveryOwnerLoop({
        teamName, cwd, workerName: 'worker-1', requestId: 'request-1', instanceId: INSTANCE_ID,
      }, {
        expectedEpoch,
        execute,
        reconcileServices: services,
        processIntents: intents,
        verifyFence: () => verifyFence(),
        shouldContinue: () => true,
      });
      expect(execute).not.toHaveBeenCalled();
      expect(services).not.toHaveBeenCalled();
      expect(intents).not.toHaveBeenCalled();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it.each([
    ['pending', { pending: 1, blocked: 0, in_progress: 0 }],
    ['blocked only', { pending: 0, blocked: 1, in_progress: 0 }],
  ])('completes terminal cleanup after all-dead expiry fences the detached owner into shutting_down (%s outstanding)', async (_name, tasks) => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-persistent-owner-shutdown-'));
    try {
      const teamName = 'persistent-team';
      await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      const owner = { epoch: 2, nonce: 'successor', pid: process.pid, state_revision: 2,
        process_started_at: 'linux:1', created_at: new Date().toISOString() };
      writeFileSync(configPath, JSON.stringify(ownerLoopConfig(teamName, { state_revision: 2,
        worker_count: 1, workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1' }],
        runtime_owner_epoch: owner, all_dead_recovery: { detected_at: new Date(1).toISOString(),
          deadline_at: new Date(2).toISOString(), state_revision: 2 } })));
      const shutdown = vi.fn(async () => {
        const fenced = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
        expect(fenced.lifecycle_state).toBe('shutting_down');
        writeFileSync(configPath, JSON.stringify(ownerLoopConfig(teamName, { state_revision: 4,
          lifecycle_state: 'stopped', runtime_owner_epoch: { ...owner, state_revision: 2 } })));
      });
      const monitor = vi.fn(async () => ({ workers: [{ liveness: 'alive', providerLiveness: 'dead' }],
        tasks } as never));
      await runPersistentRecoveryOwnerLoop({
        teamName, cwd, workerName: 'worker-1', requestId: 'request-1', instanceId: INSTANCE_ID,
      }, {
        expectedEpoch: 2,
        execute: vi.fn(),
        processIntents: vi.fn(),
        reconcileServices: vi.fn(async () => 'synced' as const),
        monitor,
        shutdown,
        verifyFence: (_input, fence) => fence.epoch === 2 && fence.nonce === 'successor',
        shouldContinue: iteration => iteration < 3,
        sleep: async () => undefined,
      });
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(shutdown).toHaveBeenCalledWith(teamName, cwd, { force: true, instanceId: INSTANCE_ID, onlyIfShuttingDown: true, closedBy: 'runtime-exit' });
      expect(monitor).toHaveBeenCalledWith(teamName, cwd, INSTANCE_ID);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('stopped');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('detached recovery owner yields to a caller that holds a missing launch variable', () => {
  const TEAM = 'yield-team';
  const HELD_NAME = 'OMC_TEST_CALLER_HELD_NAME';

  interface CallerScenario {
    caller?: RecoveryCallerEnvironment;
    raiser?: RecoveryRaiserIdentity;
    createdAt?: string;
    config?: Record<string, unknown>;
    final?: boolean;
    requestId?: string;
    workerName?: string;
  }

  const OTHER_NAME = 'OMC_TEST_CALLER_OTHER_NAME';
  const NAMES = [HELD_NAME, OTHER_NAME];
  let previousNames: Record<string, string | undefined> = {};

  beforeEach(() => {
    previousNames = Object.fromEntries(NAMES.map(name => [name, process.env[name]]));
    for (const name of NAMES) delete process.env[name];
  });

  afterEach(() => {
    for (const name of NAMES) {
      if (previousNames[name] === undefined) delete process.env[name];
      else process.env[name] = previousNames[name];
    }
  });

  function liveCaller(): RecoveryCallerEnvironment {
    return { pid: process.pid, process_started_at: currentProcessStartIdentity() ?? '', names: [HELD_NAME] };
  }

  /** A live child process, so a caller can be a process other than this test process (the raiser). The caller stops it. */
  function spawnLiveCaller(names: string[]): { child: ChildProcess; caller: RecoveryCallerEnvironment } {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
    const processStartedAt = child.pid === undefined ? null : currentProcessStartIdentity(child.pid);
    if (child.pid === undefined || !processStartedAt) {
      child.kill();
      throw new Error('caller process identity unavailable');
    }
    return { child, caller: { pid: child.pid, process_started_at: processStartedAt, names } };
  }

  /** Owner config with one worker, worker-2, that is missing the given launch variables. */
  async function seedOwnedTeamWithWorker(cwd: string, missingNames: string[]): Promise<void> {
    await seedOwnedTeam(cwd, { worker_count: 1, workers: [{ name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [],
      launch_env_missing_names: missingNames }] });
  }

  async function seedOwnedTeam(cwd: string, overrides: Record<string, unknown> = {}): Promise<void> {
    await reserveTeamInstance({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
    const configPath = absPath(cwd, TeamPaths.config(TEAM));
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: TEAM, instance_id: INSTANCE_ID, task: 'yield test', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 0, max_workers: 20, workers: [], created_at: new Date().toISOString(), tmux_session: `${TEAM}:0`,
      next_task_id: 1, lifecycle_state: 'active', state_revision: 1,
      runtime_owner_epoch: { epoch: 1, nonce: 'owner', pid: process.pid, process_started_at: currentProcessStartIdentity(),
        created_at: new Date().toISOString() },
      ...overrides,
    }));
  }

  /** Publishes a recovery intent for another request, the way admission does. Returns the intent path. */
  async function seedCallerIntent(cwd: string, recoveryId: string, scenario: CallerScenario): Promise<string> {
    const requestId = scenario.requestId ?? `caller-${recoveryId}`;
    const workerName = scenario.workerName ?? 'worker-2';
    const workspaceHash = createHash('sha256').update(cwd).digest('hex');
    const payload = { operation: 'recover-worker' as const, workspaceHash, teamName: TEAM, workerName,
      instanceId: INSTANCE_ID };
    reserveRecoveryRequest(cwd, requestId, payload, recoveryId);
    const path = absPath(cwd, TeamPaths.recoveryIntent(TEAM, recoveryId));
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ schema_version: 1, kind: 'recover-worker', request_id: requestId,
      recovery_id: recoveryId, operation: payload.operation, workspace_hash: workspaceHash,
      payload_hash: canonicalRecoveryPayloadHash(payload), team_name: TEAM, worker_name: workerName,
      instance_id: INSTANCE_ID, ...(scenario.caller ? { caller_env: scenario.caller } : {}),
      created_at: scenario.createdAt ?? new Date().toISOString() }));
    if (scenario.final) {
      writeRecoveryFinal(cwd, {
        schema_version: 1, kind: 'final', request_id: requestId, recovery_id: recoveryId, team_name: TEAM,
        worker_name: workerName, outcome: 'failed',
        result: { outcome: 'failed', committed: false, error: 'worker_not_found', requestId, recoveryId, teamName: TEAM,
          workerName, updatedAt: new Date().toISOString() },
        error: { code: 'worker_not_found', commit_uncertain: false }, continuation: 'none', adoption: 'not_started',
        services: 'terminal_degraded', manifest: 'repair_required', completed_at: new Date().toISOString(),
        expires_at: '2099-01-01T00:00:00.000Z',
      });
    }
    return path;
  }

  async function runOwnerOnce(cwd: string, raiser: RecoveryRaiserIdentity | null = null, settleBeforeYield = vi.fn(async () => true)) {
    const execute = vi.fn();
    const processIntents = vi.fn();
    const reconcileServices = vi.fn(async () => 'synced' as const);
    const result = await runPersistentRecoveryOwnerLoop({
      teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'owner-request', instanceId: INSTANCE_ID,
    }, {
      expectedEpoch: 1, raiser, execute, processIntents, reconcileServices, monitor: async () => null,
      verifyFence: () => true, shouldContinue: iteration => iteration < 1, sleep: async () => undefined, settleBeforeYield,
    });
    return { result, execute, processIntents, reconcileServices, settleBeforeYield };
  }

  it('hands ownership to a live caller that holds a missing name and leaves its intent pending, without serving it', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-')));
    try {
      await seedOwnedTeam(cwd);
      const intentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller: liveCaller() });
      const { result, execute, processIntents, reconcileServices } = await runOwnerOnce(cwd);
      expect(result).toBe('yielded');
      expect(execute.mock.calls.map(([input]) => input.requestId)).toEqual(['owner-request']);
      expect(processIntents).not.toHaveBeenCalled();
      expect(reconcileServices).not.toHaveBeenCalled();
      expect(existsSync(intentPath)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each<[string, CallerScenario]>([
    ['the caller is this owner\'s raiser', { caller: liveCaller(), raiser: { pid: process.pid, processStartedAt: currentProcessStartIdentity() ?? '' } }],
    ['the caller is dead', { caller: { pid: 2147483646, process_started_at: currentProcessStartIdentity() ?? '', names: [HELD_NAME] } }],
    ['the intent is older than 120 seconds', { caller: liveCaller(), createdAt: new Date(Date.now() - 121_000).toISOString() }],
    ['a recovery is active', { caller: liveCaller(), config: { active_recovery: { request_id: 'owner-request', recovery_id: 'owner-recovery',
      worker_name: 'worker-1', owner_epoch: 1, owner_nonce: 'owner', phase: 'reserved', state_revision: 1,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() } } }],
    ['the intent has a final result', { caller: liveCaller(), final: true }],
    ['the intent carries no caller environment', {}],
  ])('keeps ownership when %s', async (_label, scenario) => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-keep-')));
    try {
      await seedOwnedTeam(cwd, scenario.config ?? {});
      await seedCallerIntent(cwd, 'caller-recovery', scenario);
      const { result, processIntents } = await runOwnerOnce(cwd, scenario.raiser ?? null);
      expect(result).toBeUndefined();
      expect(processIntents).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps ownership when the caller lacks a name the worker needs and offers nothing this owner lacks', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-keep-two-names-')));
    process.env[HELD_NAME] = 'owner-held-value';
    process.env[OTHER_NAME] = 'owner-other-value';
    try {
      await seedOwnedTeamWithWorker(cwd, [HELD_NAME, OTHER_NAME]);
      await seedCallerIntent(cwd, 'caller-recovery', { caller: { ...liveCaller(), names: [HELD_NAME] } });
      const { result, processIntents } = await runOwnerOnce(cwd);
      expect(result).toBeUndefined();
      expect(processIntents).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('yields when the caller offers a name this owner lacks, even though it still lacks another needed name', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-two-names-')));
    process.env[HELD_NAME] = 'owner-held-value';
    try {
      await seedOwnedTeamWithWorker(cwd, [HELD_NAME, OTHER_NAME]);
      const intentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller: { ...liveCaller(), names: [OTHER_NAME] } });
      const { result, processIntents } = await runOwnerOnce(cwd);
      expect(result).toBe('yielded');
      expect(processIntents).not.toHaveBeenCalled();
      expect(existsSync(intentPath)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps ownership until its own request has a final result while its raiser lives, even with a caller waiting', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-own-hold-')));
    const { child, caller } = spawnLiveCaller([HELD_NAME]);
    try {
      await seedOwnedTeamWithWorker(cwd, [HELD_NAME]);
      await seedCallerIntent(cwd, 'own-recovery', { requestId: 'owner-request', workerName: 'worker-1' });
      await seedCallerIntent(cwd, 'caller-recovery', { caller });
      const raiser = { pid: process.pid, processStartedAt: currentProcessStartIdentity() ?? '' };
      const { result, execute, processIntents } = await runOwnerOnce(cwd, raiser);
      expect(result).toBeUndefined();
      expect(execute.mock.calls.map(([input]) => input.requestId)).toEqual(['owner-request']);
      expect(processIntents).toHaveBeenCalledTimes(1);
    } finally {
      child.kill();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not run the intent of a caller that takes ownership while this owner still holds its own request', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-own-hold-foreign-')));
    const { child, caller } = spawnLiveCaller([OTHER_NAME]);
    try {
      await seedOwnedTeamWithWorker(cwd, [HELD_NAME]);
      await seedCallerIntent(cwd, 'own-recovery', { requestId: 'owner-request', workerName: 'worker-1' });
      // The caller's intent sorts first by file name, so it would run first if the owner did not skip it.
      const callerIntentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller, requestId: 'caller-request' });
      const raiser = { pid: process.pid, processStartedAt: currentProcessStartIdentity() ?? '' };
      const execute = vi.fn();
      const result = await runPersistentRecoveryOwnerLoop({
        teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'owner-request', instanceId: INSTANCE_ID,
      }, {
        expectedEpoch: 1, raiser, execute, reconcileServices: vi.fn(async () => 'synced' as const), monitor: async () => null,
        verifyFence: () => true, shouldContinue: iteration => iteration < 1, sleep: async () => undefined,
      });
      expect(result).toBeUndefined();
      // The bootstrap run, then the own request's run inside processIntents: the owner serves its request while it holds it.
      expect(execute.mock.calls.map(([input]) => input.requestId)).toEqual(['owner-request', 'owner-request']);
      expect(existsSync(callerIntentPath)).toBe(true);
    } finally {
      child.kill();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each<[string, Partial<CallerScenario>, 'live' | 'dead']>([
    ['its own request has a final result', { final: true }, 'live'],
    ['its raiser is dead', {}, 'dead'],
    ['its own intent is older than 120 seconds', { createdAt: new Date(Date.now() - 121_000).toISOString() }, 'live'],
  ])('yields to a waiting caller once its own request is settled when %s', async (_label, ownScenario, raiserState) => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-own-release-')));
    const { child, caller } = spawnLiveCaller([HELD_NAME]);
    try {
      await seedOwnedTeamWithWorker(cwd, [HELD_NAME]);
      await seedCallerIntent(cwd, 'own-recovery', { ...ownScenario, requestId: 'owner-request', workerName: 'worker-1' });
      await seedCallerIntent(cwd, 'caller-recovery', { caller });
      const processStartedAt = currentProcessStartIdentity() ?? '';
      const raiser = raiserState === 'live'
        ? { pid: process.pid, processStartedAt }
        : { pid: 2147483646, processStartedAt };
      const { result, processIntents } = await runOwnerOnce(cwd, raiser);
      expect(result).toBe('yielded');
      expect(processIntents).not.toHaveBeenCalled();
    } finally {
      child.kill();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it('settles the owner before it hands over to a caller that stays alive', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-settle-')));
    try {
      await seedOwnedTeam(cwd);
      const intentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller: liveCaller() });
      const { result, execute, processIntents, settleBeforeYield } = await runOwnerOnce(cwd, null);
      expect(settleBeforeYield).toHaveBeenCalledWith(TEAM);
      expect(result).toBe('yielded');
      expect(execute.mock.calls.map(([input]) => input.requestId)).toEqual(['owner-request']);
      expect(processIntents).not.toHaveBeenCalled();
      expect(existsSync(intentPath)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('exits without serving the caller when the exit cleanup does not finish', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-unsettled-')));
    const { child, caller } = spawnLiveCaller([HELD_NAME]);
    try {
      await seedOwnedTeam(cwd);
      const intentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller });
      const settleBeforeYield = vi.fn(async () => {
        child.kill();
        await new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
        return false;
      });
      const { result, execute, processIntents } = await runOwnerOnce(cwd, null, settleBeforeYield);
      expect(settleBeforeYield).toHaveBeenCalledTimes(1);
      expect(result).toBe('yielded');
      expect(execute.mock.calls.map(([input]) => input.requestId)).toEqual(['owner-request']);
      expect(processIntents).not.toHaveBeenCalled();
      expect(existsSync(intentPath)).toBe(true);
    } finally {
      child.kill();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('asks the leader to retry the wake when the exit cleanup does not finish', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-unsettled-inbox-')));
    try {
      await seedOwnedTeam(cwd);
      await seedCallerIntent(cwd, 'caller-recovery', { caller: liveCaller() });
      const { result } = await runOwnerOnce(cwd, null, vi.fn(async () => false));
      expect(result).toBe('yielded');
      const inbox = readFileSync(leaderInboxPath(TEAM, cwd), 'utf-8');
      expect(inbox).toContain('## Recovery owner exited before its cleanup finished');
      expect(inbox).toContain('Retry the wake, or run recover-worker for worker-1, to resume them.');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('serves the intent of a caller that dies during the exit cleanup, instead of handing over', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-caller-dies-')));
    const { child, caller } = spawnLiveCaller([HELD_NAME]);
    try {
      await seedOwnedTeam(cwd);
      const intentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller, requestId: 'caller-request' });
      const intent = JSON.parse(readFileSync(intentPath, 'utf-8')) as RecoveryIntentRecord;
      const settleBeforeYield = vi.fn(async () => {
        child.kill();
        await new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
        return true;
      });
      const execute = vi.fn();
      const processIntents = vi.fn(async (_teamName: string, _cwd: string, _instanceId: string,
        skip: (record: RecoveryIntentRecord) => boolean) => {
        if (!skip(intent)) execute({ requestId: intent.request_id });
      });
      const result = await runPersistentRecoveryOwnerLoop({
        teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'owner-request', instanceId: INSTANCE_ID,
      }, {
        expectedEpoch: 1, execute, processIntents, reconcileServices: vi.fn(async () => 'synced' as const),
        monitor: async () => null, verifyFence: () => true, shouldContinue: iteration => iteration < 1,
        sleep: async () => undefined, settleBeforeYield,
      });
      expect(settleBeforeYield).toHaveBeenCalledTimes(1);
      expect(result).toBeUndefined();
      expect(execute.mock.calls.map(([input]) => input.requestId)).toEqual(['owner-request', 'caller-request']);
    } finally {
      child.kill();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  /** Faults injected into the hand-off: `mergeResumes` makes that many merge resumes throw, `callerCheck` fails the next instance assertion. */
  interface ResumeFaults {
    mergeResumes: number;
    callerCheck: boolean;
  }

  /** Loads runtime-cli with the merge resume and the commit cadence resume recorded into calls. */
  async function loadRuntimeCliRecordingResumes(calls: string[], faults: ResumeFaults = { mergeResumes: 0, callerCheck: false }) {
    vi.resetModules();
    vi.doMock('../runtime-v2.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../runtime-v2.js')>()),
      resumeTeamCadenceAfterHandOff: (teamName: string) => { calls.push(`resume-cadence:${teamName}`); },
    }));
    vi.doMock('../merge-orchestrator.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../merge-orchestrator.js')>()),
      resumeMergeOrchestrators: () => {
        calls.push('resume-merges');
        if (faults.mergeResumes > 0) {
          faults.mergeResumes -= 1;
          throw new Error('merge resume failed in test');
        }
      },
    }));
    vi.doMock('../team-instance.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../team-instance.js')>();
      return {
        ...actual,
        assertTeamInstanceUnderLock: async (input: Parameters<typeof actual.assertTeamInstanceUnderLock>[0]) => {
          if (faults.callerCheck) {
            faults.callerCheck = false;
            throw new Error('caller state unreadable in test');
          }
          return actual.assertTeamInstanceUnderLock(input);
        },
      };
    });
    return import('../runtime-cli.js');
  }

  function unloadRuntimeCliResumeSpies(): void {
    vi.doUnmock('../runtime-v2.js');
    vi.doUnmock('../merge-orchestrator.js');
    vi.doUnmock('../team-instance.js');
    vi.resetModules();
  }

  it('lifts the commit cadence hand-off after the merges resume, before the owner serves the next pass, when the caller dies during the exit cleanup', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-cadence-resume-')));
    const { child, caller } = spawnLiveCaller([HELD_NAME]);
    const calls: string[] = [];
    try {
      await seedOwnedTeam(cwd);
      const intentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller, requestId: 'caller-request' });
      const settleBeforeYield = vi.fn(async () => {
        calls.push('settle');
        child.kill();
        await new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
        return true;
      });
      const { runPersistentRecoveryOwnerLoop: runLoop } = await loadRuntimeCliRecordingResumes(calls);
      const execute = vi.fn();
      const processIntents = vi.fn(async () => undefined);
      const reconcileServices = vi.fn(async () => {
        calls.push('reconcile');
        return 'synced' as const;
      });
      const result = await runLoop({
        teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'owner-request', instanceId: INSTANCE_ID,
      }, {
        expectedEpoch: 1, execute, processIntents, reconcileServices, monitor: async () => null,
        verifyFence: () => true, shouldContinue: iteration => iteration < 1, sleep: async () => undefined, settleBeforeYield,
      });
      expect(result).toBeUndefined();
      // The cadence is lifted right after the merges, and the next synchronization pass runs only after both were lifted.
      expect(calls).toEqual(['settle', 'resume-merges', `resume-cadence:${TEAM}`, 'reconcile']);
      expect(execute.mock.calls.map(([input]) => input.requestId)).toEqual(['owner-request']);
      expect(processIntents).toHaveBeenCalledTimes(1);
      expect(existsSync(intentPath)).toBe(true);
    } finally {
      child.kill();
      unloadRuntimeCliResumeSpies();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps the commit cadence hand-off when the owner hands over to a caller that stays alive', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-cadence-kept-')));
    const calls: string[] = [];
    try {
      await seedOwnedTeam(cwd);
      const intentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller: liveCaller() });
      const settleBeforeYield = vi.fn(async () => {
        calls.push('settle');
        return true;
      });
      const { runPersistentRecoveryOwnerLoop: runLoop } = await loadRuntimeCliRecordingResumes(calls);
      const reconcileServices = vi.fn(async () => {
        calls.push('reconcile');
        return 'synced' as const;
      });
      const result = await runLoop({
        teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'owner-request', instanceId: INSTANCE_ID,
      }, {
        expectedEpoch: 1, reconcileServices, monitor: async () => null,
        verifyFence: () => true, shouldContinue: iteration => iteration < 1, sleep: async () => undefined, settleBeforeYield,
      });
      // The exit path only returns 'yielded'; the process then exits, which drops the in-memory hand-off mark with it.
      expect(result).toBe('yielded');
      expect(calls).toEqual(['settle']);
      expect(existsSync(intentPath)).toBe(true);
    } finally {
      unloadRuntimeCliResumeSpies();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('resumes the commit cadence and the merges when the caller state cannot be read after the cleanup', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-caller-unknown-')));
    const calls: string[] = [];
    const faults: ResumeFaults = { mergeResumes: 0, callerCheck: false };
    let settledOnce = false;
    try {
      await seedOwnedTeam(cwd);
      await seedCallerIntent(cwd, 'caller-recovery', { caller: liveCaller() });
      const settleBeforeYield = vi.fn(async () => {
        calls.push('settle');
        // The first cleanup is followed by an unreadable caller state; later cleanups see a readable one.
        if (!settledOnce) {
          settledOnce = true;
          faults.callerCheck = true;
        }
        return true;
      });
      const { runPersistentRecoveryOwnerLoop: runLoop } = await loadRuntimeCliRecordingResumes(calls, faults);
      const result = await runLoop({
        teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'owner-request', instanceId: INSTANCE_ID,
      }, {
        expectedEpoch: 1, execute: vi.fn(), processIntents: vi.fn(async () => undefined),
        reconcileServices: vi.fn(async () => 'synced' as const), monitor: async () => null,
        verifyFence: () => true, shouldContinue: iteration => iteration < 1, sleep: async () => undefined, settleBeforeYield,
      });
      // An unreadable caller state is no hand-over: both resumes run and the owner serves on, until the next pass hands over.
      expect(calls).toEqual(['settle', 'resume-merges', `resume-cadence:${TEAM}`, 'settle']);
      expect(result).toBe('yielded');
    } finally {
      unloadRuntimeCliResumeSpies();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('retries a failed merge resume on the next pass, and lifts the commit cadence right after the failure', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-merge-retry-')));
    const { child, caller } = spawnLiveCaller([HELD_NAME]);
    const calls: string[] = [];
    const faults: ResumeFaults = { mergeResumes: 1, callerCheck: false };
    try {
      await seedOwnedTeam(cwd);
      const intentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller, requestId: 'caller-request' });
      const settleBeforeYield = vi.fn(async () => {
        calls.push('settle');
        child.kill();
        await new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
        return true;
      });
      const { runPersistentRecoveryOwnerLoop: runLoop } = await loadRuntimeCliRecordingResumes(calls, faults);
      const reconcileServices = vi.fn(async () => {
        calls.push('reconcile');
        return 'synced' as const;
      });
      const result = await runLoop({
        teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'owner-request', instanceId: INSTANCE_ID,
      }, {
        expectedEpoch: 1, execute: vi.fn(), processIntents: vi.fn(async () => undefined), reconcileServices,
        monitor: async () => null, verifyFence: () => true, shouldContinue: iteration => iteration < 1,
        sleep: async () => undefined, settleBeforeYield,
      });
      expect(result).toBeUndefined();
      // The failed resume does not hold back the cadence. The next pass, which keeps serving, resumes the merges before it reconciles.
      expect(calls).toEqual(['settle', 'resume-merges', `resume-cadence:${TEAM}`, 'resume-merges', 'reconcile']);
      expect(existsSync(intentPath)).toBe(true);
    } finally {
      child.kill();
      unloadRuntimeCliResumeSpies();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('runs the default exit cleanup, the commit cadence stop and then the merge quiesce, before it hands over', async () => {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'runtime-cli-yield-default-cleanup-')));
    const calls: string[] = [];
    vi.resetModules();
    vi.doMock('../runtime-v2.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../runtime-v2.js')>()),
      stopTeamCadenceForHandOff: async (teamName: string) => { calls.push(`cadence:${teamName}`); },
    }));
    vi.doMock('../merge-orchestrator.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../merge-orchestrator.js')>()),
      quiesceMergeOrchestrators: async (timeoutMs: number) => { calls.push(`quiesce:${timeoutMs}`); return true; },
    }));
    try {
      await seedOwnedTeam(cwd);
      const intentPath = await seedCallerIntent(cwd, 'caller-recovery', { caller: liveCaller() });
      const { runPersistentRecoveryOwnerLoop: runLoop } = await import('../runtime-cli.js');
      const result = await runLoop({
        teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'owner-request', instanceId: INSTANCE_ID,
      }, {
        expectedEpoch: 1, execute: vi.fn(), processIntents: vi.fn(), reconcileServices: vi.fn(async () => 'synced' as const),
        monitor: async () => null, verifyFence: () => true, shouldContinue: iteration => iteration < 1, sleep: async () => undefined,
      });
      expect(result).toBe('yielded');
      expect(calls).toHaveLength(2);
      expect(calls[0]).toBe(`cadence:${TEAM}`);
      expect(calls[1]).toMatch(/^quiesce:\d+$/);
      expect(existsSync(intentPath)).toBe(true);
    } finally {
      unloadRuntimeCliResumeSpies();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('recovery owner exit cleanup', () => {
  function stubStderr() {
    return vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  }
  let stderr: ReturnType<typeof stubStderr>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    stderr = stubStderr();
  });
  afterEach(() => {
    stderr.mockRestore();
    vi.useRealTimers();
  });

  it('starts the commit cadence stop before the merge quiesce, and reports nothing when both finish', async () => {
    const calls: string[] = [];
    await settleRecoveryOwnerBeforeExit('exit-team', 1000, {
      stopCadence: async (teamName) => { calls.push(`cadence:${teamName}`); },
      quiesce: async (timeoutMs) => { calls.push(`quiesce:${timeoutMs}`); return true; },
    });
    expect(calls).toEqual(['cadence:exit-team', 'quiesce:1000']);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('still waits for the merges when the cadence cannot be stopped', async () => {
    const quiesce = vi.fn(async (_timeoutMs: number) => true);
    await settleRecoveryOwnerBeforeExit('exit-team', 1000, {
      stopCadence: async () => { throw new Error('hook file is locked'); },
      quiesce,
    });
    expect(quiesce).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('commit cadence was not stopped: hook file is locked'));
  });

  it('gives the merge wait the full shared bound while the cadence stop is still running', async () => {
    const quiesce = vi.fn(async (_timeoutMs: number) => true);
    const settled = settleRecoveryOwnerBeforeExit('exit-team', 1000, {
      stopCadence: () => new Promise<void>((resolve) => { setTimeout(resolve, 400); }),
      quiesce,
    });
    expect(quiesce).toHaveBeenCalledWith(1000);
    await vi.advanceTimersByTimeAsync(400);
    await expect(settled).resolves.toBe(true);
  });

  it('still quiesces the merges when the cadence stop hangs, and exits at the shared bound', async () => {
    const quiesce = vi.fn(async (_timeoutMs: number) => true);
    let done = false;
    const settled = settleRecoveryOwnerBeforeExit('exit-team', 1000, {
      stopCadence: () => new Promise<void>(() => undefined),
      quiesce,
    }).then((settledResult) => { done = settledResult === false; });
    expect(quiesce).toHaveBeenCalledWith(1000);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await settled;
    expect(done).toBe(true);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('exits before its cleanup finished'));
  });

  it('exits at the shared bound when a merge never ends', async () => {
    const settled = settleRecoveryOwnerBeforeExit('exit-team', 1000, {
      stopCadence: async () => undefined,
      quiesce: () => new Promise<boolean>(() => undefined),
    });
    await vi.advanceTimersByTimeAsync(1000);
    await settled;
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('exits before its cleanup finished'));
  });

  it('reports a merge still running when the wait ends unfinished, and does not throw when the wait fails', async () => {
    expect(await settleRecoveryOwnerBeforeExit('exit-team', 1000, {
      stopCadence: async () => undefined,
      quiesce: async () => false,
    })).toBe(false);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('recovery owner exits while a merge is still running'));

    stderr.mockClear();
    await expect(settleRecoveryOwnerBeforeExit('exit-team', 1000, {
      stopCadence: async () => undefined,
      quiesce: async () => { throw new Error('merge lock lost'); },
    })).resolves.toBe(false);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('merge quiesce failed: merge lock lost'));
  });
  it('lets a 10 s commit wait of the fallback poller end inside the default cleanup bound', async () => {
    const quiesce = vi.fn(async (_timeoutMs: number) => true);
    // The fallback poller's stop() waits up to 10 s for the commits still running, and that wait starts inside the cleanup.
    const settled = settleRecoveryOwnerBeforeExit('exit-team', undefined, {
      stopCadence: () => new Promise<void>((resolve) => { setTimeout(resolve, 10_000); }),
      quiesce,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(settled).resolves.toBe(true);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('uses the commit cadence stop and the merge quiesce by default, and reports a settled exit', async () => {
    const calls: string[] = [];
    vi.resetModules();
    vi.doMock('../runtime-v2.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../runtime-v2.js')>()),
      stopTeamCadenceForHandOff: async (teamName: string) => { calls.push(`cadence:${teamName}`); },
    }));
    vi.doMock('../merge-orchestrator.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../merge-orchestrator.js')>()),
      quiesceMergeOrchestrators: async (timeoutMs: number) => { calls.push(`quiesce:${timeoutMs}`); return true; },
    }));
    try {
      const { settleRecoveryOwnerBeforeExit: settleWithDefaults } = await import('../runtime-cli.js');
      await expect(settleWithDefaults('exit-team', 1000)).resolves.toBe(true);
      expect(calls[0]).toBe('cadence:exit-team');
      expect(calls[1]).toMatch(/^quiesce:\d+$/);
      expect(calls).toHaveLength(2);
    } finally {
      vi.doUnmock('../runtime-v2.js');
      vi.doUnmock('../merge-orchestrator.js');
      vi.resetModules();
    }
  });
});

describe('worker launch descriptor digest', () => {
  it('runs nothing when the descriptor file is not the one the host put on the command line', async () => {
    const argv = process.argv;
    const run = vi.fn();
    vi.resetModules();
    vi.doMock('../worker-launch-ack.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../worker-launch-ack.js')>()),
      readAndConsumeWorkerLaunchDescriptor: async () => ({ authority_digest: 'rewritten' }),
      runWorkerLaunchBootstrap: run,
    }));
    try {
      const { runWorkerLaunchFromEnvironment } = await import('../runtime-cli.js');
      process.argv = ['node', 'runtime-cli.cjs', '--worker-launch', 'written-by-host'];
      process.env.OMC_WORKER_LAUNCH_SPEC_FILE = '/unused/bootstrap.json';
      await expect(runWorkerLaunchFromEnvironment()).rejects.toThrow('worker_launch_descriptor_replaced');
      expect(run).not.toHaveBeenCalled();
    } finally {
      process.argv = argv;
      delete process.env.OMC_WORKER_LAUNCH_SPEC_FILE;
      vi.doUnmock('../worker-launch-ack.js');
      vi.resetModules();
    }
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { absPath, TeamPaths } from '../state-paths.js';
import type { TeamConfig } from '../types.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';

// A recovery that resumes a worker's provider conversation: the arguments of the provider process, the decision record that
// keeps them stable, and what the owner does with the result. The provider, tmux and the binary resolver are stubbed; the
// team state files are real.

vi.mock('../model-contract.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../model-contract.js')>(),
  resolveValidatedBinaryPath: (agentType?: string) => `/usr/bin/${agentType ?? 'claude'}`,
  buildWorkerArgv: (agentType?: string) => [`/usr/bin/${agentType ?? 'claude'}`],
  assertHeadlessSupported: () => {},
  isHeadlessSupportedOnPlatform: () => true,
}));

const TEAM = 'recovery-conversation';
const WORKER = 'worker-1';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const RECOVERY = 'recovery-1';
const NOW = '2026-12-31T04:00:00.000Z';
const CLAUDE_ARGS = ['--dangerously-skip-permissions', '--model', 'opus'];
const CODEX_ARGS = ['--model', 'gpt-5'];
const OWNERSHIP = {
  provider: 'tmux',
  providerTarget: 'demo-session:0',
  paneId: '%2',
  splitTarget: '',
  leaderPaneId: '%1',
  reservedPaneIds: [],
  source: 'adopted',
};

// A git repository with one commit, so the worker's checks of its working directory find a repository.
function initLeaderRepo(dir: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-q']);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(['config', 'user.email', 'test@test.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, '.gitignore'), '.omc/\n');
  writeFileSync(join(dir, 'README.md'), '# Test\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Initial commit']);
}

describe('a recovery that resumes the worker conversation', () => {
  let cwd = '';
  let home = '';

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'recovery-conversation-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    cwd = await mkdtemp(join(tmpdir(), 'recovery-conversation-'));
    initLeaderRepo(cwd);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (cwd) removeWithPushGuards(cwd);
    if (home) await rm(home, { recursive: true, force: true });
  });

  function workerDir(): string {
    return absPath(cwd, TeamPaths.workerDir(TEAM, WORKER));
  }

  function recordFile(): string {
    return join(workerDir(), 'provider-session.json');
  }

  function decisionFile(): string {
    return absPath(cwd, TeamPaths.recoveryConversation(TEAM, RECOVERY));
  }

  async function recordConversation(record: Record<string, unknown>): Promise<void> {
    await mkdir(workerDir(), { recursive: true });
    await writeFile(recordFile(), JSON.stringify(record), 'utf8');
  }

  async function writeTranscript(): Promise<string> {
    const path = join(cwd, 'claude-session.jsonl');
    await writeFile(path, '{}\n', 'utf8');
    return path;
  }

  /** The Codex rollout of session c-1, where the Codex home of a worker with no account keeps it. */
  function writeCodexRollout(): string {
    const dir = join(home, '.codex', 'sessions', '2026', '12', '31');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'rollout-2026-12-31T04-00-00-c-1.jsonl');
    writeFileSync(path, '{}\n');
    return path;
  }

  function claudeRecord(transcriptPath: string | null, launchAttemptId = 'attempt-1'): Record<string, unknown> {
    return {
      schema_version: 1,
      provider: 'claude',
      session_id: 's-1',
      transcript_path: transcriptPath,
      cwd,
      launch_attempt_id: launchAttemptId,
      host_pid: 100,
      source: 'hook',
      recorded_at: NOW,
    };
  }

  function codexRecord(): Record<string, unknown> {
    return {
      schema_version: 1,
      provider: 'codex',
      session_id: 'c-1',
      transcript_path: null,
      cwd,
      launch_attempt_id: 'attempt-1',
      host_pid: null,
      source: 'rollout',
      recorded_at: NOW,
    };
  }

  function descriptor(provider: string, args: readonly string[]): Record<string, unknown> {
    return { schema_version: 1, provider, model: null, binary: `/usr/bin/${provider}`, args: [...args] };
  }

  function worker(provider: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      name: WORKER,
      index: 1,
      role: 'executor',
      assigned_tasks: [],
      worker_cli: provider,
      working_dir: cwd,
      launch_env: {},
      launch_attempt_id: 'attempt-1',
      ...overrides,
    };
  }

  /** Builds the recovery pane of the worker with the given launch descriptor; `resume` sets the owner's resume request. */
  async function pendingFor(
    launch: Record<string, unknown>,
    options: { resume?: boolean } = {},
  ) {
    const { buildRecoveryPaneContext } = await import('../runtime-v2.js');
    return buildRecoveryPaneContext(
      {
        teamName: TEAM,
        cwd,
        workerName: WORKER,
        requestId: 'request-1',
        instanceId: INSTANCE_ID,
        ...(options.resume ? { resumeConversation: true } : {}),
      } as never,
      { workerName: WORKER, recoveryId: RECOVERY, replacementGeneration: 1 } as never,
      worker(String(launch.provider)) as never,
      launch as never,
      OWNERSHIP as never,
      'pane-attempt-1',
      INSTANCE_ID as never,
    );
  }

  it('reopens a Claude conversation with --resume before the launch arguments', async () => {
    await recordConversation(claudeRecord(await writeTranscript()));
    const pending = await pendingFor(descriptor('claude', CLAUDE_ARGS), { resume: true });
    expect(pending.gate.providerArgv).toEqual(['/usr/bin/claude', '--resume', 's-1', ...CLAUDE_ARGS]);
    expect(pending.conversation).toMatchObject({ conversation: 'resumed', session_id: 's-1' });
  });

  it('reopens a Codex conversation with resume as the last arguments', async () => {
    await recordConversation(codexRecord());
    writeCodexRollout();
    const pending = await pendingFor(descriptor('codex', CODEX_ARGS), { resume: true });
    expect(pending.gate.providerArgv).toEqual(['/usr/bin/codex', ...CODEX_ARGS, 'resume', 'c-1']);
    expect(pending.conversation).toMatchObject({ conversation: 'resumed', session_id: 'c-1' });
  });

  it('starts fresh with transcript_missing when the Claude transcript has been removed', async () => {
    const transcript = await writeTranscript();
    await recordConversation(claudeRecord(transcript));
    await rm(transcript);
    const pending = await pendingFor(descriptor('claude', CLAUDE_ARGS), { resume: true });
    expect(pending.gate.providerArgv).toEqual(['/usr/bin/claude', ...CLAUDE_ARGS]);
    expect(pending.conversation).toMatchObject({
      conversation: 'fresh',
      reason: 'transcript_missing',
      session_id: 's-1',
    });
  });

  it('starts fresh when the record belongs to an earlier launch of the worker', async () => {
    await recordConversation(claudeRecord(await writeTranscript(), 'attempt-0'));
    const pending = await pendingFor(descriptor('claude', CLAUDE_ARGS), { resume: true });
    expect(pending.gate.providerArgv).toEqual(['/usr/bin/claude', ...CLAUDE_ARGS]);
    expect(pending.conversation).toMatchObject({ conversation: 'fresh', reason: 'belongs_to_earlier_launch' });
  });

  it('starts fresh when the worker has no recorded conversation', async () => {
    const pending = await pendingFor(descriptor('claude', CLAUDE_ARGS), { resume: true });
    expect(pending.gate.providerArgv).toEqual(['/usr/bin/claude', ...CLAUDE_ARGS]);
    expect(pending.conversation).toMatchObject({ conversation: 'fresh', reason: 'conversation_not_recorded' });
  });

  it('starts fresh for a provider that has no resume', async () => {
    const pending = await pendingFor(descriptor('gemini', []), { resume: true });
    expect(pending.gate.providerArgv).toEqual(['/usr/bin/gemini']);
    expect(pending.conversation).toMatchObject({ conversation: 'fresh', reason: 'provider_not_supported' });
  });

  it('leaves the launch descriptor as it was', async () => {
    await recordConversation(claudeRecord(await writeTranscript()));
    const launch = descriptor('claude', CLAUDE_ARGS);
    const before = JSON.stringify(launch);
    await pendingFor(launch, { resume: true });
    expect(JSON.stringify(launch)).toBe(before);
  });

  it('gives every call of one recovery the same arguments, even after the transcript is removed', async () => {
    const transcript = await writeTranscript();
    await recordConversation(claudeRecord(transcript));
    const first = await pendingFor(descriptor('claude', CLAUDE_ARGS), { resume: true });
    await rm(transcript);
    const second = await pendingFor(descriptor('claude', CLAUDE_ARGS), { resume: true });
    expect(second.gate.providerArgv).toEqual(first.gate.providerArgv);
    expect(second.conversation).toEqual(first.conversation);
    expect(existsSync(decisionFile())).toBe(true);
  });

  it('writes no decision record for a recovery that does not ask to resume', async () => {
    await recordConversation(claudeRecord(await writeTranscript()));
    const pending = await pendingFor(descriptor('claude', CLAUDE_ARGS));
    expect(pending.gate.providerArgv).toEqual(['/usr/bin/claude', ...CLAUDE_ARGS]);
    expect(pending.conversation).toBeUndefined();
    expect(existsSync(decisionFile())).toBe(false);
  });

  it('does not decide again from a decision record that is corrupt', async () => {
    await mkdir(join(decisionFile(), '..'), { recursive: true });
    await writeFile(decisionFile(), '{"schema_version":1,', 'utf8');
    await recordConversation(claudeRecord(await writeTranscript()));
    await expect(pendingFor(descriptor('claude', CLAUDE_ARGS), { resume: true })).rejects.toThrow();
    expect(await readFile(decisionFile(), 'utf8')).toBe('{"schema_version":1,');
  });

  it('reports a fresh conversation and its reason with the outcome of the recovery', async () => {
    const transcript = await writeTranscript();
    await recordConversation(claudeRecord(transcript));
    await rm(transcript);
    await pendingFor(descriptor('claude', CLAUDE_ARGS), { resume: true });
    const { finalizeRecoveryOwnerResult } = await import('../runtime-v2.js');
    const result = spawnFailed();
    const finalized = await finalizeRecoveryOwnerResult(
      ownerInput(cwd, true) as never,
      RECOVERY,
      result as never,
      ownerDeps(ownerConfig(cwd, [worker('claude')])) as never,
    );
    expect(finalized).toMatchObject({ outcome: 'failed', conversation: 'fresh', conversation_reason: 'transcript_missing' });
  });

  it('adds no conversation fields when the recovery did not ask to resume', async () => {
    const { finalizeRecoveryOwnerResult } = await import('../runtime-v2.js');
    const result = spawnFailed();
    expect(await finalizeRecoveryOwnerResult(
      ownerInput(cwd, false) as never,
      RECOVERY,
      result as never,
      ownerDeps(ownerConfig(cwd, [worker('claude')])) as never,
    )).toBe(result);
  });

  it('moves a resumed Codex record to the replacement launch attempt', async () => {
    await recordConversation(codexRecord());
    const rollout = writeCodexRollout();
    await pendingFor(descriptor('codex', CODEX_ARGS), { resume: true });
    const { finalizeRecoveryOwnerResult } = await import('../runtime-v2.js');
    const result = {
      outcome: 'recovered',
      committed: true,
      oldPaneId: '%1',
      newPaneId: '%2',
      activation: 'services_pending',
      requeuedTaskIds: [],
      requestId: 'request-1',
      recoveryId: RECOVERY,
      teamName: TEAM,
      workerName: WORKER,
      updatedAt: NOW,
    };
    const config = ownerConfig(cwd, [worker('codex', { launch_attempt_id: 'attempt-2' })]);
    const finalized = await finalizeRecoveryOwnerResult(
      ownerInput(cwd, true) as never,
      RECOVERY,
      result as never,
      ownerDeps(config) as never,
    );
    expect(finalized).toMatchObject({ outcome: 'recovered', conversation: 'resumed' });
    expect(JSON.parse(await readFile(recordFile(), 'utf8'))).toMatchObject({
      provider: 'codex',
      session_id: 'c-1',
      launch_attempt_id: 'attempt-2',
      transcript_path: rollout,
      source: 'rollout',
    });
  });

  it.each([
    ['invalid JSON', '{"schema_version":1,'],
    ['a record of another schema', JSON.stringify({ schema_version: 2 })],
  ])('finalizes the recovery and releases active_recovery when the decision record is %s', async (_label, content) => {
    await mkdir(join(decisionFile(), '..'), { recursive: true });
    await writeFile(decisionFile(), content, 'utf8');
    const { finalizeRecoveryOwnerResult } = await import('../runtime-v2.js');
    const deps = statefulOwnerDeps(ownerConfig(cwd, [worker('claude')]));
    const finalized = await finalizeRecoveryOwnerResult(
      ownerInput(cwd, true) as never,
      RECOVERY,
      launchDescriptorUnresolvable() as never,
      deps as never,
    );
    expect(finalized).toMatchObject({ outcome: 'failed', error: 'launch_descriptor_unresolvable' });
    expect(finalized).not.toHaveProperty('conversation');
    expect(deps.current().config.active_recovery).toBeUndefined();
    expect(deps.current().config.last_recovery).toMatchObject({ recovery_id: RECOVERY, phase: 'failed' });
    expect(deps.publishFinal).toHaveBeenCalledWith(expect.anything(), RECOVERY, finalized);
  });

  it('finalizes a refusal of an unreadable decision record without a reservation and releases active_recovery', async () => {
    await mkdir(join(decisionFile(), '..'), { recursive: true });
    await writeFile(decisionFile(), '{"schema_version":1,', 'utf8');
    const { finalizeRecoveryOwnerResult } = await import('../runtime-v2.js');
    const deps = statefulOwnerDeps(ownerConfig(cwd, [worker('claude')]));
    const refusal = {
      outcome: 'failed',
      committed: false,
      error: 'invalid_persisted_state',
      requestId: 'request-1',
      recoveryId: RECOVERY,
      teamName: TEAM,
      workerName: WORKER,
      updatedAt: NOW,
    };
    const finalized = await finalizeRecoveryOwnerResult(
      ownerInput(cwd, true) as never,
      RECOVERY,
      refusal as never,
      deps as never,
    );
    expect(finalized).toMatchObject({ outcome: 'failed', error: 'invalid_persisted_state' });
    expect(finalized).not.toHaveProperty('reservationsWritten');
    expect(finalized).not.toHaveProperty('conversation');
    expect(deps.current().config.active_recovery).toBeUndefined();
    expect(deps.current().config.last_recovery).toMatchObject({ recovery_id: RECOVERY, phase: 'failed' });
  });
});

/** The result of a recovery attempt whose replacement could not be built: final, with no reservation left to retry. */
function launchDescriptorUnresolvable() {
  return {
    outcome: 'failed',
    committed: false,
    error: 'launch_descriptor_unresolvable',
    requestId: 'request-1',
    recoveryId: RECOVERY,
    teamName: TEAM,
    workerName: WORKER,
    updatedAt: NOW,
  };
}

/** The result of a recovery attempt whose replacement failed to spawn: a transient failure the owner retries. */
function spawnFailed() {
  return {
    outcome: 'failed',
    committed: false,
    error: 'spawn_failed',
    requestId: 'request-1',
    recoveryId: RECOVERY,
    teamName: TEAM,
    workerName: WORKER,
    updatedAt: NOW,
  };
}

function ownerInput(cwd: string, resume: boolean) {
  return {
    teamName: TEAM,
    cwd,
    workerName: WORKER,
    requestId: 'request-1',
    instanceId: INSTANCE_ID,
    ...(resume ? { resumeConversation: true } : {}),
  };
}

function ownerConfig(cwd: string, workers: Array<Record<string, unknown>>): TeamConfig {
  return {
    name: TEAM,
    instance_id: INSTANCE_ID,
    worker_count: workers.length,
    workers,
    agent_type: 'claude',
    created_at: NOW,
    tmux_session: `${TEAM}:0`,
    leader_cwd: cwd,
    state_revision: 5,
    runtime_owner_epoch: { epoch: 2, nonce: 'owner-nonce', pid: process.pid, process_started_at: 'process-start', created_at: NOW },
    active_recovery: {
      request_id: 'request-1',
      recovery_id: RECOVERY,
      worker_name: WORKER,
      owner_epoch: 2,
      owner_nonce: 'owner-nonce',
      phase: 'reserved',
      state_revision: 5,
      created_at: NOW,
      updated_at: NOW,
    },
  } as unknown as TeamConfig;
}

function ownerDeps(config: TeamConfig) {
  return {
    readRevisionedConfig: async () => ({ config, stateRevision: 5 }),
    saveConfigAtRevision: async () => true,
    publishFinal: vi.fn(),
  };
}

/** Owner dependencies that store each saved config and run its verification, as the team state does. */
function statefulOwnerDeps(initial: TeamConfig) {
  let current = { config: initial, stateRevision: 5 };
  return {
    current: () => current,
    publishFinal: vi.fn((_input: unknown, _recoveryId: string, result: unknown) => result),
    readRevisionedConfig: async () => current,
    saveConfigAtRevision: async (
      config: TeamConfig,
      expectedRevision: number,
      _cwd: string,
      verify?: () => Promise<void>,
    ) => {
      if (current.stateRevision !== expectedRevision) return false;
      current = { config, stateRevision: config.state_revision ?? expectedRevision + 1 };
      await verify?.();
      return true;
    },
  };
}

describe('startup failures of a resumed conversation', () => {
  it.each([
    ['worker_startup_evidence_missing', false, true],
    ['worker_startup_not_ready:claude_resume_choice_pending', false, true],
    ['worker_notify_failed:codex_resume_picker_active', false, true],
    ['worker_startup_not_ready:selector_persistent', false, true],
    ['worker_startup_not_ready:readiness_timeout', false, true],
    ['worker_startup_not_ready:readiness_timeout_pane_busy', false, false],
    ['worker_startup_evidence_missing_pane_busy', false, false],
    ['worker_startup_not_ready:unrelated_reason', false, false],
    ['startup_ack_timeout', false, false],
    ['provider_exited', true, true],
    ['startup_ack_timeout', true, true],
  ] as const)('%s with providerGone=%s ends the attempt: %s', async (failure, providerGone, expected) => {
    const { isResumeStartupFailure } = await import('../runtime-v2.js');
    expect(isResumeStartupFailure(failure, providerGone)).toBe(expected);
  });
});

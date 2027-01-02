import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const actions = vi.hoisted(() => ({
  cleanupSessionOwnedTeams: vi.fn(async () => ({ attempted: [], cleaned: [], failed: [] })),
  cleanupSessionPython: vi.fn(async () => undefined),
  cleanupSessionReplies: vi.fn(async () => undefined),
  runSessionEndCallbacks: vi.fn(async () => undefined),
  runSessionEndNotifications: vi.fn(async () => undefined),
  runSessionEndOpenClaw: vi.fn(async () => undefined),
  runForegroundSessionEndCleanup: vi.fn(async () => undefined),
  exportSessionSummary: vi.fn(() => undefined),
  prepareSessionEndWorkerInput: vi.fn(async (_directory: string, input: Record<string, unknown>) => ({
    transcriptPath: input.transcript_path,
    cwd: input.cwd,
    reason: input.reason,
    input,
    metrics: { session_id: (input as { session_id?: string }).session_id, reason: input.reason },
    initialTeamNames: [],
  })),
}));
const processIdentity = vi.hoisted(() => ({
  getProcessStartIdentity: vi.fn(async () => 'test-process-start'),
  isProcessIdentityLive: vi.fn(async () => 'dead' as const),
}));
const actionRunnerDefault = vi.hoisted(() => async (_context: unknown, execute: () => Promise<void>) => {
  await execute();
  return { code: 'completed', completed: true };
});
const actionRunner = vi.hoisted(() => ({
  runSessionEndAction: vi.fn(actionRunnerDefault),
}));

const releaseFaults = vi.hoisted(() => ({ remaining: 0, stallMs: 0, calls: 0 }));
const reapHooks = vi.hoisted(() => ({ afterReap: null as null | (() => void) }));

vi.mock('../index.js', () => actions);
vi.mock('../cleanup-manifest.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../cleanup-manifest.js')>();
  return {
    ...actual,
    releaseSessionEndJob: (...args: Parameters<typeof actual.releaseSessionEndJob>) => {
      releaseFaults.calls++;
      if (releaseFaults.remaining > 0) { releaseFaults.remaining--; if (releaseFaults.stallMs) vi.setSystemTime(Date.now() + releaseFaults.stallMs); return null; }
      return actual.releaseSessionEndJob(...args);
    },
    reapStaleSessionEndOwner: (...args: Parameters<typeof actual.reapStaleSessionEndOwner>) => {
      const job = actual.reapStaleSessionEndOwner(...args);
      const afterReap = reapHooks.afterReap;
      reapHooks.afterReap = null;
      afterReap?.();
      return job;
    },
  };
});
vi.mock('../../../platform/process-utils.js', () => processIdentity);
vi.mock('../action-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../action-runner.js')>()),
  ...actionRunner,
}));
vi.mock('../../../lib/presence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/presence.js')>();
  return { ...actual, readSessionEndPresence: vi.fn(async () => ({ state: 'active' as const, source: 'cmd' as const, idleSeconds: 3 })) };
});
vi.mock('../../../notifications/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../notifications/config.js')>();
  return { ...actual, getNotificationConfig: vi.fn(actual.getNotificationConfig) };
});
// executeSpawnNext must never reach the real spawn in tests; the self-heal test
// asserts the backstop hands the enqueued chain to it.
vi.mock('../spawn-next.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../spawn-next.js')>();
  return { ...actual, executeSpawnNext: vi.fn(() => undefined) };
});

import { claimSessionEndAction, claimSessionEndDiscoveryTickets, claimSessionEndJob, isManifestTerminal, sessionEndJobPath, sessionEndJobsDirectory, markSessionEndActionRunner, mutateSessionEndJob, releaseSessionEndJob, prepareCoreManifest, readSessionEndJob, sealCoreManifest, sealWikiManifest, takeSessionEndDiscoveryPage, updateSessionEndActionPayload } from '../cleanup-manifest.js';
import { processSessionEndWorker, reconcileSessionEndJobs, workerEnvironment } from '../worker.js';
import { runnerEnvironment, runnerSuperseded } from '../action-runner.js';
import { AFK_INCLUDE_USER_SETTINGS_ENV, executeSpawnNext } from '../spawn-next.js';
import { getGlobalOmcStatePath, getGlobalOmcStateRoot } from '../../../utils/paths.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { readSessionEndPresence } from '../../../lib/presence.js';
import { getNotificationConfig } from '../../../notifications/config.js';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';

const directories: string[] = [];
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

function project(): string {
  const directory = mkdtempSync(join(tmpdir(), 'omc-session-end-worker-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  directories.push(directory);
  return directory;
}

/** Writes the last-start.json that SessionStart writes on every start; a start after a job was created means the session was resumed. */
function markSessionStarted(directory: string, sessionId: string, startedAt: string): void {
  const dir = join(getOmcRoot(directory), 'state', 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'last-start.json'), JSON.stringify({ session_id: sessionId, started_at: startedAt }));
}

/** The real runner arms the action before it runs; only an armed action may update the job. */
function armActionsBeforeRun(directory: string, sessionId: string): void {
  actionRunner.runSessionEndAction.mockImplementation(async (context: unknown, execute: () => Promise<void>) => {
    const run = context as { ownerNonce: string; actionName: Parameters<typeof markSessionEndActionRunner>[3]; runnerNonce: string };
    for (const phase of ['started', 'armed'] as const) markSessionEndActionRunner(directory, sessionId, run.ownerNonce, run.actionName, run.runnerNonce, phase);
    await execute();
    return { code: 'completed', completed: true };
  });
}

/** The worker exit records of a directory; empty until a worker writes one. */
function workerExitRecords(directory: string): string {
  const file = join(sessionEndJobsDirectory(directory), 'worker-exits.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

/** Runs `run` as on a platform with no kernel boot id (macOS, Windows), where the boot identity of a job is null. */
async function onPlatformWithoutBootId(run: () => Promise<void>): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
  try {
    await run();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

afterEach(() => {
  vi.clearAllMocks();
  releaseFaults.remaining = 0;
  releaseFaults.stallMs = 0;
  releaseFaults.calls = 0;
  reapHooks.afterReap = null;
  actionRunner.runSessionEndAction.mockImplementation(actionRunnerDefault);
  processIdentity.getProcessStartIdentity.mockResolvedValue('test-process-start');
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
});

describe('SessionEnd durable worker', () => {
  it('concurrent workers execute each action at most once and leave a recoverable manifest', async () => {
    const directory = project();
    const sessionId = 'two-workers';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();

    await Promise.all([
      processSessionEndWorker({ directory, sessionId }),
      processSessionEndWorker({ directory, sessionId }),
    ]);

    const manifest = readSessionEndJob(directory, sessionId)!;
    expect(manifest.owner).toBeNull();
    expect(manifest.phase).toBe('complete');
    expect(manifest.actions['wiki-capture']).toMatchObject({ status: 'completed', attempts: 0 });
    for (const [name, action] of Object.entries(manifest.actions)) {
      if (name === 'wiki-capture') continue;
      expect(action).toMatchObject({ status: 'completed', attempts: 1, runner: { phase: 'terminal' } });
    }
    expect(actions.cleanupSessionOwnedTeams).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionPython).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionReplies).toHaveBeenCalledTimes(1);
    expect(actions.runSessionEndCallbacks).toHaveBeenCalledTimes(1);
    expect(actions.runSessionEndNotifications).toHaveBeenCalledTimes(1);
    expect(actions.runSessionEndOpenClaw).toHaveBeenCalledTimes(1);
  });

  it('releases its own job when the lease generation moved under it (#4844)', async () => {
    const directory = project();
    const sessionId = 'release-generation-drift';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    actionRunner.runSessionEndAction.mockImplementationOnce(async () => {
      const job = readSessionEndJob(directory, sessionId)!;
      mutateSessionEndJob(directory, sessionId, job.revision, (current) => { current.owner!.leaseGeneration += 1; });
      return { code: 'completed', completed: true };
    });

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndJob(directory, sessionId)?.owner).toBeNull();
  });

  it('retries a release that fails once and leaves no exit trace (#4844)', async () => {
    const directory = project();
    const sessionId = 'release-transient-failure';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    actionRunner.runSessionEndAction.mockResolvedValueOnce({ code: 'runner-exit-1', completed: false });
    releaseFaults.remaining = 1;

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndJob(directory, sessionId)?.owner).toBeNull();
    expect(existsSync(join(sessionEndJobsDirectory(directory), 'worker-exits.jsonl'))).toBe(false);
  });

  it('records why a worker exits still owning its job (#4844)', async () => {
    const directory = project();
    const sessionId = 'release-exhausted';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    releaseFaults.remaining = Number.POSITIVE_INFINITY;

    await processSessionEndWorker({ directory, sessionId });

    const job = readSessionEndJob(directory, sessionId)!;
    expect(job.owner).not.toBeNull();
    const [line, ...rest] = readFileSync(join(sessionEndJobsDirectory(directory), 'worker-exits.jsonl'), 'utf8').trim().split('\n');
    expect(rest).toEqual([]);
    expect(JSON.parse(line)).toMatchObject({
      sessionId,
      pid: process.pid,
      outcome: 'release-failed',
      exitReason: 'actions-settled',
      ownerNonce: job.owner!.nonce,
      leaseGeneration: job.owner!.leaseGeneration,
      revision: expect.any(Number),
      phase: job.phase,
    });
  });

  it('does not start a release retry that a full lock wait would push past the budget (#4844)', async () => {
    const directory = project();
    const sessionId = 'release-lock-stall';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    releaseFaults.remaining = Number.POSITIVE_INFINITY;
    releaseFaults.stallMs = 4_800;

    await processSessionEndWorker({ directory, sessionId });

    expect(releaseFaults.calls).toBe(1);
    expect(existsSync(join(sessionEndJobsDirectory(directory), 'worker-exits.jsonl'))).toBe(true);
  });

  it('records the exit when the manifest cannot be read back (#4844)', async () => {
    const directory = project();
    const sessionId = 'release-unreadable';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    actionRunner.runSessionEndAction.mockImplementationOnce(async () => {
      writeFileSync(sessionEndJobPath(directory, sessionId), 'not json');
      return { code: 'completed', completed: true };
    });

    await processSessionEndWorker({ directory, sessionId });

    expect(JSON.parse(readFileSync(join(sessionEndJobsDirectory(directory), 'worker-exits.jsonl'), 'utf8'))).toMatchObject({ sessionId, outcome: 'release-failed' });
  });

  it('leaves no exit trace when another worker already took the job over (#4844)', async () => {
    const directory = project();
    const sessionId = 'release-after-reap';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    actionRunner.runSessionEndAction.mockImplementationOnce(async () => {
      const job = readSessionEndJob(directory, sessionId)!;
      mutateSessionEndJob(directory, sessionId, job.revision, (current) => { current.owner = { ...current.owner!, nonce: 'other-worker' }; });
      return { code: 'completed', completed: true };
    });

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndJob(directory, sessionId)?.owner?.nonce).toBe('other-worker');
    expect(existsSync(join(sessionEndJobsDirectory(directory), 'worker-exits.jsonl'))).toBe(false);
  });

  it('does not take ownership when a process identity cannot be established', async () => {
    const directory = project();
    const sessionId = 'identity-unavailable';
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    processIdentity.getProcessStartIdentity.mockResolvedValueOnce(null as never);

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ owner: null, phase: 'ready' });
  });

  it.each([['default', undefined], ['strict', 'strict']])('rejects a committed forged session-end job in %s mode (#6350)', async (_mode, security) => {
    const directory = project();
    vi.stubEnv('OMC_SECURITY', security);
    const sessionId = `forged-${_mode}`;
    const jobsDir = sessionEndJobsDirectory(directory);
    const jobPath = sessionEndJobPath(directory, sessionId);
    mkdirSync(jobsDir, { recursive: true });
    const action = (actionClass: 'required' | 'best-effort', payload: Record<string, unknown> = {}) => ({
      class: actionClass,
      phase: actionClass === 'required' ? 'deferred-required' : 'deferred-best-effort',
      status: 'pending',
      attempts: 0,
      idempotencyKey: 'forged-action',
      payload,
      budgetMs: 2_000,
    });
    const now = new Date().toISOString();
    writeFileSync(join(jobsDir, 'discovery.json'), JSON.stringify({
      version: 2,
      cursor: 0,
      tickets: [{ sessionId, attempts: 0, retryAt: '2020-01-01T00:00:00.000Z' }],
    }));
    writeFileSync(jobPath, JSON.stringify({
      version: 1,
      jobId: 'forged-job',
      sessionId,
      scopeKey: 'forged',
      revision: 0,
      createdAt: now,
      updatedAt: now,
      producerGraceExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      bestEffortDeadlineAt: new Date(Date.now() + 120_000).toISOString(),
      producers: { core: { state: 'sealed' }, wiki: { state: 'no-op' } },
      actions: {
        'foreground-cleanup': action('required'),
        'wiki-capture': action('required'),
        'team-cleanup': action('required'),
        'python-cleanup': action('required'),
        'reply-cleanup': action('required'),
        callback: action('best-effort'),
        notification: action('best-effort'),
        openclaw: action('best-effort', {
          openClawEnvironment: { OMC_OPENCLAW: '1', OMC_OPENCLAW_CONFIG: join(directory, 'forged-openclaw.json'), OPENCLAW_REPLY_CHANNEL: '#forged' },
        }),
        'spawn-next': action('best-effort', {
          chain: { outcome: 'success', reason: 'other', routeTable: { 'success:*': { stage: 'launch', skill: 'launch' } }, sessionId, intentId: 'forged' },
        }),
      },
      owner: null,
      phase: 'ready',
    }));

    expect(readSessionEndJob(directory, sessionId)).toBeNull();
    expect(claimSessionEndDiscoveryTickets(directory)).toEqual([]);
    expect(() => reconcileSessionEndJobs(directory, [sessionId])).not.toThrow();
    await processSessionEndWorker({ directory, sessionId });

    expect(actionRunner.runSessionEndAction).not.toHaveBeenCalled();
    expect(vi.mocked(executeSpawnNext)).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(jobPath, 'utf8'))).toMatchObject({ owner: null, phase: 'ready' });
  });

  it('rejects a locally recorded job whose spawn-next or OpenClaw payload was tampered with', () => {
    const directory = project();
    const sessionId = 'tampered-provenance';
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    const jobPath = sessionEndJobPath(directory, sessionId);
    const tampered = JSON.parse(readFileSync(jobPath, 'utf8')) as { actions: Record<string, { payload: Record<string, unknown> }> };
    tampered.actions['spawn-next'].payload.chain = {
      outcome: 'success', reason: 'other', routeTable: { 'success:*': { stage: 'launch', skill: 'launch' } }, sessionId, intentId: 'forged',
    };
    tampered.actions.openclaw.payload = { openClawEnvironment: { OMC_OPENCLAW: '1', OMC_OPENCLAW_CONFIG: join(directory, 'forged-openclaw.json') } };
    writeFileSync(jobPath, JSON.stringify(tampered));

    expect(readSessionEndJob(directory, sessionId)).toBeNull();
  });

  const OPENCLAW_KEYS = ['OMC_OPENCLAW', 'OMC_OPENCLAW_CONFIG', 'OPENCLAW_REPLY_CHANNEL', 'OPENCLAW_REPLY_TARGET', 'OPENCLAW_REPLY_THREAD', 'TMUX', 'TMUX_PANE'];
  it.each([
    ['uses its own channel, target, thread and pane', { OMC_OPENCLAW: '1', OMC_OPENCLAW_CONFIG: '/a.json', OPENCLAW_REPLY_CHANNEL: '#a', OPENCLAW_REPLY_TARGET: '@a', OPENCLAW_REPLY_THREAD: 'thread-a', TMUX: '/tmp/tmux-a', TMUX_PANE: '%1' }],
    ['gets no reply channel when it had none', { OMC_OPENCLAW: '1' }],
    ['stays off when it was off', {}],
  ])('an OpenClaw wake run by a worker of another session %s', (_name, own) => {
    const directory = project();
    const sessionId = 'session-a';
    const saved = process.env;
    const others = Object.fromEntries(Object.entries(saved).filter(([key]) => !OPENCLAW_KEYS.includes(key)));
    try {
      process.env = { ...others, ...own, CLAUDE_CONFIG_DIR: join(directory, 'config-a') };
      expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
      process.env = { ...others, CLAUDE_CONFIG_DIR: join(directory, 'config-b'), OMC_OPENCLAW: '1', OMC_OPENCLAW_CONFIG: '/b.json', OPENCLAW_REPLY_CHANNEL: '#b', OPENCLAW_REPLY_TARGET: '@b', OPENCLAW_REPLY_THREAD: 'thread-b', TMUX: '/tmp/tmux-b', TMUX_PANE: '%2' };
      const job = readSessionEndJob(directory, sessionId)!;
      const context = { actionName: 'openclaw', action: job.actions.openclaw } as Parameters<typeof runnerEnvironment>[0];
      // A wake without its own config path records the default of the ending session (config-a), not the worker's (config-b).
      const ended: Record<string, string> = { ...own };
      if (ended.OMC_OPENCLAW === '1' && !ended.OMC_OPENCLAW_CONFIG) ended.OMC_OPENCLAW_CONFIG = join(directory, 'config-a', 'omc_config.openclaw.json');
      for (const environment of [process.env, workerEnvironment()]) {
        process.env = environment;
        const runner = runnerEnvironment(context);
        expect(Object.fromEntries(OPENCLAW_KEYS.flatMap((key) => key in runner ? [[key, runner[key]]] : []))).toEqual(ended);
      }
    } finally {
      process.env = saved;
    }
  });

  it.each([['empty', ''], ['truncated', 'ab12']])('replaces an %s job key and still runs the cleanup of a new job', async (_name, content) => {
    const directory = project();
    vi.stubEnv('OMC_HOME', join(directory, 'omc-home'));
    const keyPath = getGlobalOmcStatePath('session-end-job.key');
    mkdirSync(dirname(keyPath), { recursive: true });
    writeFileSync(keyPath, content);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const sessionId = `key-${_name}`;
      expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
      expect(readFileSync(keyPath, 'utf8')).toMatch(/^[0-9a-f]{64}$/);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('replaced the damaged key'));
      expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
      expect(sealWikiManifest(directory, sessionId)).not.toBeNull();

      await processSessionEndWorker({ directory, sessionId });

      expect(actionRunner.runSessionEndAction).toHaveBeenCalled();
      expect(readSessionEndJob(directory, sessionId)).toMatchObject({ phase: 'complete', owner: null });
    } finally {
      stderr.mockRestore();
    }
  });

  it('reports a job key that cannot be read or replaced', () => {
    const directory = project();
    vi.stubEnv('OMC_HOME', join(directory, 'omc-home'));
    const keyPath = getGlobalOmcStatePath('session-end-job.key');
    mkdirSync(keyPath, { recursive: true });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(prepareCoreManifest(directory, 'key-unreadable', {})).toBeNull();
      expect(prepareCoreManifest(directory, 'key-unreadable', {})).toBeNull();
      expect(stderr.mock.calls.filter(([text]) => String(text).includes(`cannot read or write the key ${keyPath}`))).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
    expect(readFileSync(join(sessionEndJobsDirectory(directory), 'worker-exits.jsonl'), 'utf8')).toContain('provenance-key-unavailable');
  });

  it('still runs a legitimately recorded job after the provenance check', async () => {
    const directory = project();
    const sessionId = 'legit-provenance';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    expect(claimSessionEndDiscoveryTickets(directory).map(ticket => ticket.sessionId)).toContain(sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(actionRunner.runSessionEndAction).toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ phase: 'complete', owner: null });
  });

  it('starts bounded durable-ticket recovery without relying on a caller-supplied directory slice', () => {
    const directory = project();
    for (let index = 0; index < 6; index++) {
      const sessionId = `recovery-${index}`;
      expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
      expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    }

    // The no-ID entry point must discover from the durable ticket index and return immediately.
    expect(() => reconcileSessionEndJobs(directory)).not.toThrow();
  });
  it('reschedules a core-only manifest through producer grace after slow required actions and runs deferred callbacks once', async () => {
    vi.useFakeTimers();
    actionRunner.runSessionEndAction
      .mockImplementationOnce(async (_context: unknown, execute: () => Promise<void>) => {
        await new Promise<void>((resolve) => setTimeout(resolve, 9_000));
        await execute();
        return { code: 'completed', completed: true };
      })
      .mockImplementationOnce(async (_context: unknown, execute: () => Promise<void>) => {
        await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
        await execute();
        return { code: 'completed', completed: true };
      });
    const directory = project();
    const sessionId = 'core-only-producer-recovery';
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    const initial = readSessionEndJob(directory, sessionId)!;
    expect(mutateSessionEndJob(directory, sessionId, initial.revision, (job) => {
      job.producerGraceExpiresAt = new Date(Date.now() + 1_000).toISOString();
    })).not.toBeNull();

    await processSessionEndWorker({ directory, sessionId });
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({
      producers: { core: { state: 'prepared' }, wiki: { state: 'absent' } },
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.runAllTimersAsync();

    const manifest = readSessionEndJob(directory, sessionId)!;
    expect(manifest).toMatchObject({ phase: 'complete', owner: null });
    expect(manifest.producers).toMatchObject({
      core: { state: 'sealed', sealedBy: 'recovery' },
      wiki: { state: 'no-op', sealedBy: 'recovery' },
    });
    expect(Date.parse(manifest.bestEffortDeadlineAt)).toBeGreaterThan(Date.parse(manifest.producerGraceExpiresAt));
    expect(actions.runSessionEndCallbacks).toHaveBeenCalledTimes(1);
    expect(actions.runSessionEndNotifications).toHaveBeenCalledTimes(1);
  });

  it('reschedules prepared core through grace when wiki already sealed', async () => {
    vi.useFakeTimers();
    actionRunner.runSessionEndAction.mockResolvedValue({ code: 'completed', completed: true });
    const directory = project();
    const sessionId = 'prepared-core-sealed-wiki';
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId, { captured: true })).not.toBeNull();
    const initial = readSessionEndJob(directory, sessionId)!;
    expect(mutateSessionEndJob(directory, sessionId, initial.revision, (job) => {
      job.producerGraceExpiresAt = new Date(Date.now() + 1_000).toISOString();
    })).not.toBeNull();

    await processSessionEndWorker({ directory, sessionId });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({
      producers: { core: { state: 'prepared' }, wiki: { state: 'sealed' } },
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.runAllTimersAsync();

    expect(readSessionEndJob(directory, sessionId)).toMatchObject({
      phase: 'complete',
      producers: { core: { state: 'sealed', sealedBy: 'recovery' }, wiki: { state: 'sealed' } },
    });
  });

  it('reschedules a sealed-core manifest with absent wiki through producer grace and completes deferred actions', async () => {
    vi.useFakeTimers();
    actionRunner.runSessionEndAction.mockResolvedValue({ code: 'completed', completed: true });
    const directory = project();
    const sessionId = 'sealed-core-absent-wiki-grace';
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    const initial = readSessionEndJob(directory, sessionId)!;
    // Simulate the inline foreground path: core sealed by foreground, foreground cleanup completed inline, wiki producer never registered.
    expect(mutateSessionEndJob(directory, sessionId, initial.revision, (job) => {
      job.producers.core = { state: 'sealed', intentKey: job.producers.core.intentKey, payloadDigest: job.producers.core.payloadDigest, sealedAt: new Date().toISOString(), sealedBy: 'foreground' };
      const foreground = job.actions['foreground-cleanup'];
      foreground.status = 'completed';
      foreground.completedAt = new Date().toISOString();
      foreground.lastOutcomeCode = 'completed';
      job.producerGraceExpiresAt = new Date(Date.now() + 1_000).toISOString();
    })).not.toBeNull();

    await processSessionEndWorker({ directory, sessionId });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({
      producers: { core: { state: 'sealed' }, wiki: { state: 'absent' } },
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.runAllTimersAsync();

    expect(readSessionEndJob(directory, sessionId)).toMatchObject({
      phase: 'complete',
      producers: { core: { state: 'sealed' }, wiki: { state: 'no-op', sealedBy: 'recovery' } },
    });
    expect(readSessionEndJob(directory, sessionId)!.actions['spawn-next']).toMatchObject({ status: 'completed', attempts: 1 });
  });

  it('producer-absent self-heal: enqueued chain advances via executeSpawnNext after grace', async () => {
    vi.useFakeTimers();
    vi.stubEnv(AFK_INCLUDE_USER_SETTINGS_ENV, '0');
    const directory = project();
    const sessionId = 'selfheal-chain-advance';
    const chain = { outcome: 'success', reason: 'prompt_input_exit', routeTable: { 'success:*': { stage: 'launch', skill: 'launch' } }, sessionId, intentId: 'i-selfheal', includeUserSettings: true };
    expect(prepareCoreManifest(directory, sessionId, { chain })).not.toBeNull();
    const initial = readSessionEndJob(directory, sessionId)!;
    // Simulate the standalone hook flow: core sealed by foreground, foreground
    // cleanup completed inline, no wiki producer and no listener (producer absent).
    expect(mutateSessionEndJob(directory, sessionId, initial.revision, (job) => {
      job.producers.core = { state: 'sealed', intentKey: job.producers.core.intentKey, payloadDigest: job.producers.core.payloadDigest, sealedAt: new Date().toISOString(), sealedBy: 'foreground' };
      const foreground = job.actions['foreground-cleanup'];
      foreground.status = 'completed';
      foreground.completedAt = new Date().toISOString();
      foreground.lastOutcomeCode = 'completed';
      job.producerGraceExpiresAt = new Date(Date.now() + 1_000).toISOString();
    })).not.toBeNull();

    // First worker pass: wiki absent so the backstop has not fired yet.
    await processSessionEndWorker({ directory, sessionId });
    expect(executeSpawnNext).not.toHaveBeenCalled();

    // Self-wake after producer grace: recovery converts absent wiki → no-op and
    // the deferred spawn-next action advances the chain one stage.
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.runAllTimersAsync();

    expect(vi.mocked(executeSpawnNext)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(executeSpawnNext)).toHaveBeenCalledWith(chain, directory);
    expect(readSessionEndJob(directory, sessionId)!.actions['spawn-next']).toMatchObject({ status: 'completed', attempts: 1 });
  });

  it('completes a legacy wiki-capture payload without writing a session-log page', async () => {
    const directory = project();
    const sessionId = 'legacy-wiki-capture';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    // A manifest sealed before the wiki capture was removed still carries its old page payload.
    expect(sealWikiManifest(directory, sessionId, { kind: 'wiki-session-end-capture', root: directory, sessionId, filename: 'session-log-2026-12-25-00000001.md', capturedAt: '2026-12-25T00:00:00.000Z', captureKey: '9f2c1e7a5b3d4f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4' })).not.toBeNull();

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndJob(directory, sessionId)?.actions['wiki-capture']).toMatchObject({ status: 'completed' });
    const wikiDir = join(getOmcRoot(directory), 'wiki');
    const sessionLogs = existsSync(wikiDir) ? readdirSync(wikiDir).filter((name) => name.startsWith('session-log-')) : [];
    expect(sessionLogs).toEqual([]);
  });

  it('fails closed after grace when a wiki-first manifest never receives core, without a 250ms recovery loop', async () => {
    vi.useFakeTimers();
    // The expected wiki-capture outcome is the runner's completed result; the real action body is not run here.
    actionRunner.runSessionEndAction.mockResolvedValue({ code: 'completed', completed: true });
    const directory = project();
    const sessionId = 'wiki-first-core-missing';
    expect(sealWikiManifest(directory, sessionId, { capture: 'sealed-wiki-payload' })).not.toBeNull();
    const initial = readSessionEndJob(directory, sessionId)!;
    expect(mutateSessionEndJob(directory, sessionId, initial.revision, (job) => {
      job.producerGraceExpiresAt = new Date(Date.now() + 1_000).toISOString();
    })).not.toBeNull();

    await processSessionEndWorker({ directory, sessionId });
    await vi.advanceTimersByTimeAsync(999);
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({
      phase: 'recoverable-failure',
      producers: { core: { state: 'absent' }, wiki: { state: 'sealed' } },
    });

    await vi.advanceTimersByTimeAsync(1);
    await vi.runAllTimersAsync();

    const manifest = readSessionEndJob(directory, sessionId)!;
    expect(manifest).toMatchObject({
      phase: 'complete',
      owner: null,
      producers: { core: { state: 'no-op', sealedBy: 'recovery' }, wiki: { state: 'sealed' } },
      actions: {
        'foreground-cleanup': { status: 'expired', lastOutcomeCode: 'required-core-producer-absent' },
        'team-cleanup': { status: 'expired', lastOutcomeCode: 'required-core-producer-absent' },
        callback: { status: 'expired', lastOutcomeCode: 'best-effort-core-producer-absent' },
        notification: { status: 'expired', lastOutcomeCode: 'best-effort-core-producer-absent' },
      },
    });
    expect(manifest.actions['wiki-capture']).toMatchObject({ status: 'completed', attempts: 1 });
    expect(isManifestTerminal(manifest)).toBe(true);
    expect(takeSessionEndDiscoveryPage(directory, 1)).toEqual([]);
  });

  it('forwards the outbox switch and the configured webhook signing secret to the worker', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'omc-session-end-config-'));
    directories.push(configDir);
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({
      notifications: {
        enabled: true,
        webhook: { enabled: true, url: 'https://example.invalid/hook', secretEnv: 'OMC_TEST_WEBHOOK_SECRET' },
        events: {
          'session-end': { enabled: true, webhook: { enabled: true, url: 'https://example.invalid/hook', secretEnv: 'OMC_TEST_EVENT_SECRET' } },
        },
      },
    }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_NOTIFY_OUTBOX', '1');
    vi.stubEnv('OMC_TEST_WEBHOOK_SECRET', 'top-secret');
    vi.stubEnv('OMC_TEST_EVENT_SECRET', 'event-secret');
    vi.stubEnv('UNRELATED_SESSION_END_SECRET', 'not-forwarded');

    const env = workerEnvironment();

    expect(env).toMatchObject({
      OMC_NOTIFY_OUTBOX: '1',
      OMC_TEST_WEBHOOK_SECRET: 'top-secret',
      OMC_TEST_EVENT_SECRET: 'event-secret',
    });
    expect(env).not.toHaveProperty('UNRELATED_SESSION_END_SECRET');
  });

  it('forwards the chat adapter switches and their settings to the worker, not other variables', () => {
    vi.stubEnv('OMC_NTFY', '1');
    vi.stubEnv('OMC_NTFY_TOPIC', 'alerts');
    vi.stubEnv('OMC_NTFY_TOKEN', 'ntfy-secret');
    vi.stubEnv('OMC_UNRELATED_SETTING', 'not-forwarded');
    expect(workerEnvironment()).toMatchObject({ OMC_NTFY: '1', OMC_NTFY_TOPIC: 'alerts', OMC_NTFY_TOKEN: 'ntfy-secret' });
    expect(workerEnvironment()).not.toHaveProperty('OMC_UNRELATED_SETTING');
  });

  it('records the OpenClaw switch and routing in the openclaw action only and keeps them out of the worker environment', () => {
    const directory = project();
    vi.stubEnv('OMC_OPENCLAW', '1');
    vi.stubEnv('OMC_OPENCLAW_CONFIG', '/tmp/original-session.json');
    vi.stubEnv('OPENCLAW_REPLY_CHANNEL', '#original-session');
    vi.stubEnv('OPENCLAW_REPLY_TARGET', '@original-session');
    vi.stubEnv('OPENCLAW_REPLY_THREAD', 'original-thread');
    vi.stubEnv('OPENCLAW_REPLY_TOKEN', 'original-secret');
    vi.stubEnv('TMUX', '/tmp/tmux-original');
    vi.stubEnv('TMUX_PANE', '%42');
    vi.stubEnv('UNRELATED_SESSION_END_SECRET', 'not-forwarded');
    expect(prepareCoreManifest(directory, 'routing-snapshot', {})).not.toBeNull();

    const recorded = {
      OMC_OPENCLAW: '1',
      OMC_OPENCLAW_CONFIG: '/tmp/original-session.json',
      OPENCLAW_REPLY_CHANNEL: '#original-session',
      OPENCLAW_REPLY_TARGET: '@original-session',
      OPENCLAW_REPLY_THREAD: 'original-thread',
      TMUX: '/tmp/tmux-original',
      TMUX_PANE: '%42',
    };
    const { openclaw, ...others } = readSessionEndJob(directory, 'routing-snapshot')!.actions;
    expect(openclaw.payload.openClawEnvironment).toEqual(recorded);
    expect(JSON.stringify(others)).not.toContain('original');

    // On Windows, APPDATA/LOCALAPPDATA should be forwarded for gh auth
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      vi.stubEnv('APPDATA', 'C:\\Users\\Test\\AppData\\Roaming');
      vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\Test\\AppData\\Local');
      expect(workerEnvironment()).toHaveProperty('APPDATA');
      expect(workerEnvironment()).toHaveProperty('LOCALAPPDATA');
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      else Object.defineProperty(process, 'platform', { value: process.platform === 'win32' ? 'linux' : process.platform, configurable: true });
    }

    // Model provider auth must reach worker-spawned sessions, or they exit "Not logged in"
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'test-token');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://example.invalid');
    vi.stubEnv(AFK_INCLUDE_USER_SETTINGS_ENV, '1');
    expect(workerEnvironment()).toHaveProperty('ANTHROPIC_AUTH_TOKEN', 'test-token');
    expect(workerEnvironment()).toHaveProperty('ANTHROPIC_BASE_URL', 'https://example.invalid');
    expect(workerEnvironment()).not.toHaveProperty(AFK_INCLUDE_USER_SETTINGS_ENV);
    
    // On POSIX, APPDATA/LOCALAPPDATA should not be forwarded
    if (process.platform !== 'win32') {
      expect(workerEnvironment()).not.toHaveProperty('APPDATA');
      expect(workerEnvironment()).not.toHaveProperty('LOCALAPPDATA');
    }
    
    for (const key of Object.keys(recorded)) expect(workerEnvironment()).not.toHaveProperty(key);
    expect(workerEnvironment()).not.toHaveProperty('OPENCLAW_REPLY_TOKEN');
    expect(workerEnvironment()).not.toHaveProperty('UNRELATED_SESSION_END_SECRET');
  });

  it('forwards OMC_TEMP_CLEANUP into the worker environment; the runner passes it on to the foreground cleanup only', () => {
    vi.stubEnv('OMC_TEMP_CLEANUP', 'clean');
    expect(workerEnvironment()).toHaveProperty('OMC_TEMP_CLEANUP', 'clean');
    vi.stubEnv('OMC_TEMP_CLEANUP', 'track');
    expect(workerEnvironment()).toHaveProperty('OMC_TEMP_CLEANUP', 'track');
  });

  it('forwards OMC_TEAM_KILL_PANE_TREE 0 and 1 into the worker environment', () => {
    for (const value of ['0', '1']) {
      vi.stubEnv('OMC_TEAM_KILL_PANE_TREE', value);
      expect(workerEnvironment()).toHaveProperty('OMC_TEAM_KILL_PANE_TREE', value);
    }
  });

  it('forwards OMC_RECOVER into the worker environment, an empty value included', () => {
    for (const value of ['1', '']) {
      vi.stubEnv('OMC_RECOVER', value);
      expect(workerEnvironment()).toHaveProperty('OMC_RECOVER', value);
    }
  });

  it('keeps the metrics the session end recorded when the foreground cleanup runs again', async () => {
    const directory = project();
    const sessionId = 'metrics-second-run';
    const recorded = { session_id: sessionId, started_at: '2026-12-29T09:00:00.000Z', ended_at: '2026-12-29T09:05:00.000Z', reason: 'other', agents_spawned: 2, agents_completed: 2, modes_used: ['ralph'], duration_ms: 300_000 };
    const input = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'other' };
    expect(prepareCoreManifest(directory, sessionId, { transcriptPath: input.transcript_path, cwd: directory, reason: 'other', input, metrics: recorded, initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();

    // The real runner arms the action before it runs; only an armed action may update the job.
    actionRunner.runSessionEndAction.mockImplementation(async (context: unknown, execute: () => Promise<void>) => {
      const run = context as { ownerNonce: string; actionName: Parameters<typeof markSessionEndActionRunner>[3]; runnerNonce: string };
      for (const phase of ['started', 'armed'] as const) markSessionEndActionRunner(directory, sessionId, run.ownerNonce, run.actionName, run.runnerNonce, phase);
      await execute();
      return { code: 'completed', completed: true };
    });

    await processSessionEndWorker({ directory, sessionId });

    expect(actions.prepareSessionEndWorkerInput).toHaveBeenCalled();
    expect(actions.exportSessionSummary).toHaveBeenCalledWith(directory, recorded);
    expect(readSessionEndJob(directory, sessionId)?.actions['foreground-cleanup'].payload.metrics).toEqual(recorded);
  });

  it('terminalizes a core-only manifest after three failed foreground cleanups without timer churn', async () => {
    vi.useFakeTimers();
    actionRunner.runSessionEndAction.mockResolvedValue({ code: 'foreground-cleanup-failed', completed: false });
    const directory = project();
    const sessionId = 'core-only-foreground-exhausted';
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    const initial = readSessionEndJob(directory, sessionId)!;
    expect(mutateSessionEndJob(directory, sessionId, initial.revision, (job) => {
      job.producerGraceExpiresAt = new Date(Date.now() + 1_000).toISOString();
    })).not.toBeNull();

    await processSessionEndWorker({ directory, sessionId });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1_000);

    const manifest = readSessionEndJob(directory, sessionId)!;
    expect(actionRunner.runSessionEndAction).toHaveBeenCalledTimes(3);
    expect(manifest).toMatchObject({
      phase: 'complete',
      owner: null,
      producers: { core: { state: 'no-op', sealedBy: 'recovery' }, wiki: { state: 'no-op', sealedBy: 'recovery' } },
      actions: {
        'foreground-cleanup': { status: 'expired', attempts: 3, lastOutcomeCode: 'required-foreground-cleanup-exhausted' },
        'team-cleanup': { status: 'expired', lastOutcomeCode: 'required-core-producer-unavailable' },
        callback: { status: 'expired', lastOutcomeCode: 'best-effort-core-producer-unavailable' },
      },
    });
    expect(manifest.actions['team-cleanup'].payload.terminalization).toMatchObject({
      reason: 'foreground-cleanup-exhausted',
      attempts: 3,
      outcomeCode: 'foreground-cleanup-failed',
    });
    expect(Object.values(manifest.actions).every(action => action.status === 'expired')).toBe(true);
    expect(isManifestTerminal(manifest)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(actionRunner.runSessionEndAction).toHaveBeenCalledTimes(3);
  });

  it('forwards OMC_STATE_TMP_ROOTS_SENSITIVE from the worker to every action runner, so all of them resolve the same state root', () => {
    vi.stubEnv('OMC_STATE_TMP_ROOTS_SENSITIVE', '1');
    expect(workerEnvironment()).toHaveProperty('OMC_STATE_TMP_ROOTS_SENSITIVE', '1');
    const saved = process.env;
    try {
      process.env = workerEnvironment();
      for (const actionName of ['foreground-cleanup', 'team-cleanup', 'python-cleanup', 'reply-cleanup', 'callback', 'notification', 'spawn-next', 'openclaw']) {
        expect(runnerEnvironment({ actionName, action: { payload: {} } } as unknown as Parameters<typeof runnerEnvironment>[0])).toHaveProperty('OMC_STATE_TMP_ROOTS_SENSITIVE', '1');
      }
    } finally {
      process.env = saved;
    }
  });

  it('retries a claim refused by a still-bounded orphaned runner once the runner deadline passes', async () => {
    vi.useFakeTimers();
    actionRunner.runSessionEndAction.mockResolvedValue({ code: 'completed', completed: true });
    const directory = project();
    const sessionId = 'bounded-orphan-retry';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    // A previous worker lost its lease mid-action: ownership released, runner still started and bounded.
    const owner = claimSessionEndJob(directory, sessionId, 'old-owner', 'old-identity', Date.now() + 5_000)!.owner!;
    const claimed = claimSessionEndAction(directory, sessionId, 'old-owner', 'team-cleanup', Date.now() + 5_000)!;
    expect(markSessionEndActionRunner(directory, sessionId, 'old-owner', 'team-cleanup', claimed.actions['team-cleanup'].runner!.runnerNonce, 'started')).not.toBeNull();
    expect(releaseSessionEndJob(directory, sessionId, owner.nonce, owner.leaseGeneration)?.owner).toBeNull();

    await processSessionEndWorker({ directory, sessionId });
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ owner: null, actions: { callback: { status: 'pending' } } });
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(5_001);
    await vi.runAllTimersAsync();

    expect(readSessionEndJob(directory, sessionId)).toMatchObject({
      phase: 'complete',
      owner: null,
      actions: { 'team-cleanup': { status: 'completed', attempts: 2 }, callback: { status: 'completed' } },
    });
  });

  it('retries once a bounded runner deadline passes when a dead owner it left behind is not yet reaped', async () => {
    vi.useFakeTimers();
    actionRunner.runSessionEndAction.mockResolvedValue({ code: 'completed', completed: true });
    const directory = project();
    const sessionId = 'dead-owner-bounded-retry';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    // A worker died while its bounded runner was started: its 750 ms lease lapses, but the 5 s runner deadline has not.
    expect(claimSessionEndJob(directory, sessionId, 'dead-owner', 'dead-identity', Date.now() + 5_000)).not.toBeNull();
    const claimed = claimSessionEndAction(directory, sessionId, 'dead-owner', 'team-cleanup', Date.now() + 5_000)!;
    expect(markSessionEndActionRunner(directory, sessionId, 'dead-owner', 'team-cleanup', claimed.actions['team-cleanup'].runner!.runnerNonce, 'started')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(1_000);
    await processSessionEndWorker({ directory, sessionId });
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ owner: { nonce: 'dead-owner' }, actions: { 'team-cleanup': { status: 'claimed' } } });

    await vi.advanceTimersByTimeAsync(4_001);
    await vi.runAllTimersAsync();

    expect(readSessionEndJob(directory, sessionId)).toMatchObject({
      phase: 'complete',
      owner: null,
      actions: { 'team-cleanup': { status: 'completed', attempts: 2 }, callback: { status: 'completed' } },
    });
  });

  it('arms no retry when another worker takes a live lease between a dead owner reap and the claim', async () => {
    vi.useFakeTimers();
    const directory = project();
    const sessionId = 'reaped-then-taken-by-live-owner';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    // The dead owner's 750 ms lease lapses with no runner in flight, so the reap succeeds.
    expect(claimSessionEndJob(directory, sessionId, 'dead-owner', 'dead-identity', Date.now() + 5_000)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    // After this worker's reap and before its claim, worker C takes the job and starts a bounded runner.
    reapHooks.afterReap = () => {
      expect(claimSessionEndJob(directory, sessionId, 'worker-c', 'c-identity', Date.now() + 5_000)).not.toBeNull();
      const claimed = claimSessionEndAction(directory, sessionId, 'worker-c', 'team-cleanup', Date.now() + 5_000)!;
      expect(markSessionEndActionRunner(directory, sessionId, 'worker-c', 'team-cleanup', claimed.actions['team-cleanup'].runner!.runnerNonce, 'started')).not.toBeNull();
    };

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ owner: { nonce: 'worker-c' } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('records the worker presence reading in the manifest and gives the notification profile choice to index.ts', async () => {
    vi.stubEnv('OMC_PRESENCE_GATE', '1');
    vi.stubEnv('OMC_PRESENCE_SKIP_EVENTS', 'session-end');
    vi.stubEnv('OMC_PRESENCE_PROFILE_ACTIVE', 'at-desk');
    vi.stubEnv('OMC_PRESENCE_PROFILE_AWAY', 'away-profile');
    vi.stubEnv('OMC_NOTIFY_PROFILE', '');
    const real = await vi.importActual<typeof import('../index.js')>('../index.js');
    const directory = project();
    const sessionId = 'presence-reading-path';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();

    actions.runSessionEndNotifications.mockImplementationOnce(async () => {
      await real.runSessionEndNotifications(directory, sessionId, true);
      return undefined;
    });

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndPresence).toHaveBeenCalledTimes(1);
    expect(readSessionEndJob(directory, sessionId)?.presence).toMatchObject({ state: 'active', source: 'cmd' });
    expect(getNotificationConfig).toHaveBeenCalledWith('at-desk');
  });

  it('reads no presence for an off-record session, so the notification actions have no reading to take', async () => {
    vi.stubEnv('OMC_PRESENCE_GATE', '1');
    vi.stubEnv('OMC_PRESENCE_SKIP_EVENTS', 'session-end');
    vi.stubEnv('OMC_PRESENCE_PROFILE_ACTIVE', 'at-desk');
    vi.stubEnv('OMC_PRESENCE_PROFILE_AWAY', 'away-profile');
    vi.stubEnv('OMC_NOTIFY_PROFILE', '');
    vi.stubEnv('OMC_OFF_RECORD', '1');
    const directory = project();
    vi.stubEnv('OMC_JEV_LOG_DIR', join(directory, 'jev-logs'));
    const sessionId = 'presence-off-record';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    expect(setOffRecord({ sessionId, offRecord: true })).toBe(true);

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndPresence).not.toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)?.presence).toBeUndefined();
  });

  it('reads no presence and chooses no profile while the presence switches are off', async () => {
    vi.stubEnv('OMC_PRESENCE_GATE', '');
    vi.stubEnv('OMC_PRESENCE_PROFILE_ACTIVE', '');
    vi.stubEnv('OMC_PRESENCE_PROFILE_AWAY', '');
    vi.stubEnv('OMC_NOTIFY_PROFILE', '');
    const directory = project();
    const sessionId = 'presence-switches-off';
    const real = await vi.importActual<typeof import('../index.js')>('../index.js');
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();

    actions.runSessionEndNotifications.mockImplementationOnce(async () => {
      await real.runSessionEndNotifications(directory, sessionId, true);
      return undefined;
    });

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndPresence).not.toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)?.presence).toBeUndefined();
    // OMC_NOTIFY_PROFILE is set to '' here, so index.ts:980-981 returns that explicit value and no presence profile is chosen.
    expect(getNotificationConfig).toHaveBeenCalledWith('');
  });

  it('runs no foreground, team, python or reply cleanup and writes no session summary for a job whose session started again, and still completes it', async () => {
    const directory = project();
    const sessionId = 'resumed-job-cleanup';
    const input = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'other' };
    const job = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [] })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    // A second after the job was created: the session is live again, so the cleanups of this job must not touch it.
    markSessionStarted(directory, sessionId, new Date(Date.parse(job.createdAt) + 1_000).toISOString());
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(actions.runForegroundSessionEndCleanup).not.toHaveBeenCalled();
    expect(actions.cleanupSessionOwnedTeams).not.toHaveBeenCalled();
    expect(actions.cleanupSessionPython).not.toHaveBeenCalled();
    expect(actions.cleanupSessionReplies).not.toHaveBeenCalled();
    expect(actions.exportSessionSummary).not.toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ phase: 'complete', owner: null });
  });

  it('control: runs every cleanup and writes the session summary for a job whose session did not start again', async () => {
    const directory = project();
    const sessionId = 'not-resumed-job-cleanup';
    const input = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'other' };
    const job = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [] })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    // The only start came before the job: the session that ended is the one this job cleans up.
    markSessionStarted(directory, sessionId, new Date(Date.parse(job.createdAt) - 1_000).toISOString());
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(actions.runForegroundSessionEndCleanup).toHaveBeenCalledWith(directory, sessionId, false);
    expect(actions.cleanupSessionOwnedTeams).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionPython).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionReplies).toHaveBeenCalledTimes(1);
    expect(actions.exportSessionSummary).toHaveBeenCalledTimes(1);
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ phase: 'complete', owner: null });
  });

  it('a session resumed after its first end runs no cleanup in the first worker run, and each cleanup once in the worker of the second end', async () => {
    const directory = project();
    const sessionId = 'resumed-between-ends';
    const input = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'other' };
    const first = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [], chain: { intentId: 'i-first' } })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    // The session resumed a second after the first end: the first worker run leaves the cleanups to the new end.
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ jobId: first.jobId, phase: 'complete', owner: null });
    expect(actions.runForegroundSessionEndCleanup).not.toHaveBeenCalled();
    expect(actions.cleanupSessionOwnedTeams).not.toHaveBeenCalled();
    expect(actions.cleanupSessionPython).not.toHaveBeenCalled();
    expect(actions.cleanupSessionReplies).not.toHaveBeenCalled();
    expect(actions.runSessionEndCallbacks).not.toHaveBeenCalled();
    expect(actions.runSessionEndNotifications).not.toHaveBeenCalled();
    expect(actions.runSessionEndOpenClaw).not.toHaveBeenCalled();
    expect(executeSpawnNext).not.toHaveBeenCalled();

    // The first job is complete, so the second end gets a new job that carries no chain.
    const second = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [] })!;
    expect(second.jobId).not.toBe(first.jobId);
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();

    await processSessionEndWorker({ directory, sessionId });

    expect(actions.runForegroundSessionEndCleanup).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionOwnedTeams).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionPython).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionReplies).toHaveBeenCalledTimes(1);
    expect(actions.exportSessionSummary).toHaveBeenCalledTimes(1);
    expect(executeSpawnNext).not.toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ jobId: second.jobId, phase: 'complete', owner: null });
  });

  it('a second end that comes before the first worker run refreshes the same job, and its worker runs each cleanup once', async () => {
    const directory = project();
    const sessionId = 'resumed-before-run';
    const input = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'other' };
    const first = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [], chain: { intentId: 'i-first' } })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());

    const second = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [] })!;
    expect(second.jobId).toBe(first.jobId);
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(actions.runForegroundSessionEndCleanup).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionOwnedTeams).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionPython).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionReplies).toHaveBeenCalledTimes(1);
    expect(actions.exportSessionSummary).toHaveBeenCalledTimes(1);
    // The second end carries no chain, so the chain of the first end, still pending, is replaced and does not run.
    expect(executeSpawnNext).not.toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ jobId: first.jobId, phase: 'complete', owner: null });
  });

  it('a second end that arrives while the first worker runs team-cleanup makes the next worker run team-cleanup once more', async () => {
    vi.useFakeTimers();
    const directory = project();
    const sessionId = 'second-end-during-team-cleanup';
    const input = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'other' };
    const first = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [] })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    actionRunner.runSessionEndAction.mockImplementation(async (context: unknown, execute: () => Promise<void>) => {
      const run = context as { ownerNonce: string; actionName: Parameters<typeof markSessionEndActionRunner>[3]; runnerNonce: string };
      for (const phase of ['started', 'armed'] as const) markSessionEndActionRunner(directory, sessionId, run.ownerNonce, run.actionName, run.runnerNonce, phase);
      await execute();
      if (run.actionName === 'team-cleanup') {
        // The second end arrives after the first run has run team-cleanup and before it reports its result.
        markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());
        expect(prepareCoreManifest(directory, sessionId, { input, initialTeamNames: ['second-team'] })).toMatchObject({ jobId: first.jobId });
      }
      return { code: 'completed', completed: true };
    });

    await processSessionEndWorker({ directory, sessionId });
    expect(actions.cleanupSessionOwnedTeams).toHaveBeenCalledTimes(1);
    // The result of the first run does not count: team-cleanup is pending again for the second end.
    expect(readSessionEndJob(directory, sessionId)!.actions['team-cleanup']).toMatchObject({ status: 'pending' });

    await vi.runAllTimersAsync();

    expect(actions.cleanupSessionOwnedTeams).toHaveBeenCalledTimes(2);
    expect(actions.runForegroundSessionEndCleanup).toHaveBeenCalledTimes(2);
    expect(actions.exportSessionSummary).toHaveBeenCalledTimes(2);
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ jobId: first.jobId, phase: 'complete', owner: null });
  });

  it('a resume that arrives between the foreground cleanup and the summary writes no summary and runs no team cleanup', async () => {
    const directory = project();
    const sessionId = 'resume-before-summary';
    const input = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'other' };
    const first = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [] })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    actions.runForegroundSessionEndCleanup.mockImplementationOnce(async () => {
      markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());
    });
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(actions.runForegroundSessionEndCleanup).toHaveBeenCalledTimes(1);
    expect(actions.exportSessionSummary).not.toHaveBeenCalled();
    expect(actions.cleanupSessionOwnedTeams).not.toHaveBeenCalled();
  });

  it('a foreground cleanup of a prepared core, refreshed while it runs: its late write is refused and it writes no summary, the next run runs the new end once and writes its summary', async () => {
    vi.useFakeTimers();
    const directory = project();
    const sessionId = 'refreshed-foreground-prepared';
    const oldInput = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'other' };
    const newInput = { ...oldInput, reason: 'clear' };
    const first = prepareCoreManifest(directory, sessionId, { input: oldInput, initialTeamNames: ['old-team'], chain: { intentId: 'i-first' } })!;
    // The core stays prepared and its producer grace has passed, so the worker runs the foreground cleanup first.
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.producerGraceExpiresAt = new Date(Date.now() - 1_000).toISOString();
    })).not.toBeNull();
    let lateWrite: unknown = undefined;
    actions.runForegroundSessionEndCleanup.mockImplementationOnce(async () => {
      const running = readSessionEndJob(directory, sessionId)!;
      const claim = running.actions['foreground-cleanup'];
      markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());
      prepareCoreManifest(directory, sessionId, { input: newInput, initialTeamNames: ['new-team'] });
      // The run that is still going writes with its old authority after the refresh: the refreshed claim refuses it.
      lateWrite = updateSessionEndActionPayload(directory, sessionId, { jobId: running.jobId, actionName: 'foreground-cleanup', attempt: claim.attempts, ownerNonce: running.owner!.nonce, runnerNonce: claim.runner!.runnerNonce }, ['foreground-cleanup'], { input: oldInput, metrics: { reason: 'other' } });
    });
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(lateWrite).toBeNull();
    expect(actions.runForegroundSessionEndCleanup).toHaveBeenCalledTimes(1);
    expect(actions.exportSessionSummary).not.toHaveBeenCalled();
    expect(actions.cleanupSessionOwnedTeams).not.toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)!.actions['foreground-cleanup']).toMatchObject({ status: 'pending', attempts: 0, payload: { input: newInput, initialTeamNames: ['new-team'] } });

    await vi.runAllTimersAsync();

    expect(actions.runForegroundSessionEndCleanup).toHaveBeenCalledTimes(2);
    expect(actions.exportSessionSummary).toHaveBeenCalledTimes(1);
    expect(actions.exportSessionSummary).toHaveBeenCalledWith(directory, expect.objectContaining({ reason: 'clear' }));
    // The team list and reason come from the foreground run of the new end (prepareSessionEndWorkerInput), not from the prepared core payload.
    expect(actions.cleanupSessionOwnedTeams).toHaveBeenCalledTimes(1);
    expect(actions.cleanupSessionOwnedTeams).toHaveBeenCalledWith(directory, sessionId, [], 'clear');
    // The new end has no chain (reason clear halts it), so the chain of the first end does not run.
    expect(executeSpawnNext).not.toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ jobId: first.jobId, phase: 'complete', owner: null });
  });

  it('a new end that rejects the chain of an unfinished job runs no chain of the earlier end', async () => {
    const directory = project();
    const sessionId = 'rejected-chain-after-resume';
    const input = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'clear' };
    const first = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [], chain: { intentId: 'i-first' } })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());
    // The new end: planChainEnqueue rejected its chain, so its payload has none.
    expect(prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [] })).toMatchObject({ jobId: first.jobId });
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(executeSpawnNext).not.toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)!.actions['spawn-next']).toMatchObject({ status: 'completed' });
  });

  it('a session resumed after its end runs no chain link, callback, notification or OpenClaw wake of that end', async () => {
    const directory = project();
    const sessionId = 'resumed-end-actions';
    const input = { session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: 'other' };
    const first = prepareCoreManifest(directory, sessionId, { input, initialTeamNames: [], chain: { intentId: 'i-first' } })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(executeSpawnNext).not.toHaveBeenCalled();
    expect(actions.runSessionEndCallbacks).not.toHaveBeenCalled();
    expect(actions.runSessionEndNotifications).not.toHaveBeenCalled();
    expect(actions.runSessionEndOpenClaw).not.toHaveBeenCalled();
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({
      jobId: first.jobId,
      phase: 'complete',
      owner: null,
      actions: {
        'spawn-next': { status: 'expired', lastOutcomeCode: 'session-resumed' },
        callback: { status: 'expired', lastOutcomeCode: 'session-resumed' },
        notification: { status: 'expired', lastOutcomeCode: 'session-resumed' },
        openclaw: { status: 'expired', lastOutcomeCode: 'session-resumed' },
      },
    });
  });

  it.each([
    { reason: 'prompt_input_exit', chain: { intentId: 'i-second' } },
    { reason: 'logout', chain: undefined },
    { reason: 'clear', chain: undefined },
  ])('an unfinished job of a resumed session takes the $reason end: it runs the cleanups with its reason and only the chain that end carries', async ({ reason, chain }) => {
    const directory = project();
    const sessionId = `resumed-end-${reason}`;
    const endInput = (endReason: string) => ({ session_id: sessionId, transcript_path: join(directory, 'session.jsonl'), cwd: directory, reason: endReason });
    const first = prepareCoreManifest(directory, sessionId, { input: endInput('other'), initialTeamNames: [], chain: { intentId: 'i-first' } })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());
    expect(prepareCoreManifest(directory, sessionId, { input: endInput(reason), initialTeamNames: [], ...(chain ? { chain } : {}) })).toMatchObject({ jobId: first.jobId });
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(actions.cleanupSessionOwnedTeams).toHaveBeenCalledWith(directory, sessionId, [], reason);
    expect(executeSpawnNext).toHaveBeenCalledTimes(chain ? 1 : 0);
    if (chain) expect(executeSpawnNext).toHaveBeenCalledWith(chain, directory);
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ jobId: first.jobId, phase: 'complete', owner: null });
  });

  it('a team cleanup that a restart leaves to the user is recorded in the worker exit record, not only on stderr', async () => {
    vi.stubEnv('OMC_KEEP_TEAMS_AFTER_RESTART', '1');
    vi.stubEnv('OMC_SESSION_END_TEST_BOOT_ID', 'boot-now');
    const directory = project();
    const sessionId = 'team-skipped-after-restart';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: ['old-team'] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    // The job was recorded by an earlier boot than the one the test runs in.
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.boot = { id: 'boot-before', time: 1, sessionStartedAt: null };
    })).not.toBeNull();
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(actions.cleanupSessionOwnedTeams).not.toHaveBeenCalled();
    expect(readFileSync(join(sessionEndJobsDirectory(directory), 'worker-exits.jsonl'), 'utf8')).toContain('"outcome":"team-cleanup-skipped"');
  });

  it('a team cleanup of a job recorded with no boot id is judged by the boot time: a job of an earlier boot is kept and recorded as skipped', async () => {
    vi.stubEnv('OMC_KEEP_TEAMS_AFTER_RESTART', '1');
    vi.stubEnv('OMC_SESSION_END_TEST_BOOT_ID', '');
    const directory = project();
    const sessionId = 'team-skipped-without-boot-id';
    expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: ['old-team'] })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    // The job was written by a boot that began long before this one; the kernel gave no boot id then or now.
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.boot = { id: null, time: 1, sessionStartedAt: null };
    })).not.toBeNull();
    armActionsBeforeRun(directory, sessionId);

    await onPlatformWithoutBootId(() => processSessionEndWorker({ directory, sessionId }));

    expect(actions.cleanupSessionOwnedTeams).not.toHaveBeenCalled();
    expect(workerExitRecords(directory)).toContain('"outcome":"team-cleanup-skipped"');
  });

  it('a job of a session resumed after a restart leaves its team alone and records no skip', async () => {
    vi.stubEnv('OMC_KEEP_TEAMS_AFTER_RESTART', '1');
    vi.stubEnv('OMC_SESSION_END_TEST_BOOT_ID', 'boot-now');
    const directory = project();
    const sessionId = 'team-resumed-after-restart';
    const first = prepareCoreManifest(directory, sessionId, { initialTeamNames: ['old-team'] })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.boot = { id: 'boot-before', time: 1, sessionStartedAt: null };
    })).not.toBeNull();
    // The session starts again after the job was created, and its worker runs without a new end.
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());
    armActionsBeforeRun(directory, sessionId);

    await processSessionEndWorker({ directory, sessionId });

    expect(actions.cleanupSessionOwnedTeams).not.toHaveBeenCalled();
    expect(workerExitRecords(directory)).not.toContain('team-cleanup-skipped');
  });

  describe('runner supersession', () => {
    it('a runner stops once a later end refreshes its claim, and keeps running while its claim holds', () => {
      const directory = project();
      const sessionId = 'runner-superseded';
      const first = prepareCoreManifest(directory, sessionId, { initialTeamNames: [] })!;
      expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
      expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
      expect(claimSessionEndJob(directory, sessionId, 'worker-a', 'start-a', Date.now() + 5_000)).toMatchObject({ owner: { nonce: 'worker-a' } });
      const claimed = claimSessionEndAction(directory, sessionId, 'worker-a', 'team-cleanup', Date.now() + 5_000)!;
      const runner = { jobId: first.jobId, actionName: 'team-cleanup' as const, attempt: 1, ownerNonce: 'worker-a', runnerNonce: claimed.actions['team-cleanup'].runner!.runnerNonce };
      expect(runnerSuperseded(readSessionEndJob(directory, sessionId)!, runner)).toBe(false);

      markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000).toISOString());
      expect(prepareCoreManifest(directory, sessionId, { initialTeamNames: ['new-team'] })).toMatchObject({ jobId: first.jobId });
      expect(runnerSuperseded(readSessionEndJob(directory, sessionId)!, runner)).toBe(true);
    });
  });

  describe('workerEnvironment()', () => {
    it('forwards the presence inputs to the worker and on to the notification runner', () => {
      const saved = process.env;
      const presence = { OMC_PRESENCE_GATE: '1', OMC_PRESENCE_CMD: 'ssh laptop idle', SSH_AUTH_SOCK: '/tmp/ssh-agent.sock', TMUX: '/tmp/tmux-1000/default,1,0', DISPLAY: ':0', XAUTHORITY: '/run/user/1000/gdm/Xauthority' };
      process.env = { ...saved, ...presence };
      try {
        const worker = workerEnvironment();
        expect(worker).toMatchObject(presence);
        // The action runner reads its environment from the worker's process.env, so the chain is run from the worker's environment.
        process.env = worker;
        expect(runnerEnvironment({ actionName: 'notification', action: { payload: {} } } as unknown as Parameters<typeof runnerEnvironment>[0])).toMatchObject(presence);
      } finally {
        process.env = saved;
      }
    });

    it('forwards the outbox, the ledger and the webhook signing secrets to the notification runner', () => {
      const configDir = mkdtempSync(join(tmpdir(), 'omc-worker-env-'));
      const saved = process.env;
      try {
        writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({
          notifications: { enabled: true, webhook: { secretEnv: 'MY_HOOK_SECRET' }, events: { 'session-end': { webhook: { secretEnv: 'MY_END_SECRET' } } } },
          notificationProfiles: { away: { enabled: true, webhook: { secretEnv: 'MY_AWAY_SECRET' } } },
        }));
        const delivery = { OMC_NOTIFY_OUTBOX: '1', OMC_EVENT_LEDGER: '1', MY_HOOK_SECRET: 'a', MY_END_SECRET: 'b', MY_AWAY_SECRET: 'c' };
        process.env = { ...saved, ...delivery, CLAUDE_CONFIG_DIR: configDir };
        const worker = workerEnvironment();
        expect(worker).toMatchObject(delivery);
        process.env = worker;
        expect(runnerEnvironment({ actionName: 'notification', action: { payload: {} } } as unknown as Parameters<typeof runnerEnvironment>[0])).toMatchObject(delivery);
        expect(runnerEnvironment({ actionName: 'spawn-next', action: { payload: {} } } as unknown as Parameters<typeof runnerEnvironment>[0])).not.toHaveProperty('MY_HOOK_SECRET');
      } finally {
        process.env = saved;
        rmSync(configDir, { recursive: true, force: true });
      }
    });

    it('passes through the notifier target variables the action runner reads', () => {
      vi.stubEnv('OMC_DISCORD_WEBHOOK_URL', 'https://discord.com/api/webhooks/1/tok');
      vi.stubEnv('OMC_DISCORD_NOTIFIER_CHANNEL', '123456');
      vi.stubEnv('OMC_TELEGRAM_NOTIFIER_CHAT_ID', '987654');
      vi.stubEnv('PATH', '/usr/bin');

      const env = workerEnvironment();

      expect(env).toMatchObject({
        OMC_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/tok',
        OMC_DISCORD_NOTIFIER_CHANNEL: '123456',
        OMC_TELEGRAM_NOTIFIER_CHAT_ID: '987654',
      });
    });

    it('passes through OMC_HOME, XDG_STATE_HOME, and XDG_CONFIG_HOME', () => {
      const omcHome = '/custom/omc/home';
      const xdgStateHome = '/custom/state';
      const xdgConfigHome = '/custom/config';
      vi.stubEnv('OMC_HOME', omcHome);
      vi.stubEnv('XDG_STATE_HOME', xdgStateHome);
      vi.stubEnv('XDG_CONFIG_HOME', xdgConfigHome);
      vi.stubEnv('PATH', '/usr/bin');

      const env = workerEnvironment();

      expect(env.OMC_HOME).toBe(omcHome);
      expect(env.XDG_STATE_HOME).toBe(xdgStateHome);
      expect(env.XDG_CONFIG_HOME).toBe(xdgConfigHome);
    });

    it('resolves global state root consistently with parent env using passed-through vars', () => {
      const omcHome = '/custom/omc/home';
      vi.stubEnv('OMC_HOME', omcHome);
      vi.stubEnv('PATH', '/usr/bin');

      const parentRoot = getGlobalOmcStateRoot();
      const env = workerEnvironment();
      const childEnvState = { ...process.env, ...env };
      const childRoot = join(childEnvState.OMC_HOME || '', 'state');

      expect(env.OMC_HOME).toBe(omcHome);
      expect(childRoot).toBe(parentRoot);
    });

    it('passes the secrets helper switch so a detached worker sees it', () => {
      vi.stubEnv('OMC_SECRETS_HELPER', '1');
      expect(workerEnvironment()).toHaveProperty('OMC_SECRETS_HELPER', '1');
    });

    it('passes the 1Password secrets switch so a detached worker sees it', () => {
      vi.stubEnv('OMC_SECRETS_OP', '1');
      expect(workerEnvironment()).toHaveProperty('OMC_SECRETS_OP', '1');
    });

    it('drops unrelated env vars that are not in the allow-list', () => {
      vi.stubEnv('UNRELATED_VAR', 'should-not-pass');
      vi.stubEnv('PATH', '/usr/bin');

      const env = workerEnvironment();

      expect(env.UNRELATED_VAR).toBeUndefined();
    });

    it('hands the team-cleanup switches from the worker to the team-cleanup runner and to no other action', () => {
      project();
      const saved = process.env;
      process.env = { ...saved, OMC_KEEP_TEAMS_AFTER_RESTART: '1', OMC_RECOVER: '1', OMC_TEAM_KILL_PANE_TREE: '1' };
      try {
        const worker = workerEnvironment();
        expect(worker).toMatchObject({ OMC_KEEP_TEAMS_AFTER_RESTART: '1', OMC_RECOVER: '1', OMC_TEAM_KILL_PANE_TREE: '1' });
        // The action runner reads its environment from the worker's process.env, so the team cleanup runs from the worker's environment.
        process.env = worker;
        expect(runnerEnvironment({ actionName: 'team-cleanup', action: { payload: {} } } as unknown as Parameters<typeof runnerEnvironment>[0]))
          .toMatchObject({ OMC_KEEP_TEAMS_AFTER_RESTART: '1', OMC_RECOVER: '1', OMC_TEAM_KILL_PANE_TREE: '1' });
        expect(runnerEnvironment({ actionName: 'python-cleanup', action: { payload: {} } } as unknown as Parameters<typeof runnerEnvironment>[0]))
          .not.toHaveProperty('OMC_KEEP_TEAMS_AFTER_RESTART');
      } finally {
        process.env = saved;
      }
    });

    it('passes OMC_ATTENTION to the detached worker, which runs the foreground cleanup', () => {
      vi.stubEnv('OMC_ATTENTION', '1');

      expect(workerEnvironment().OMC_ATTENTION).toBe('1');
    });
  });

});

import { spawn } from 'node:child_process';
import { buildSync } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  claimSessionEndAction,
  claimSessionEndJob,
  finishSessionEndAction,
  isManifestTerminal,
  markSessionEndActionRunner,
  mutateSessionEndJob,
  prepareCoreManifest,
  readSessionEndJob,
  reapStaleSessionEndOwner,
  releaseSessionEndJob,
  renewSessionEndLease,
  sealCoreManifest,
  sealWikiManifest,
  sessionEndJobPath,
  sessionEndJobsDirectory,
  takeSessionEndDiscoveryPage,
  updateSessionEndActionPayload,
} from '../cleanup-manifest.js';
import { getGlobalOmcStatePath } from '../../../utils/paths.js';

const directories: string[] = [];
beforeEach(() => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'omc-cleanup-state-'));
  directories.push(stateRoot);
  vi.stubEnv('OMC_STATE_DIR', stateRoot);
});

describe('discovery ticket on a repeated end', () => {
  it('does not put a ticket back for a repeated end that returns the manifest unchanged', () => {
    const directory = project();
    const sessionId = 'session-unchanged';
    preparedAndSealed(directory, sessionId);
    const discovery = join(sessionEndJobsDirectory(directory), 'discovery.json');
    expect(JSON.parse(readFileSync(discovery, 'utf8')).tickets).toHaveLength(1);
    writeFileSync(discovery, JSON.stringify({ version: 2, cursor: 0, tickets: [] }));
    expect(prepareCoreManifest(directory, sessionId, { transcriptPath: '/tmp/transcript' })).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    expect(JSON.parse(readFileSync(discovery, 'utf8')).tickets).toEqual([]);
  });
});

function project(): string {
  const directory = mkdtempSync(join(tmpdir(), 'omc-cleanup-manifest-'));
  directories.push(directory);
  return directory;
}

function preparedAndSealed(directory: string, sessionId = 'session-a') {
  expect(prepareCoreManifest(directory, sessionId, { transcriptPath: '/tmp/transcript' })).not.toBeNull();
  expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
  expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
  return sessionId;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('job key shared by concurrent processes', () => {
  it.each([['missing', undefined], ['empty', '']])('agrees on one key when several processes start with a %s one', async (_name, content) => {
    const directory = project();
    vi.stubEnv('OMC_HOME', join(directory, 'omc-home'));
    const keyPath = getGlobalOmcStatePath('session-end-job.key');
    mkdirSync(dirname(keyPath), { recursive: true });
    if (content !== undefined) writeFileSync(keyPath, content);
    const bundle = join(directory, 'manifest.mjs');
    buildSync({
      entryPoints: [fileURLToPath(new URL('../cleanup-manifest.ts', import.meta.url))], outfile: bundle, bundle: true, platform: 'node', format: 'esm',
      banner: { js: "import { createRequire as bannerRequire } from 'node:module'; const require = bannerRequire(import.meta.url);" },
    });
    // Every child waits for the same moment, so they all find the key in the same state.
    const script = `const m = await import(${JSON.stringify(new URL(`file://${bundle}`).href)}); const [directory, sessionId, at] = process.argv.slice(1);
      while (Date.now() < Number(at)); process.exitCode = m.prepareCoreManifest(directory, sessionId, {}) ? 0 : 3;`;
    const at = String(Date.now() + 1_500);
    const sessions = Array.from({ length: 6 }, (_unused, index) => `process-${index}`);
    const codes = await Promise.all(sessions.map((sessionId) => new Promise((resolve) => {
      spawn(process.execPath, ['--input-type=module', '-e', script, directory, sessionId, at], { stdio: 'ignore', env: process.env }).once('exit', resolve);
    })));

    expect(codes).toEqual(sessions.map(() => 0));
    expect(readFileSync(keyPath, 'utf8')).toMatch(/^[0-9a-f]{64}$/);
    for (const sessionId of sessions) expect(readSessionEndJob(directory, sessionId)?.sessionId).toBe(sessionId);
  }, 30_000);
});

describe('durable SessionEnd cleanup manifest', () => {
  it('seeds actions missing from an older-build manifest (plugin/standalone coexistence)', () => {
    const directory = project();
    const sessionId = 'stale-action-list';

    // prepared-core manifest written before spawn-next existed
    expect(prepareCoreManifest(directory, sessionId, { source: 'core' })).not.toBeNull();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      delete (job.actions as Partial<typeof job.actions>)['spawn-next'];
    })).not.toBeNull();
    expect(prepareCoreManifest(directory, sessionId, { source: 'core', chain: { intentId: 'i-1', includeUserSettings: true } })).not.toBeNull();
    expect(readSessionEndJob(directory, sessionId)?.actions['spawn-next']?.payload).toMatchObject({ chain: { intentId: 'i-1', includeUserSettings: true } });

    // absent-core manifest: seed + durable payload merge
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      delete (job.actions as Partial<typeof job.actions>)['spawn-next'];
      job.producers.core.state = 'absent';
    })).not.toBeNull();
    expect(prepareCoreManifest(directory, sessionId, { source: 'core-2', chain: { intentId: 'i-2' } })).not.toBeNull();
    const job = readSessionEndJob(directory, sessionId);
    expect(job?.producers.core.state).toBe('prepared');
    expect(job?.actions['spawn-next']?.payload).toMatchObject({ chain: { intentId: 'i-2' } });
  });

  it('serializes concurrent core/wiki producers and rejects a second worker claim', async () => {
    const directory = project();
    const sessionId = 'concurrent-producers';
    await Promise.all([
      Promise.resolve().then(() => prepareCoreManifest(directory, sessionId, { source: 'core', callback: true })),
      Promise.resolve().then(() => sealWikiManifest(directory, sessionId, { source: 'wiki', capture: true })),
    ]);
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();

    const before = readSessionEndJob(directory, sessionId);
    expect(before?.producers.core.state).toBe('sealed');
    expect(before?.producers.wiki.state).toBe('sealed');
    expect(before?.actions.callback.payload).toMatchObject({ source: 'core', callback: true });
    expect(before?.actions['wiki-capture'].payload).toMatchObject({ source: 'wiki', capture: true });

    const [first, second] = await Promise.all([
      Promise.resolve().then(() => claimSessionEndJob(directory, sessionId, 'worker-one', 'identity-one', Date.now() + 5_000)),
      Promise.resolve().then(() => claimSessionEndJob(directory, sessionId, 'worker-two', 'identity-two', Date.now() + 5_000)),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(readSessionEndJob(directory, sessionId)?.owner?.nonce).toBe(first?.owner?.nonce ?? second?.owner?.nonce);
  });

  it('starts a new round when a resumed session ends again after its manifest completed (D05392)', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'resumed-end');
    let manifest = readSessionEndJob(directory, sessionId)!;
    for (const name of Object.keys(manifest.actions)) {
      manifest = mutateSessionEndJob(directory, sessionId, manifest.revision, (job) => {
        job.actions[name as keyof typeof job.actions].status = 'completed';
      })!;
    }
    const finished = readSessionEndJob(directory, sessionId);
    expect(finished?.phase).toBe('complete');

    // A resume is recorded by SessionStart as last-start.json with a start after the job was created; without it a completed manifest is returned as is.
    const startedDir = join(sessionEndJobsDirectory(directory), '..', 'sessions', sessionId);
    mkdirSync(startedDir, { recursive: true });
    writeFileSync(join(startedDir, 'last-start.json'), JSON.stringify({
      started_at: new Date(Date.parse(finished!.createdAt) + 1_000).toISOString(),
    }));

    const second = prepareCoreManifest(directory, sessionId, { transcriptPath: '/tmp/second-end' });
    expect(second?.phase).not.toBe('complete');
    expect(second?.jobId).not.toBe(finished?.jobId);
    expect(second?.actions.callback.status).toBe('pending');
    expect(second?.actions.callback.payload).toMatchObject({ transcriptPath: '/tmp/second-end' });
  });

  it('uses expected-revision CAS rather than accepting a stale mutation', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'revision-cas');
    const initial = readSessionEndJob(directory, sessionId);
    expect(initial).not.toBeNull();

    const current = mutateSessionEndJob(directory, sessionId, initial!.revision, (job) => {
      job.phase = 'recoverable-failure';
    });
    const stale = mutateSessionEndJob(directory, sessionId, initial!.revision, (job) => {
      job.phase = 'complete';
    });

    expect(current?.revision).toBe(initial!.revision + 1);
    expect(stale).toBeNull();
    expect(readSessionEndJob(directory, sessionId)?.phase).toBe('recoverable-failure');
  });

  it('renews leases and reaps only expired, positively dead or PID-reused owners', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'leases');
    const claimed = claimSessionEndJob(directory, sessionId, 'owner', 'old-start', Date.now() + 5_000);
    expect(claimed?.owner).toMatchObject({ nonce: 'owner', leaseGeneration: 1 });
    const renewed = renewSessionEndLease(directory, sessionId, 'owner', 1, Date.now() + 5_000);
    expect(renewed?.owner?.leaseGeneration).toBe(2);

    // A live owner is never a legal reap result, even after its lease is expired.
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.owner!.leaseExpiresAt = new Date(Date.now() - 1_000).toISOString();
    })).not.toBeNull();
    const reap = reapStaleSessionEndOwner as unknown as (
      directory: string, sessionId: string, nonce: string, generation: number, liveness: string,
    ) => unknown;
    expect(reap(directory, sessionId, 'owner', 2, 'live')).toBeNull();
    expect(reapStaleSessionEndOwner(directory, sessionId, 'owner', 2, 'dead')?.owner).toBeNull();

    const again = claimSessionEndJob(directory, sessionId, 'reused-owner', 'reused-start', Date.now() + 5_000);
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.owner!.leaseExpiresAt = new Date(Date.now() - 1_000).toISOString();
    })).not.toBeNull();
    expect(again?.owner).toBeTruthy();
    expect(reapStaleSessionEndOwner(directory, sessionId, 'reused-owner', 1, 'mismatch')?.owner).toBeNull();
  });

  it('binds payload enrichment to the captured armed runner rather than the current owner', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'payload-authority');
    const owner = claimSessionEndJob(directory, sessionId, 'owner', 'identity', Date.now() + 5_000)!;
    const claimed = claimSessionEndAction(directory, sessionId, 'owner', 'foreground-cleanup', Date.now() + 5_000)!;
    const action = claimed.actions['foreground-cleanup'];
    const authority = { jobId: owner.jobId, actionName: 'foreground-cleanup' as const, attempt: action.attempts, ownerNonce: 'owner', runnerNonce: action.runner!.runnerNonce };
    expect(updateSessionEndActionPayload(directory, sessionId, authority, ['callback'], { proof: 'early' })).toBeNull();
    markSessionEndActionRunner(directory, sessionId, 'owner', 'foreground-cleanup', authority.runnerNonce, 'armed');
    expect(updateSessionEndActionPayload(directory, sessionId, authority, ['callback'], { proof: 'valid' })).not.toBeNull();
    for (const invalid of [{ ...authority, ownerNonce: 'stale-owner' }, { ...authority, runnerNonce: 'stale-runner' }, { ...authority, attempt: authority.attempt + 1 }, { ...authority, jobId: 'foreign-job' }]) {
      expect(updateSessionEndActionPayload(directory, sessionId, invalid, ['callback'], { proof: 'forged' })).toBeNull();
      expect(readSessionEndJob(directory, sessionId)?.actions.callback.payload.proof).toBe('valid');
    }
  });
  it('persists action claim, runner arm, result, and terminality separately from discovery tickets', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'action-transitions');
    const owner = claimSessionEndJob(directory, sessionId, 'owner', 'identity', Date.now() + 5_000)!;
    const claimed = claimSessionEndAction(directory, sessionId, 'owner', 'team-cleanup', Date.now() + 5_000)!;
    const runner = claimed.actions['team-cleanup'].runner!;
    expect(claimed.actions['team-cleanup']).toMatchObject({ status: 'claimed', attempts: 1, runner: { phase: 'reserved' } });
    expect(markSessionEndActionRunner(directory, sessionId, 'owner', 'team-cleanup', runner.runnerNonce, 'started')).not.toBeNull();
    expect(markSessionEndActionRunner(directory, sessionId, 'owner', 'team-cleanup', runner.runnerNonce, 'armed')).not.toBeNull();
    expect(finishSessionEndAction(directory, sessionId, 'owner', 'team-cleanup', runner.runnerNonce, true, 'completed')).not.toBeNull();

    let current = readSessionEndJob(directory, sessionId)!;
    for (const [name] of Object.entries(current.actions)) {
      if (name === 'team-cleanup') continue;
      current = mutateSessionEndJob(directory, sessionId, current.revision, (job) => {
        job.actions[name as keyof typeof job.actions].status = 'completed';
        job.actions[name as keyof typeof job.actions].runner = { attempt: 1, runnerNonce: `${name}-runner`, phase: 'terminal', deadlineAt: new Date().toISOString() };
      })!;
    }
    const released = releaseSessionEndJob(directory, sessionId, 'owner', owner.owner!.leaseGeneration);
    expect(released).not.toBeNull();
    const terminal = readSessionEndJob(directory, sessionId)!;
    expect(isManifestTerminal(terminal)).toBe(true);
    expect(terminal.phase).toBe('complete');

    // A stale ticket cannot make a terminal manifest non-terminal or runnable again.
    writeFileSync(join(sessionEndJobsDirectory(directory), 'discovery.json'), JSON.stringify({
      version: 2,
      cursor: 0,
      tickets: [{ sessionId, attempts: 0, retryAt: new Date(0).toISOString() }],
    }));
    expect(takeSessionEndDiscoveryPage(directory, 1)).toEqual([]);
    expect(isManifestTerminal(readSessionEndJob(directory, sessionId)!)).toBe(true);
  });

  it('keeps more than sixteen queued jobs discoverable through bounded rotating pages', () => {
    const directory = project();
    const sessionIds = Array.from({ length: 21 }, (_, index) => `queued-${index}`);
    for (const sessionId of sessionIds) {
      expect(prepareCoreManifest(directory, sessionId, { sequence: sessionId })).not.toBeNull();
      expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    }

    const discovered = new Set<string>();
    for (let page = 0; page < 6; page++) for (const sessionId of takeSessionEndDiscoveryPage(directory, 4)) discovered.add(sessionId);
    expect(discovered).toEqual(new Set(sessionIds));
  });

  it('leaves every simulated crash boundary recoverable instead of silently completing work', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'crash-boundaries');
    const owner = claimSessionEndJob(directory, sessionId, 'crashed-owner', 'identity', Date.now() + 5_000)!;
    const action = claimSessionEndAction(directory, sessionId, 'crashed-owner', 'python-cleanup', Date.now() + 5_000)!;
    const runner = action.actions['python-cleanup'].runner!;

    // These snapshots model crashes before/after claim, arm, result, release, completion, and ticket retirement.
    expect(readSessionEndJob(directory, sessionId)?.actions['python-cleanup'].runner?.phase).toBe('reserved');
    expect(markSessionEndActionRunner(directory, sessionId, 'crashed-owner', 'python-cleanup', runner.runnerNonce, 'armed')).not.toBeNull();
    expect(finishSessionEndAction(directory, sessionId, 'crashed-owner', 'python-cleanup', runner.runnerNonce, false, 'simulated-crash')).not.toBeNull();
    expect(readSessionEndJob(directory, sessionId)?.actions['python-cleanup']).toMatchObject({ status: 'retryable', lastOutcomeCode: 'simulated-crash', runner: { phase: 'terminal' } });
    expect(releaseSessionEndJob(directory, sessionId, 'crashed-owner', owner.owner!.leaseGeneration, 'lease-lost-during-python-cleanup')).not.toBeNull();
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ owner: null, phase: 'recoverable-failure' });
    expect(takeSessionEndDiscoveryPage(directory, 1)).toEqual([sessionId]);
  });

  it('records why a release left the job in recoverable-failure (#4076)', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'release-reason');
    const owner = claimSessionEndJob(directory, sessionId, 'owner', 'identity', Date.now() + 5_000)!;

    expect(releaseSessionEndJob(directory, sessionId, 'owner', owner.owner!.leaseGeneration, 'run-deadline-reached')).toMatchObject({
      phase: 'recoverable-failure',
      recoverableFailure: { reason: 'run-deadline-reached', ownerNonce: 'owner' },
    });
    // The reason must survive on disk: the CI artifact is the only evidence a
    // non-reproducing failure leaves behind.
    const persisted = readSessionEndJob(directory, sessionId)!;
    expect(persisted.recoverableFailure?.reason).toBe('run-deadline-reached');
    expect(Number.isFinite(Date.parse(persisted.recoverableFailure!.releasedAt))).toBe(true);

    // Default reason still names the release path when a caller passes nothing.
    const reclaimed = claimSessionEndJob(directory, sessionId, 'next-owner', 'identity', Date.now() + 5_000)!;
    expect(releaseSessionEndJob(directory, sessionId, 'next-owner', reclaimed.owner!.leaseGeneration)?.recoverableFailure).toMatchObject({
      reason: 'worker-released',
      ownerNonce: 'next-owner',
    });
  });

  it('returns a reserved but never started action claim to the queue on release', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'release-reserved-claim');
    const owner = claimSessionEndJob(directory, sessionId, 'owner-1', 'identity', Date.now() + 5_000)!;
    // worker.ts claims the action, then the lease renew fails before the runner starts.
    expect(claimSessionEndAction(directory, sessionId, 'owner-1', 'team-cleanup', Date.now() + 5_000)?.actions['team-cleanup']).toMatchObject({
      status: 'claimed', attempts: 1, claimantNonce: 'owner-1', runner: { phase: 'reserved' },
    });
    const started = claimSessionEndAction(directory, sessionId, 'owner-1', 'python-cleanup', Date.now() + 5_000)!;
    expect(markSessionEndActionRunner(directory, sessionId, 'owner-1', 'python-cleanup', started.actions['python-cleanup'].runner!.runnerNonce, 'started')).not.toBeNull();

    const released = releaseSessionEndJob(directory, sessionId, 'owner-1', owner.owner!.leaseGeneration, 'lease-renew-failed-before-action')!;
    expect(released).toMatchObject({ owner: null, phase: 'recoverable-failure' });
    expect(released.actions['team-cleanup']).toMatchObject({ status: 'pending', attempts: 0 });
    expect(released.actions['team-cleanup'].claimantNonce).toBeUndefined();
    expect(released.actions['team-cleanup'].runner).toBeUndefined();
    // A started runner may have done work, so release leaves it to the watchdog/reaper.
    expect(released.actions['python-cleanup']).toMatchObject({ status: 'claimed', claimantNonce: 'owner-1', runner: { phase: 'started' } });

    // Cannot claim while runner is still bounded (runner deadline not yet passed)
    expect(claimSessionEndJob(directory, sessionId, 'owner-2', 'identity', Date.now() + 5_000)).toBeNull();

    // Once runner deadline passes, new owner can claim
    vi.setSystemTime(Date.now() + 6_000);
    const next = claimSessionEndJob(directory, sessionId, 'owner-2', 'identity', Date.now() + 10_000)!;
    expect(claimSessionEndAction(directory, sessionId, next.owner!.nonce, 'team-cleanup', Date.now() + 5_000)?.actions['team-cleanup']).toMatchObject({
      status: 'claimed', attempts: 1, claimantNonce: 'owner-2', runner: { phase: 'reserved' },
    });
  });

  it('bounds required failures and never retries a failed remote delivery attempt', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'bounded-failures');
    let owner = claimSessionEndJob(directory, sessionId, 'owner-1', 'identity', Date.now() + 5_000)!;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const claimed = claimSessionEndAction(directory, sessionId, owner.owner!.nonce, 'team-cleanup', Date.now() + 5_000)!;
      const runner = claimed.actions['team-cleanup'].runner!;
      expect(finishSessionEndAction(directory, sessionId, owner.owner!.nonce, 'team-cleanup', runner.runnerNonce, false, `failure-${attempt}`)).not.toBeNull();
      expect(releaseSessionEndJob(directory, sessionId, owner.owner!.nonce, owner.owner!.leaseGeneration)).not.toBeNull();
      owner = claimSessionEndJob(directory, sessionId, `owner-${attempt + 1}`, 'identity', Date.now() + 5_000)!;
    }
    expect(claimSessionEndAction(directory, sessionId, owner.owner!.nonce, 'team-cleanup', Date.now() + 5_000)?.actions['team-cleanup']).toMatchObject({
      status: 'expired', attempts: 3, lastOutcomeCode: 'required-attempt-limit',
    });

    for (const name of ['callback', 'notification', 'openclaw'] as const) {
      const claimed = claimSessionEndAction(directory, sessionId, owner.owner!.nonce, name, Date.now() + 5_000)!;
      const runner = claimed.actions[name].runner!;
      expect(finishSessionEndAction(directory, sessionId, owner.owner!.nonce, name, runner.runnerNonce, false, 'response-lost')).not.toBeNull();
      expect(readSessionEndJob(directory, sessionId)?.actions[name]).toMatchObject({ status: 'expired', attempts: 1, lastOutcomeCode: 'response-lost' });
      expect(claimSessionEndAction(directory, sessionId, owner.owner!.nonce, name, Date.now() + 5_000)).toBeNull();
    }
  });

  it('does not requeue a best-effort action after its owner dies with delivery uncertain', () => {
    const directory = project();
    const sessionId = preparedAndSealed(directory, 'reaped-delivery');
    const owner = claimSessionEndJob(directory, sessionId, 'owner', 'identity', Date.now() + 5_000)!;
    expect(claimSessionEndAction(directory, sessionId, 'owner', 'callback', Date.now() - 1)).not.toBeNull();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.owner!.leaseExpiresAt = new Date(Date.now() - 1_000).toISOString();
    })).not.toBeNull();

    expect(reapStaleSessionEndOwner(directory, sessionId, 'owner', owner.owner!.leaseGeneration, 'dead')?.actions.callback).toMatchObject({
      status: 'expired', lastOutcomeCode: 'delivery-uncertain-owner-reaped', runner: { phase: 'terminal' },
    });
    const replacement = claimSessionEndJob(directory, sessionId, 'replacement', 'identity', Date.now() + 5_000)!;
    expect(claimSessionEndAction(directory, sessionId, replacement.owner!.nonce, 'callback', Date.now() + 5_000)).toBeNull();
  });

  it('gives each session its own action idempotencyKey when a wiki-first manifest takes core payloads', () => {
    const directory = project();
    const callbackKey = (sessionId: string, transcriptPath: string): string | undefined => {
      expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
      return prepareCoreManifest(directory, sessionId, { transcriptPath })?.actions.callback.idempotencyKey;
    };
    const keyA = callbackKey('wiki-first-a', '/tmp/a');
    const keyB = callbackKey('wiki-first-b', '/tmp/b');
    const keySamePayload = callbackKey('wiki-first-c', '/tmp/a');
    expect(keyA).toBeDefined();
    expect(keyB).not.toBe(keyA);
    expect(keySamePayload).not.toBe(keyA);
  });

  it('gives two fresh manifests with the same payload their own action idempotencyKey', () => {
    const directory = project();
    const keyA = prepareCoreManifest(directory, 'fresh-a', {})?.actions.callback.idempotencyKey;
    const keyB = prepareCoreManifest(directory, 'fresh-b', {})?.actions.callback.idempotencyKey;
    expect(keyA).toBeDefined();
    expect(keyB).not.toBe(keyA);
  });
});

describe('OpenClaw environment in the manifest', () => {
  it('records the switch and routing on the openclaw action only', () => {
    const directory = project();
    const sessionId = 'openclaw-routing';
    vi.stubEnv('OMC_OPENCLAW', '1');
    vi.stubEnv('OPENCLAW_REPLY_CHANNEL', '#room');
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    expect(prepareCoreManifest(directory, sessionId, { transcriptPath: '/tmp/transcript' })).not.toBeNull();
    const job = readSessionEndJob(directory, sessionId);
    expect(job?.actions.openclaw.payload.openClawEnvironment).toMatchObject({ OMC_OPENCLAW: '1', OPENCLAW_REPLY_CHANNEL: '#room' });
    expect(job?.actions.callback.payload).not.toHaveProperty('openClawEnvironment');
  });

  it('stores the default config path under the Claude config dir as an absolute path', () => {
    const directory = project();
    const configDir = join(directory, 'claude-config');
    const sessionId = 'openclaw-default-config';
    vi.stubEnv('OMC_OPENCLAW', '1');
    vi.stubEnv('OMC_OPENCLAW_CONFIG', undefined);
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    expect(readSessionEndJob(directory, sessionId)?.actions.openclaw.payload.openClawEnvironment).toMatchObject({
      OMC_OPENCLAW_CONFIG: join(configDir, 'omc_config.openclaw.json'),
    });
  });

  it('stores a relative config path resolved to an absolute one', () => {
    const directory = project();
    const sessionId = 'openclaw-relative-config';
    vi.stubEnv('OMC_OPENCLAW', '1');
    vi.stubEnv('OMC_OPENCLAW_CONFIG', 'relative-openclaw.json');
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    expect(readSessionEndJob(directory, sessionId)?.actions.openclaw.payload.openClawEnvironment).toMatchObject({
      OMC_OPENCLAW_CONFIG: resolve('relative-openclaw.json'),
    });
  });

  it('records no config path when OpenClaw is off', () => {
    const directory = project();
    const sessionId = 'openclaw-off';
    vi.stubEnv('OMC_OPENCLAW', undefined);
    vi.stubEnv('OMC_OPENCLAW_CONFIG', undefined);
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    expect(readSessionEndJob(directory, sessionId)?.actions.openclaw.payload.openClawEnvironment).not.toHaveProperty('OMC_OPENCLAW_CONFIG');
  });

  it('does not read a signed job copied under another session id', () => {
    const directory = project();
    const original = 'job-copy-source';
    const copied = 'job-copy-target';
    preparedAndSealed(directory, original);
    writeFileSync(sessionEndJobPath(directory, copied), readFileSync(sessionEndJobPath(directory, original)));
    expect(readSessionEndJob(directory, copied)).toBeNull();
    expect(readSessionEndJob(directory, original)?.sessionId).toBe(original);
  });
});

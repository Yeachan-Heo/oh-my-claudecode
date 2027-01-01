import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  claimSessionEndAction,
  claimSessionEndDiscoveryTickets,
  claimSessionEndJob,
  currentBootIdentity,
  finishSessionEndAction,
  isJobFromEarlierBoot,
  markSessionEndActionRunner,
  mutateSessionEndJob,
  prepareCoreManifest,
  readSessionEndJob,
  reapStaleSessionEndOwner,
  releaseSessionEndJob,
  sealCoreManifest,
  sealWikiManifest,
  sessionEndJobPath,
  sessionStartedAfterJob,
  updateSessionEndActionPayload,
} from '../cleanup-manifest.js';

const roots: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** Same digest as cleanup-manifest.ts, to check the idempotency key of an action. */
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sessionDir(directory: string, sessionId: string): string {
  const root = dirname(dirname(dirname(sessionEndJobPath(directory, sessionId))));
  return join(root, 'state', 'sessions', sessionId);
}

/** Writes the two SessionStart records that session-start.mjs writes on every start: last-start.json and session-started.json. */
function markSessionStarted(directory: string, sessionId: string, startedAt: Date): void {
  const dir = sessionDir(directory, sessionId);
  mkdirSync(dir, { recursive: true });
  const started = startedAt.toISOString();
  writeFileSync(join(dir, 'last-start.json'), JSON.stringify({ session_id: sessionId, started_at: started }));
  writeFileSync(join(dir, 'session-started.json'), JSON.stringify({ session_id: sessionId, started_at: started }));
}

/** The session-end path removes session-started.json (templates/hooks/session-end.mjs, index.ts) before or during the end. */
function removeSessionStartedMarker(directory: string, sessionId: string): void {
  rmSync(join(sessionDir(directory, sessionId), 'session-started.json'), { force: true });
}

/** Prepares, seals and completes one end of a session, as the foreground and the worker do. */
function completeEnd(directory: string, sessionId: string): { jobId: string; createdAt: string; completedAt: string } {
  const first = prepareCoreManifest(directory, sessionId, {})!;
  expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
  expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
  expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
    job.phase = 'complete';
    job.owner = null;
  })).not.toBeNull();
  return { jobId: first.jobId, createdAt: first.createdAt, completedAt: readSessionEndJob(directory, sessionId)!.updatedAt };
}

beforeEach(() => {
  vi.stubEnv('OMC_STATE_DIR', tmp('s5970-state-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('session-end manifest: repeated end', () => {
  it('the second end of a resumed session gets a new job after another session start removes its marker', () => {
    const dir = tmp('s5970-second-end-');
    markSessionStarted(dir, 'sess-a', new Date('2026-12-25T10:00:00Z'));
    const first = completeEnd(dir, 'sess-a');
    // The resume starts after the first end completed; the next start of another session removes the marker of A.
    markSessionStarted(dir, 'sess-a', new Date(Date.parse(first.completedAt) + 1000));
    removeSessionStartedMarker(dir, 'sess-a');
    const second = prepareCoreManifest(dir, 'sess-a', {})!;
    expect(second.jobId).not.toBe(first.jobId);
  });

  it('a repeated end of a completed session reuses the completed manifest instead of a new job', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'repeated-end-s5970';
    const { jobId, createdAt } = completeEnd(directory, sessionId);
    // A SessionStart from before the job was created is not a resume.
    markSessionStarted(directory, sessionId, new Date(Date.parse(createdAt) - 1_000));

    expect(prepareCoreManifest(directory, sessionId, {})).toMatchObject({ jobId, phase: 'complete' });
    expect(sealWikiManifest(directory, sessionId, { captured: true })).toMatchObject({ jobId, phase: 'complete' });
    expect(readSessionEndJob(directory, sessionId)).toMatchObject({ jobId, producers: { wiki: { state: 'no-op' } } });
  });

  it('a session started again after its completed end gets a new manifest', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'restarted-end-s5970';
    const { jobId, completedAt } = completeEnd(directory, sessionId);
    markSessionStarted(directory, sessionId, new Date(Date.parse(completedAt) + 1_000));

    const next = prepareCoreManifest(directory, sessionId, {});
    expect(next).not.toBeNull();
    expect(next!.jobId).not.toBe(jobId);
    expect(next!.phase).not.toBe('complete');
  });
});

describe('session-end manifest: resumed session', () => {
  it('a session resumed with the same id and ended again gets a live cleanup manifest, not the completed one', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'resumed-session-s5970';

    expect(prepareCoreManifest(directory, sessionId, { transcriptPath: '/tmp/s5970-transcript' })).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    const first = readSessionEndJob(directory, sessionId)!;
    // First end finished: the manifest is complete and owns no lease.
    expect(mutateSessionEndJob(directory, sessionId, first.revision, (job) => {
      job.phase = 'complete';
      job.owner = null;
    })).not.toBeNull();

    // Resume with the same id (SessionStart after the completion), then a second end prepares the manifest again.
    markSessionStarted(directory, sessionId, new Date(Date.now() + 1_000));
    const second = prepareCoreManifest(directory, sessionId, { transcriptPath: '/tmp/s5970-transcript' });

    expect(second).not.toBeNull();
    expect(second!.phase).not.toBe('complete');
  });

  it('the discovery ticket of a completed manifest is claimable again for the manifest of the resumed end', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'resumed-ticket-s5970';
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.phase = 'complete';
      job.owner = null;
    })).not.toBeNull();
    // The claim of the completed job acknowledges its ticket and hands out nothing.
    expect(claimSessionEndDiscoveryTickets(directory)).toEqual([]);

    markSessionStarted(directory, sessionId, new Date(Date.now() + 1_000));
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    expect(claimSessionEndDiscoveryTickets(directory).map((ticket) => ticket.sessionId)).toEqual([sessionId]);
  });

  it('sealing the wiki intent of a resumed session before its core manifest keeps the new end', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'resumed-wiki-s5970';
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.phase = 'complete';
      job.owner = null;
    })).not.toBeNull();

    markSessionStarted(directory, sessionId, new Date(Date.now() + 1_000));
    // The production order: the wiki intent is sealed first, then the core manifest is prepared.
    const sealed = sealWikiManifest(directory, sessionId, { captured: true })!;
    expect(sealed.phase).not.toBe('complete');
    expect(sealed.producers.wiki.state).toBe('sealed');
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    const job = readSessionEndJob(directory, sessionId)!;
    expect(job.producers.core.state).toBe('prepared');
    expect(job.producers.wiki.state).toBe('sealed');
  });

  it('a start between the creation and the completion of the job is a resume, even after session-started.json is gone', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'resumed-mid-s5970';
    const first = prepareCoreManifest(directory, sessionId, {})!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.phase = 'complete';
      job.owner = null;
    })).not.toBeNull();

    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1));
    removeSessionStartedMarker(directory, sessionId);
    const second = prepareCoreManifest(directory, sessionId, {});
    expect(second).not.toBeNull();
    expect(second!.jobId).not.toBe(first.jobId);
    expect(second!.phase).not.toBe('complete');
  });

  it('a repeated end after a start, a second end and a repeat of that end: no second job, no duplicate notification', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'start-end-start-end-s5970';
    const { jobId: firstJobId, createdAt } = completeEnd(directory, sessionId);
    markSessionStarted(directory, sessionId, new Date(Date.parse(createdAt) - 1_000));
    expect(prepareCoreManifest(directory, sessionId, {})).toMatchObject({ jobId: firstJobId, phase: 'complete' });

    markSessionStarted(directory, sessionId, new Date(Date.parse(createdAt) + 1));
    const second = prepareCoreManifest(directory, sessionId, {})!;
    expect(second.jobId).not.toBe(firstJobId);
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.phase = 'complete';
      job.owner = null;
    })).not.toBeNull();

    expect(prepareCoreManifest(directory, sessionId, {})).toMatchObject({ jobId: second.jobId, phase: 'complete' });
  });

  it('an unfinished job plus a later start keeps its job id for the next core manifest', () => {
    const directory = tmp('resume-refresh-');
    const sessionId = 'resume-unfinished-keeps-id';
    const first = prepareCoreManifest(directory, sessionId, {})!;
    // The job never completed; a start after its creation is a resume, so the job is refreshed for the new end.
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));

    const second = prepareCoreManifest(directory, sessionId, {});
    expect(second).not.toBeNull();
    expect(second!.jobId).toBe(first.jobId);
    expect(second!.phase).not.toBe('complete');
    expect(second!.producers.core.state).toBe('prepared');
  });

  it('a wiki intent sealed after a resume goes into the unfinished job, which keeps it when the core manifest refreshes it', () => {
    const directory = tmp('resume-refresh-');
    const sessionId = 'resume-wiki-into-unfinished';
    const first = prepareCoreManifest(directory, sessionId, {})!;
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));

    // The production order: the wiki intent is sealed first, into the unfinished job; the core manifest then refreshes that job.
    const wiki = sealWikiManifest(directory, sessionId, { captured: true })!;
    expect(wiki.jobId).toBe(first.jobId);
    expect(wiki.producers.wiki.state).toBe('sealed');
    const core = prepareCoreManifest(directory, sessionId, {})!;
    expect(core.jobId).toBe(first.jobId);
    expect(readSessionEndJob(directory, sessionId)?.jobId).toBe(first.jobId);
    expect(core.producers).toMatchObject({ core: { state: 'prepared' }, wiki: { state: 'sealed' } });
    expect(core.actions['wiki-capture']).toMatchObject({ status: 'pending', payload: { captured: true } });
  });

  it('a wiki capture the old worker still holds keeps its claim in the unfinished job after a resume', () => {
    const directory = tmp('resume-refresh-');
    const sessionId = 'resume-claimed-wiki-kept';
    const first = prepareCoreManifest(directory, sessionId, {})!;
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));
    expect(sealWikiManifest(directory, sessionId, { captured: true })).not.toBeNull();
    // The worker of the old job claims the capture, then the session resumes before it reports a result.
    const now = new Date().toISOString();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.owner = { nonce: 'worker-old', pid: 1, processStartIdentity: 'start-old', claimedAt: now, heartbeatAt: now, leaseExpiresAt: now, runDeadlineAt: now, leaseGeneration: 1, claimedFromRevision: job.revision };
      const capture = job.actions['wiki-capture'];
      capture.status = 'claimed';
      capture.attempts = 1;
      capture.claimantNonce = 'worker-old';
      capture.claimedAt = now;
      capture.runner = { attempt: 1, runnerNonce: 'runner-old', phase: 'started', deadlineAt: now };
    })).not.toBeNull();

    const core = prepareCoreManifest(directory, sessionId, {})!;
    expect(core.jobId).toBe(first.jobId);
    expect(core.producers.wiki.state).toBe('sealed');
    expect(core.owner?.nonce).toBe('worker-old');
    expect(core.actions['wiki-capture']).toMatchObject({ status: 'claimed', claimantNonce: 'worker-old', runner: { runnerNonce: 'runner-old' } });
  });

  it('a start written ahead of the clock does not make the job of the next end count as resumed again', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'resumed-future-s5970';
    const { jobId } = completeEnd(directory, sessionId);
    markSessionStarted(directory, sessionId, new Date(Date.now() + 60_000));

    const next = prepareCoreManifest(directory, sessionId, {})!;
    expect(next.jobId).not.toBe(jobId);
    expect(sessionStartedAfterJob(directory, sessionId, next)).toBe(false);
    expect(prepareCoreManifest(directory, sessionId, {})).toMatchObject({ jobId: next.jobId });
  });

  it('without a start in between, the next end reuses the unfinished job', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'unfinished-reused-s5970';
    const first = prepareCoreManifest(directory, sessionId, {})!;

    expect(prepareCoreManifest(directory, sessionId, {})).toMatchObject({ jobId: first.jobId });
    expect(sealWikiManifest(directory, sessionId)).toMatchObject({ jobId: first.jobId });
  });

  it('an end without a chain drops the pending chain of the unfinished job after a resume, so no old chain is left to run', () => {
    const directory = tmp('resume-chain-');
    const sessionId = 'resume-chain-dropped';
    const first = prepareCoreManifest(directory, sessionId, { chain: { intentId: 'i-old' } })!;
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));

    const second = prepareCoreManifest(directory, sessionId, {})!;
    expect(second.jobId).toBe(first.jobId);
    const spawn = second.actions['spawn-next'];
    expect(spawn).toMatchObject({ status: 'pending', payload: {} });
    expect(spawn.payload).not.toHaveProperty('chain');
    expect(spawn.idempotencyKey).toBe(digest(['spawn-next', sessionId, spawn.payload, first.jobId]));
  });

  it('a chain of the new end replaces the pending chain of the unfinished job, with the key of the new payload', () => {
    const directory = tmp('resume-chain-');
    const sessionId = 'resume-chain-replaced';
    const first = prepareCoreManifest(directory, sessionId, { chain: { intentId: 'i-old' } })!;
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));

    const second = prepareCoreManifest(directory, sessionId, { chain: { intentId: 'i-new' } })!;
    expect(second.jobId).toBe(first.jobId);
    const spawn = second.actions['spawn-next'];
    expect(spawn).toMatchObject({ status: 'pending', payload: { chain: { intentId: 'i-new' } } });
    expect(spawn.idempotencyKey).toBe(digest(['spawn-next', sessionId, spawn.payload, first.jobId]));
  });

  it('after a resume, an end-scoped action the resume skipped runs for the new end, while one that completed or expired for the earlier end stays', () => {
    const directory = tmp('resume-end-scoped-');
    const sessionId = 'resume-end-scoped';
    const first = prepareCoreManifest(directory, sessionId, {})!;
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      Object.assign(job.actions['spawn-next'], { status: 'expired', lastOutcomeCode: 'session-resumed' });
      Object.assign(job.actions.callback, { status: 'completed', completedAt: new Date().toISOString(), lastOutcomeCode: 'completed' });
      Object.assign(job.actions.notification, { status: 'expired', lastOutcomeCode: 'deadline-expired' });
    })).not.toBeNull();
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));

    const next = prepareCoreManifest(directory, sessionId, { initialTeamNames: ['new-team'] })!;
    expect(next.jobId).toBe(first.jobId);
    expect(next.actions['spawn-next']).toMatchObject({ status: 'pending', attempts: 0, payload: { initialTeamNames: ['new-team'] } });
    expect(next.actions.openclaw).toMatchObject({ status: 'pending', payload: { initialTeamNames: ['new-team'] } });
    expect(next.actions.callback).toMatchObject({ status: 'completed' });
    expect(next.actions.callback.payload).not.toHaveProperty('initialTeamNames');
    expect(next.actions.notification).toMatchObject({ status: 'expired', lastOutcomeCode: 'deadline-expired' });
  });

  it('a completed chain of the unfinished job stays completed after a resume, so the chain does not run again', () => {
    const directory = tmp('resume-chain-');
    const sessionId = 'resume-chain-completed';
    const first = prepareCoreManifest(directory, sessionId, { chain: { intentId: 'i-old' } })!;
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.actions['spawn-next'].status = 'completed';
      job.actions['spawn-next'].completedAt = new Date().toISOString();
    })).not.toBeNull();
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));

    const second = prepareCoreManifest(directory, sessionId, {})!;
    expect(second.jobId).toBe(first.jobId);
    expect(second.actions['spawn-next']).toMatchObject({ status: 'completed', payload: { chain: { intentId: 'i-old' } } });
  });

  it('after a resume, cleanup actions are pending again with the payload of the new end, and a claimed one keeps its claim', () => {
    const directory = tmp('resume-refresh-');
    const sessionId = 'resume-cleanup-refresh';
    const first = prepareCoreManifest(directory, sessionId, { initialTeamNames: ['old-team'] })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    const now = new Date().toISOString();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.owner = { nonce: 'worker-old', pid: 1, processStartIdentity: 'start-old', claimedAt: now, heartbeatAt: now, leaseExpiresAt: now, runDeadlineAt: now, leaseGeneration: 1, claimedFromRevision: job.revision };
      for (const name of ['foreground-cleanup', 'python-cleanup', 'reply-cleanup'] as const) {
        Object.assign(job.actions[name], { status: 'completed', attempts: 1, completedAt: now, lastOutcomeCode: 'completed' });
      }
      Object.assign(job.actions['team-cleanup'], { status: 'claimed', attempts: 1, claimantNonce: 'worker-old', claimedAt: now, runner: { attempt: 1, runnerNonce: 'runner-old', phase: 'started', deadlineAt: now } });
    })).not.toBeNull();
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));

    const next = prepareCoreManifest(directory, sessionId, { initialTeamNames: ['new-team'] })!;
    expect(next.jobId).toBe(first.jobId);
    const newPayload = { initialTeamNames: ['new-team'] };
    for (const name of ['foreground-cleanup', 'python-cleanup', 'reply-cleanup'] as const) {
      expect(next.actions[name]).toMatchObject({ status: 'pending', attempts: 0 });
      expect(next.actions[name].completedAt).toBeUndefined();
      expect(next.actions[name].payload).toEqual(newPayload);
      expect(next.actions[name].idempotencyKey).toBe(digest([name, sessionId, newPayload, first.jobId]));
    }
    expect(next.actions['team-cleanup']).toMatchObject({ status: 'claimed', attempts: 0, claimantNonce: 'worker-old', payload: newPayload, refreshed: true });
    expect(next.actions['team-cleanup'].runner).toMatchObject({ runnerNonce: 'runner-old' });
    expect(next.owner?.nonce).toBe('worker-old');
  });

  it('after a resume, the unfinished job is no longer resumed, stores the start, and a second end without a start changes nothing', () => {
    const directory = tmp('resume-refresh-');
    const sessionId = 'resume-idempotent-refresh';
    const first = prepareCoreManifest(directory, sessionId, {})!;
    const start = new Date(Date.parse(first.createdAt) + 1_000);
    markSessionStarted(directory, sessionId, start);

    const next = prepareCoreManifest(directory, sessionId, {})!;
    expect(next.sessionStartedAt).toBe(start.toISOString());
    expect(sessionStartedAfterJob(directory, sessionId, next)).toBe(false);
    expect(prepareCoreManifest(directory, sessionId, {})).toEqual(next);
  });

  it('a wiki-first unfinished job of a resumed session takes the core intent under the same id and stores the start', () => {
    const directory = tmp('resume-refresh-');
    const sessionId = 'resume-wiki-first-refresh';
    const first = sealWikiManifest(directory, sessionId, { captured: true })!;
    expect(first.producers.core.state).toBe('absent');
    const start = new Date(Date.parse(first.createdAt) + 1_000);
    markSessionStarted(directory, sessionId, start);

    const core = prepareCoreManifest(directory, sessionId, {})!;
    expect(core.jobId).toBe(first.jobId);
    expect(core.producers).toMatchObject({ core: { state: 'prepared' }, wiki: { state: 'sealed' } });
    expect(core.sessionStartedAt).toBe(start.toISOString());
    expect(sessionStartedAfterJob(directory, sessionId, core)).toBe(false);
  });

  it('a session whose first start was written ahead of the clock counts as resumed by an earlier start with the correct time', () => {
    const directory = tmp('resume-project-');
    const sessionId = 'resumed-ahead-first';
    markSessionStarted(directory, sessionId, new Date(Date.now() + 60_000));
    const first = completeEnd(directory, sessionId);
    // The resume carries the true clock, which is earlier than the start that was written ahead.
    markSessionStarted(directory, sessionId, new Date(Date.now() + 1_000));

    const next = prepareCoreManifest(directory, sessionId, {})!;
    expect(next.jobId).not.toBe(first.jobId);
    expect(next.phase).not.toBe('complete');
    expect(sessionStartedAfterJob(directory, sessionId, next)).toBe(false);
  });

  it('still: a job without the stored start follows the createdAt rule', () => {
    const directory = tmp('resume-project-');
    const sessionId = 'no-stored-start';
    const { jobId, createdAt } = completeEnd(directory, sessionId);
    expect(readSessionEndJob(directory, sessionId)).not.toHaveProperty('sessionStartedAt');

    markSessionStarted(directory, sessionId, new Date(Date.parse(createdAt) - 1_000));
    expect(prepareCoreManifest(directory, sessionId, {})).toMatchObject({ jobId, phase: 'complete' });
    markSessionStarted(directory, sessionId, new Date(Date.parse(createdAt) + 1_000));
    expect(prepareCoreManifest(directory, sessionId, {})!.jobId).not.toBe(jobId);
  });
});

describe('session-end manifest: earlier boot', () => {
  it('a job of an older build is from an earlier boot only when it was created before the boot time plus the 5 s tolerance', () => {
    const directory = tmp('boot-tolerance-');
    const sessionId = 'boot-tolerance';
    const { time } = currentBootIdentity();
    expect(prepareCoreManifest(directory, sessionId, {})).not.toBeNull();
    const createdAtSeconds = (seconds: number): void => {
      expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
        // A job of an older build has neither a boot field nor a stored start.
        delete job.boot;
        delete job.sessionStartedAt;
        job.createdAt = new Date((time + seconds) * 1000).toISOString();
      })).not.toBeNull();
    };

    createdAtSeconds(2);
    expect(isJobFromEarlierBoot(readSessionEndJob(directory, sessionId)!)).toBe(true);
    createdAtSeconds(9);
    expect(isJobFromEarlierBoot(readSessionEndJob(directory, sessionId)!)).toBe(false);
  });
});

describe('session-end manifest: refreshed claim', () => {
  /** worker-old claims team-cleanup (armed unless `phase` says otherwise); a resumed end then refreshes the job with the payload `newPayload`. */
  function refreshedClaim(directory: string, sessionId: string, { attempts = 1, phase = 'armed' }: { attempts?: number; phase?: 'armed' | 'reserved' } = {}): { jobId: string; newPayload: Record<string, unknown> } {
    const first = prepareCoreManifest(directory, sessionId, { initialTeamNames: ['old-team'] })!;
    expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
    expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
    const now = new Date().toISOString();
    expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
      job.owner = { nonce: 'worker-old', pid: 1, processStartIdentity: 'start-old', claimedAt: now, heartbeatAt: now, leaseExpiresAt: now, runDeadlineAt: now, leaseGeneration: 1, claimedFromRevision: job.revision };
      Object.assign(job.actions['team-cleanup'], { status: 'claimed', attempts, claimantNonce: 'worker-old', claimedAt: now, runner: { attempt: attempts, runnerNonce: 'runner-old', phase, deadlineAt: now } });
    })).not.toBeNull();
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));
    const newPayload = { initialTeamNames: ['new-team'] };
    expect(prepareCoreManifest(directory, sessionId, newPayload)).toMatchObject({ jobId: first.jobId });
    return { jobId: first.jobId, newPayload };
  }

  it('a claimed cleanup action of a refreshed job keeps its claim, marked refreshed, until its worker reports', () => {
    const directory = tmp('resume-claimed-refresh-');
    const sessionId = 'refreshed-claim-marked';
    refreshedClaim(directory, sessionId);

    expect(readSessionEndJob(directory, sessionId)!.actions['team-cleanup']).toMatchObject({ status: 'claimed', claimantNonce: 'worker-old', refreshed: true });
  });

  it('a refreshed claim goes back to pending with the new payload when its worker reports completed', () => {
    const directory = tmp('resume-claimed-refresh-');
    const sessionId = 'refreshed-claim-completed';
    const { jobId, newPayload } = refreshedClaim(directory, sessionId);

    const job = finishSessionEndAction(directory, sessionId, 'worker-old', 'team-cleanup', 'runner-old', true, 'completed');
    expect(job).not.toBeNull();
    expect(job!.phase).not.toBe('complete');
    const action = job!.actions['team-cleanup'];
    expect(action).toMatchObject({ status: 'pending', attempts: 0, payload: newPayload, idempotencyKey: digest(['team-cleanup', sessionId, newPayload, jobId]) });
    for (const key of ['claimantNonce', 'claimedAt', 'runner', 'lastOutcomeCode', 'completedAt', 'refreshed'] as const) expect(action[key]).toBeUndefined();
  });

  it('a refreshed claim goes back to pending with the new payload when its worker reports a failure', () => {
    const directory = tmp('resume-claimed-refresh-');
    const sessionId = 'refreshed-claim-failed';
    const { jobId, newPayload } = refreshedClaim(directory, sessionId);

    const job = finishSessionEndAction(directory, sessionId, 'worker-old', 'team-cleanup', 'runner-old', false, 'team-cleanup-incomplete:old-team');
    const action = job!.actions['team-cleanup'];
    expect(action).toMatchObject({ status: 'pending', attempts: 0, payload: newPayload, idempotencyKey: digest(['team-cleanup', sessionId, newPayload, jobId]) });
    expect(action.lastOutcomeCode).toBeUndefined();
    expect(action.refreshed).toBeUndefined();
  });

  it('a payload write by the worker of a refreshed claim is refused, and the payload of the new end stays', () => {
    const directory = tmp('resume-claimed-refresh-');
    const sessionId = 'refreshed-claim-late-write';
    const { jobId, newPayload } = refreshedClaim(directory, sessionId);

    const late = updateSessionEndActionPayload(directory, sessionId, { jobId, actionName: 'team-cleanup', attempt: 1, ownerNonce: 'worker-old', runnerNonce: 'runner-old' }, ['team-cleanup'], { initialTeamNames: ['old-team'] });

    expect(late).toBeNull();
    expect(readSessionEndJob(directory, sessionId)!.actions['team-cleanup']).toMatchObject({ status: 'claimed', payload: newPayload });
  });

  it('an action claimed again after its worker died has no refreshed flag and completes with the new payload', () => {
    const directory = tmp('resume-claimed-refresh-');
    const sessionId = 'refreshed-claim-reclaimed';
    const { newPayload } = refreshedClaim(directory, sessionId);
    // worker-old is gone: its lease and its runner deadline have passed, and it is reaped as dead.
    expect(reapStaleSessionEndOwner(directory, sessionId, 'worker-old', 1, 'dead')).toMatchObject({ owner: null });

    expect(claimSessionEndJob(directory, sessionId, 'worker-new', 'start-new', Date.now() + 5_000)).toMatchObject({ owner: { nonce: 'worker-new' } });
    const claimed = claimSessionEndAction(directory, sessionId, 'worker-new', 'team-cleanup', Date.now() + 5_000)!;
    const runnerNonce = claimed.actions['team-cleanup'].runner!.runnerNonce;
    expect(claimed.actions['team-cleanup']).toMatchObject({ status: 'claimed', claimantNonce: 'worker-new' });
    expect(claimed.actions['team-cleanup'].refreshed).toBeUndefined();
    expect(markSessionEndActionRunner(directory, sessionId, 'worker-new', 'team-cleanup', runnerNonce, 'started')).not.toBeNull();
    expect(markSessionEndActionRunner(directory, sessionId, 'worker-new', 'team-cleanup', runnerNonce, 'armed')).not.toBeNull();

    const done = finishSessionEndAction(directory, sessionId, 'worker-new', 'team-cleanup', runnerNonce, true, 'completed');
    expect(done!.actions['team-cleanup']).toMatchObject({ status: 'completed', payload: newPayload, lastOutcomeCode: 'completed' });
  });

  it('a cleanup claimed for the third time and refreshed gets its attempts back when its worker dies, so the next claim works with attempt 1', () => {
    const directory = tmp('resume-claimed-refresh-');
    const sessionId = 'refreshed-claim-third-attempt';
    refreshedClaim(directory, sessionId, { attempts: 3 });
    expect(reapStaleSessionEndOwner(directory, sessionId, 'worker-old', 1, 'dead')).toMatchObject({ owner: null });
    expect(readSessionEndJob(directory, sessionId)!.actions['team-cleanup']).toMatchObject({ status: 'retryable', attempts: 0 });

    expect(claimSessionEndJob(directory, sessionId, 'worker-new', 'start-new', Date.now() + 5_000)).toMatchObject({ owner: { nonce: 'worker-new' } });
    expect(claimSessionEndAction(directory, sessionId, 'worker-new', 'team-cleanup', Date.now() + 5_000)!.actions['team-cleanup']).toMatchObject({ status: 'claimed', attempts: 1, claimantNonce: 'worker-new' });
  });

  it('releasing a reserved claim of a refreshed cleanup never takes its attempts below zero, and the next claim works with attempt 1', () => {
    const directory = tmp('resume-claimed-refresh-');
    const sessionId = 'refreshed-claim-released';
    refreshedClaim(directory, sessionId, { attempts: 3, phase: 'reserved' });
    expect(releaseSessionEndJob(directory, sessionId, 'worker-old', 1)).toMatchObject({ owner: null });
    expect(readSessionEndJob(directory, sessionId)!.actions['team-cleanup']).toMatchObject({ status: 'pending', attempts: 0 });

    expect(claimSessionEndJob(directory, sessionId, 'worker-new', 'start-new', Date.now() + 5_000)).toMatchObject({ owner: { nonce: 'worker-new' } });
    expect(claimSessionEndAction(directory, sessionId, 'worker-new', 'team-cleanup', Date.now() + 5_000)!.actions['team-cleanup']).toMatchObject({ status: 'claimed', attempts: 1 });
  });
});

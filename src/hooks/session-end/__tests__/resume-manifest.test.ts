import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  claimSessionEndDiscoveryTickets,
  mutateSessionEndJob,
  prepareCoreManifest,
  readSessionEndJob,
  sealCoreManifest,
  sealWikiManifest,
  sessionEndJobPath,
  sessionStartedAfterJob,
} from '../cleanup-manifest.js';

const roots: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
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

  it('an unfinished job plus a later start gives the next core manifest a new job', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'resumed-unfinished-s5970';
    const first = prepareCoreManifest(directory, sessionId, {})!;
    // The job never completed, yet a start after its creation is a resume: its end is over.
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));

    const second = prepareCoreManifest(directory, sessionId, {});
    expect(second).not.toBeNull();
    expect(second!.jobId).not.toBe(first.jobId);
    expect(second!.phase).not.toBe('complete');
    expect(second!.producers.core.state).toBe('prepared');
  });

  it('a wiki intent sealed after a resume and the core manifest after it share one new job', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'resumed-unfinished-wiki-s5970';
    const first = prepareCoreManifest(directory, sessionId, {})!;
    markSessionStarted(directory, sessionId, new Date(Date.parse(first.createdAt) + 1_000));

    // The production order: the wiki intent is sealed first; it starts the new job, and the core manifest merges into it.
    const wiki = sealWikiManifest(directory, sessionId, { captured: true })!;
    expect(wiki.jobId).not.toBe(first.jobId);
    const core = prepareCoreManifest(directory, sessionId, {})!;
    expect(core.jobId).toBe(wiki.jobId);
    expect(core.producers).toMatchObject({ core: { state: 'prepared' }, wiki: { state: 'sealed' } });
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
});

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
} from '../cleanup-manifest.js';

const roots: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** Writes the SessionStart marker that session-start.mjs writes on every start: <root>/state/sessions/<id>/session-started.json. */
function markSessionStarted(directory: string, sessionId: string, startedAt: Date): void {
  const root = dirname(dirname(dirname(sessionEndJobPath(directory, sessionId))));
  const dir = join(root, 'state', 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session-started.json'), JSON.stringify({ session_id: sessionId, started_at: startedAt.toISOString() }));
}

/** Prepares, seals and completes one end of a session, as the foreground and the worker do. */
function completeEnd(directory: string, sessionId: string): { jobId: string; completedAt: string } {
  const first = prepareCoreManifest(directory, sessionId, {})!;
  expect(sealCoreManifest(directory, sessionId)).not.toBeNull();
  expect(sealWikiManifest(directory, sessionId)).not.toBeNull();
  expect(mutateSessionEndJob(directory, sessionId, readSessionEndJob(directory, sessionId)!.revision, (job) => {
    job.phase = 'complete';
    job.owner = null;
  })).not.toBeNull();
  return { jobId: first.jobId, completedAt: readSessionEndJob(directory, sessionId)!.updatedAt };
}

beforeEach(() => {
  vi.stubEnv('OMC_STATE_DIR', tmp('s5970-state-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('session-end manifest: repeated end', () => {
  it('a repeated end of a completed session reuses the completed manifest instead of a new job', () => {
    const directory = tmp('s5970-project-');
    const sessionId = 'repeated-end-s5970';
    const { jobId, completedAt } = completeEnd(directory, sessionId);
    // A SessionStart from before the completion is not a resume.
    markSessionStarted(directory, sessionId, new Date(Date.parse(completedAt) - 1_000));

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
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claimSessionEndDiscoveryTickets,
  mutateSessionEndJob,
  prepareCoreManifest,
  readSessionEndJob,
  sealCoreManifest,
  sealWikiManifest,
} from '../cleanup-manifest.js';

const roots: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv('OMC_STATE_DIR', tmp('s5970-state-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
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

    // Resume with the same id, then a second end prepares the manifest again.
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

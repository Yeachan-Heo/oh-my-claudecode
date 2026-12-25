import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  mutateSessionEndJob,
  prepareCoreManifest,
  readSessionEndJob,
  sessionEndJobsDirectory,
  sealCoreManifest,
  sealWikiManifest,
} from '../../hooks/session-end/cleanup-manifest.js';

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
  it('[D05392, D196-N1] a session resumed with the same id and ended again gets a live cleanup manifest, not the completed one', () => {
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

    // SessionStart of the resumed session records a start after the job was created; the new end starts a new round only with it.
    const startedDir = join(sessionEndJobsDirectory(directory), '..', 'sessions', sessionId);
    mkdirSync(startedDir, { recursive: true });
    writeFileSync(join(startedDir, 'session-started.json'), JSON.stringify({
      started_at: new Date(Date.parse(first.createdAt) + 1_000).toISOString(),
    }));

    // Resume with the same id, then a second end prepares the manifest again.
    const second = prepareCoreManifest(directory, sessionId, { transcriptPath: '/tmp/s5970-transcript' });

    expect(second).not.toBeNull();
    expect(second!.phase).not.toBe('complete');
  });
});

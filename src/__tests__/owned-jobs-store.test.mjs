/* global process */
/**
 * The owned-jobs record of a subagent (OMC_BG_JOBS_GATE=1) keeps a bounded, masked prefix of each command and a hash of the whole command.
 * The full command, with any token in it, never reaches the state file.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OWNED_JOBS_DIR, readOwnedJobs, recordOwnedJob } from '../../scripts/lib/owned-jobs.mjs';

const SESSION = 'sess-owned-store';
const AGENT = 'ag-owned-1';

describe('owned-jobs record', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'owned-jobs-store-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps a bounded, masked description and no token in the state file', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const command = `API_TOKEN=${token} npm run watch ${'x'.repeat(5000)}`;

    expect(recordOwnedJob(root, SESSION, AGENT, { id: 't1', type: 'shell', description: command })).toBe(true);

    const file = join(root, 'state', 'sessions', SESSION, OWNED_JOBS_DIR, `${AGENT}.json`);
    expect(readFileSync(file, 'utf8')).not.toContain(token);
    const [job] = readOwnedJobs(root, SESSION, AGENT);
    expect(job.description.length).toBeLessThanOrEqual(500);
    expect(job.description).not.toContain(token);
  });
});

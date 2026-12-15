import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeModeState } from '../../lib/mode-state-io.js';
import { getOmcRoot, resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import {
  getCompactionQueueDepth,
  isCompactionInProgress,
  processPreCompact,
  type PreCompactInput,
} from '../pre-compact/index.js';
import { findLatestCheckpointForRestore, restorePreCompactCheckpoint } from '../pre-compact/restore.js';

function makePreCompactInput(project: string, sessionId: string): PreCompactInput {
  return {
    session_id: sessionId,
    transcript_path: join(project, 'transcript.jsonl'),
    cwd: project,
    permission_mode: 'default',
    hook_event_name: 'PreCompact',
    trigger: 'auto',
  };
}

describe('PreCompact session modes', () => {
  let project: string;

  beforeEach(() => {
    vi.stubEnv('OMC_STATE_DIR', undefined);
    project = mkdtempSync(join(homedir(), 'precompact-session-modes-'));
    execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
  });

  afterEach(() => {
    try {
      rmSync(project, { recursive: true, force: true, maxRetries: 5 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('writes a waiting session checkpoint after the in-flight session fails', async () => {
    const sessionId = 'waiting-session';
    const failing = processPreCompact(makePreCompactInput(project, 'invalid session'));
    const waiting = processPreCompact(makePreCompactInput(project, sessionId));
    const inProgress = isCompactionInProgress(project);
    const queueDepth = getCompactionQueueDepth(project);
    const [failed, recovered] = await Promise.allSettled([failing, waiting]);

    expect(inProgress).toBe(true);
    expect(queueDepth).toBe(1);
    expect(failed).toMatchObject({
      status: 'rejected',
      reason: { message: expect.stringMatching(/^Invalid session ID:/) },
    });
    expect(recovered).toMatchObject({ status: 'fulfilled', value: { continue: true } });
    expect(findLatestCheckpointForRestore(project, sessionId)).toMatchObject({
      ok: true,
      checkpoint: { session_id: sessionId },
    });
    expect(isCompactionInProgress(project)).toBe(false);
    expect(getCompactionQueueDepth(project)).toBe(0);
  });

  it('checkpoints without a background-jobs section and creates no job database', async () => {
    const sessionId = 'no-jobs-session';

    await processPreCompact(makePreCompactInput(project, sessionId));

    expect(findLatestCheckpointForRestore(project, sessionId)).toMatchObject({
      ok: true,
      checkpoint: { session_id: sessionId },
    });
    expect(findLatestCheckpointForRestore(project, sessionId)).not.toHaveProperty('checkpoint.background_jobs');
    expect(existsSync(join(getOmcRoot(project), 'state', 'jobs.db'))).toBe(false);
  });

  it('checkpoints and restores the Autopilot current_phase field', async () => {
    const sessionId = 'phase-session';
    expect(writeModeState('autopilot', {
      active: true,
      current_phase: 'validation',
      originalIdea: 'Resume verification',
    }, project, sessionId)).toBe(true);
    const statePath = resolveSessionStatePaths('autopilot', sessionId, project).sessionScoped;
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).not.toHaveProperty('phase');

    await processPreCompact(makePreCompactInput(project, sessionId));

    expect(findLatestCheckpointForRestore(project, sessionId)).toMatchObject({
      ok: true,
      checkpoint: {
        active_modes: { autopilot: { phase: 'validation', originalIdea: 'Resume verification' } },
      },
    });
    expect(restorePreCompactCheckpoint(project, sessionId)).toMatchObject({
      marker_status: 'written',
      text: expect.stringContaining('- autopilot (phase validation)'),
    });
  });
});

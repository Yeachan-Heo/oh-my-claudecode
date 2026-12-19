import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeModeState } from '../../lib/mode-state-io.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { processPreCompact, type PreCompactInput } from '../pre-compact/index.js';
import { findLatestCheckpointForRestore, restorePreCompactCheckpoint } from '../pre-compact/restore.js';
// @ts-expect-error SessionStart helper is a JS module loaded directly by the tests.
import { preparePreCompactCheckpointRestore } from '../../../scripts/lib/precompact-restore.mjs';
import * as contextTextWriters from '../../../scripts/lib/context-text-sanitize.mjs';

// Counts each load of the ultragoal module (see the last test).
const artifactsLoads = vi.hoisted(() => vi.fn());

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

// An ultragoal plan with two stories; G002 is the story in progress (the plan's activeGoalId).
function writeUltragoalPlan(project: string): void {
  const planDir = join(getOmcRoot(project), 'ultragoal');
  mkdirSync(planDir, { recursive: true });
  writeFileSync(join(planDir, 'goals.json'), JSON.stringify({
    version: 1,
    briefPath: '.omc/ultragoal/brief.md',
    goalsPath: '.omc/ultragoal/goals.json',
    ledgerPath: '.omc/ultragoal/ledger.jsonl',
    claudeGoalMode: 'aggregate',
    activeGoalId: 'G002-second',
    goals: [
      { id: 'G001-first', title: 'First', objective: 'First story.', status: 'complete', attempt: 1 },
      { id: 'G002-second', title: 'Second', objective: 'Second story.', status: 'in_progress', attempt: 1 },
    ],
  }, null, 2));
}

describe('PreCompact workflow modes (ultragoal and ralplan)', () => {
  let project: string;

  beforeEach(() => {
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_PRECOMPACT_MODES', '1');
    project = mkdtempSync(join(homedir(), 'precompact-workflow-modes-'));
    execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
  });

  afterEach(() => {
    try {
      rmSync(project, { recursive: true, force: true, maxRetries: 5 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('checkpoints the active ultragoal story and plan artifact, and restores them after compaction', async () => {
    const sessionId = 'ultragoal-session';
    writeUltragoalPlan(project);
    expect(writeModeState('ultragoal', { active: true, session_id: sessionId }, project, sessionId)).toBe(true);

    await processPreCompact(makePreCompactInput(project, sessionId));

    expect(findLatestCheckpointForRestore(project, sessionId)).toMatchObject({
      ok: true,
      checkpoint: {
        active_modes: {
          ultragoal: { story: 'G002-second', artifact: '.omc/ultragoal/goals.json', cycle: 0 },
        },
      },
    });
    const restored = restorePreCompactCheckpoint(project, sessionId);
    expect(restored).toMatchObject({ marker_status: 'written' });
    expect(restored?.text).toContain('G002-second');
    expect(restored?.text).toContain('.omc/ultragoal/goals.json');
  });

  it('restores the ultragoal story and plan artifact through the SessionStart helper, with and without the cleaning writers', async () => {
    const sessionId = 'ultragoal-session-start';
    writeUltragoalPlan(project);
    expect(writeModeState('ultragoal', { active: true, session_id: sessionId }, project, sessionId)).toBe(true);
    await processPreCompact(makePreCompactInput(project, sessionId));

    const omcRoot = getOmcRoot(project);
    const line = '- ultragoal (cycle 0) story G002-second artifact .omc/ultragoal/goals.json';
    expect(preparePreCompactCheckpointRestore(omcRoot, sessionId, contextTextWriters).text).toContain(`${line}\n`);
    expect(preparePreCompactCheckpointRestore(omcRoot, sessionId).text).toContain(`${line}\n`);
  });

  it('does not checkpoint the ultragoal plan for a session that did not start the ultragoal', async () => {
    writeUltragoalPlan(project);
    expect(writeModeState('ultragoal', { active: true, session_id: 'ultragoal-owner' }, project, 'ultragoal-owner')).toBe(true);

    await processPreCompact(makePreCompactInput(project, 'unrelated-session'));

    const found = findLatestCheckpointForRestore(project, 'unrelated-session');
    if (!found.ok) throw new Error(`no checkpoint: ${found.reason}`);
    // Exact equality: toMatchObject({}) would also pass with an ultragoal entry present.
    expect(found.checkpoint.active_modes).toEqual({});
  });

  it('checkpoints and restores the ralplan phase', async () => {
    const sessionId = 'ralplan-intent-session';
    expect(writeModeState('ralplan', {
      active: true,
      current_phase: 'intent',
      session_id: sessionId,
    }, project, sessionId)).toBe(true);

    await processPreCompact(makePreCompactInput(project, sessionId));

    expect(findLatestCheckpointForRestore(project, sessionId)).toMatchObject({
      ok: true,
      checkpoint: { active_modes: { ralplan: { phase: 'intent' } } },
    });
    expect(restorePreCompactCheckpoint(project, sessionId)).toMatchObject({
      marker_status: 'written',
      text: expect.stringContaining('- ralplan (phase intent)'),
    });
  });

  it('writes an empty mode set when no mode is active', async () => {
    const sessionId = 'no-mode-session';

    await processPreCompact(makePreCompactInput(project, sessionId));

    expect(findLatestCheckpointForRestore(project, sessionId)).toMatchObject({
      ok: true,
      checkpoint: { active_modes: {} },
    });
  });

  it('checkpoints the stop-block count of the ultragoal state as its cycle, and restores it', async () => {
    const sessionId = 'ultragoal-cycle-session';
    writeUltragoalPlan(project);
    expect(writeModeState('ultragoal', { active: true, session_id: sessionId, stopProgress: { blocks: 3 } }, project, sessionId)).toBe(true);

    await processPreCompact(makePreCompactInput(project, sessionId));

    expect(findLatestCheckpointForRestore(project, sessionId)).toMatchObject({
      ok: true,
      checkpoint: { active_modes: { ultragoal: { cycle: 3, story: 'G002-second' } } },
    });
    expect(restorePreCompactCheckpoint(project, sessionId)?.text).toContain('- ultragoal (cycle 3) story G002-second');
  });

  it('checkpoints neither the ralplan phase nor the ultragoal story unless OMC_PRECOMPACT_MODES=1', async () => {
    vi.stubEnv('OMC_PRECOMPACT_MODES', undefined);
    const sessionId = 'modes-off-session';
    writeUltragoalPlan(project);
    expect(writeModeState('ultragoal', { active: true, session_id: sessionId }, project, sessionId)).toBe(true);
    expect(writeModeState('ralplan', { active: true, current_phase: 'intent', session_id: sessionId }, project, sessionId)).toBe(true);

    await processPreCompact(makePreCompactInput(project, sessionId));

    const found = findLatestCheckpointForRestore(project, sessionId);
    if (!found.ok) throw new Error(`no checkpoint: ${found.reason}`);
    expect(found.checkpoint.active_modes).toEqual({});
    expect(restorePreCompactCheckpoint(project, sessionId)?.text ?? '').not.toContain('ultragoal');
  });

  it('does not load the ultragoal module on a PreCompact with OMC_PRECOMPACT_MODES unset', async () => {
    vi.stubEnv('OMC_PRECOMPACT_MODES', undefined);
    artifactsLoads.mockClear();
    // A fresh copy of the hook module, and a counting mock of the ultragoal module for this import only: a static import of
    // the ultragoal module in the hook runs the counting factory when the hook is imported, so the count shows it.
    vi.resetModules();
    vi.doMock('../../ultragoal/artifacts.js', async (importOriginal) => {
      artifactsLoads();
      return importOriginal();
    });
    try {
      const hook = await import('../pre-compact/index.js');
      await hook.processPreCompact(makePreCompactInput(project, 'lazy-load-session'));
      expect(artifactsLoads).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../../ultragoal/artifacts.js');
    }
  });
});

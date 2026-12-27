import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildClaudeGoalInstruction,
  createUltragoalPlan,
  planPathFromCwd,
  recordSessionPlanId,
  startNextUltragoal,
  ultragoalGoalsPath,
  ultragoalLedgerPath,
} from '../artifacts.js';
import { currentHorizon } from '../../../scripts/lib/quota-horizon.mjs';
import { readModeState, writeModeState } from '../../lib/mode-state-io.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

describe('ultragoal plan paths shown from a git subdirectory', () => {
  let repo: string;
  let subdir: string;
  let stateDir: string | undefined;

  beforeEach(async () => {
    repo = await realpath(await mkdtemp(join(tmpdir(), 'omc-ultragoal-subdir-')));
    subdir = join(repo, 'src', 'feature');
    await mkdir(subdir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
    clearWorktreeCache();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    delete process.env.OMC_STATE_DIR;
    delete process.env.OMC_SESSION_ID;
    clearWorktreeCache();
    await rm(repo, { recursive: true, force: true });
    if (stateDir) await rm(stateDir, { recursive: true, force: true });
    stateDir = undefined;
  });

  it('accepts from a git subdirectory the quota basis computed at the git root', async () => {
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 's1');
    await createUltragoalPlan(repo, { brief: '- Build the CLI\n- Add tests' });
    const sessionDir = join(repo, '.omc', 'state', 'sessions', 's1');
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(sessionDir, 'hud-stdin-cache.json'), JSON.stringify({
      session_id: 's1',
      rate_limits: { five_hour: { used_percentage: 78, resets_at: Math.floor(Date.now() / 1000) + 42 * 60 }, seven_day: { used_percentage: 30 } },
    }));
    const basis = currentHorizon({ omcRoot: join(repo, '.omc'), sessionId: 's1' })?.basis;
    expect(basis).toMatch(/^[0-9a-f]{12}$/);

    const started = await startNextUltragoal(subdir, { basis });

    expect(started.goal?.status).toBe('in_progress');
  });

  it('names the plan file relative to cwd, unchanged at the git root', async () => {
    await createUltragoalPlan(repo, { brief: '- Build the CLI\n- Add tests', now: new Date('2026-05-04T10:00:00Z') });
    const started = await startNextUltragoal(repo);
    const goal = started.goal!;

    expect(buildClaudeGoalInstruction(goal, started.plan, repo)).toContain('Plan: .omc/ultragoal/goals.json');
    expect(buildClaudeGoalInstruction(goal, started.plan, subdir)).toContain('Plan: ../../.omc/ultragoal/goals.json');
    expect(buildClaudeGoalInstruction(goal, started.plan, subdir)).toContain('Ledger: ../../.omc/ultragoal/ledger.jsonl');
  });

  it('names the brief, goals and ledger of a multi-plan relative to cwd', async () => {
    await createUltragoalPlan(repo, { brief: '- Build the CLI\n- Add tests', planId: 'feature-a' });

    expect(planPathFromCwd(repo, 'feature-a', 'brief')).toBe('.omc/ultragoal/plans/feature-a/brief.md');
    expect(planPathFromCwd(subdir, 'feature-a', 'brief')).toBe('../../.omc/ultragoal/plans/feature-a/brief.md');
    expect(planPathFromCwd(subdir, 'feature-a', 'goals')).toBe('../../.omc/ultragoal/plans/feature-a/goals.json');
    expect(planPathFromCwd(subdir, 'feature-a', 'ledger')).toBe('../../.omc/ultragoal/plans/feature-a/ledger.jsonl');
  });

  it('records the plan of a multi-plan when the command runs from a git subdirectory', async () => {
    const sessionId = 'ultragoal-subdir-plan-id';
    await createUltragoalPlan(repo, { brief: '- Build the CLI\n- Add tests', planId: 'feature-a' });
    writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing' }, repo, sessionId);

    process.env.OMC_SESSION_ID = sessionId;
    recordSessionPlanId(subdir, 'feature-a');

    expect(readModeState('ultragoal', subdir, sessionId)).toMatchObject({ plan_id: 'feature-a' });
  });

  it('points at the real plan files when the state lives under OMC_STATE_DIR', async () => {
    stateDir = await realpath(await mkdtemp(join(tmpdir(), 'omc-ultragoal-state-dir-')));
    process.env.OMC_STATE_DIR = stateDir;
    clearWorktreeCache();
    await createUltragoalPlan(repo, { brief: '- Build the CLI\n- Add tests' });

    const goals = resolve(subdir, planPathFromCwd(subdir, undefined, 'goals'));
    const ledger = resolve(subdir, planPathFromCwd(subdir, undefined, 'ledger'));
    expect(goals).toBe(ultragoalGoalsPath(repo));
    expect(ledger).toBe(ultragoalLedgerPath(repo));
    expect(existsSync(goals)).toBe(true);
    expect(existsSync(ledger)).toBe(true);
  });
});

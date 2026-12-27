import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { checkPersistentModes } from '../index.js';

const SWITCH = 'OMC_STOP_GATE_INACTIVE_FALLTHROUGH';

function makeTempProject(): string {
  const tempDir = mkdtempSync(join(tmpdir(), 'inactive-fallthrough-'));
  execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
  return tempDir;
}

function writeSessionState(tempDir: string, sessionId: string, fileName: string, state: Record<string, unknown>): void {
  const stateDir = join(tempDir, '.omc', 'state', 'sessions', sessionId);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, fileName), JSON.stringify({ session_id: sessionId, ...state }, null, 2));
}

function writeTeamPipelineState(tempDir: string, sessionId: string, phase: string): void {
  writeSessionState(tempDir, sessionId, 'team-state.json', {
    schema_version: 1,
    mode: 'team',
    active: true,
    project_path: tempDir,
    phase,
    phase_history: [{ phase, entered_at: new Date().toISOString() }],
    iteration: 1,
    max_iterations: 25,
    artifacts: { plan_path: null, prd_path: null, verify_report_path: null },
    execution: { workers_total: 2, workers_active: 0, tasks_total: 5, tasks_completed: 5, tasks_failed: 0 },
    fix_loop: { attempt: 0, max_attempts: 3, last_failure_reason: null },
    cancel: { requested: false, requested_at: null, preserve_for_resume: false },
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    completed_at: null,
  });
}

function writeLiveSkill(tempDir: string, sessionId: string, skill: string): void {
  const now = new Date().toISOString();
  const state = { active: true, skill_name: skill, session_id: sessionId, started_at: now, last_checked_at: now };
  writeSessionState(tempDir, sessionId, 'skill-active-state.json', state);
  mkdirSync(join(tempDir, '.omc', 'state'), { recursive: true });
  writeFileSync(join(tempDir, '.omc', 'state', 'skill-active-state.json'), JSON.stringify(state, null, 2));
}

function writeExpiredAutoresearch(tempDir: string, sessionId: string): void {
  const now = Date.now();
  writeSessionState(tempDir, sessionId, 'autoresearch-state.json', {
    active: true,
    mission_slug: 'expired',
    current_phase: 'executing',
    started_at: new Date(now - 2 * 60 * 1000).toISOString(),
    deadline_at: new Date(now - 60 * 1000).toISOString(),
    updated_at: new Date(now).toISOString(),
  });
}

describe('inactive modes fall through to lower-priority modes behind OMC_STOP_GATE_INACTIVE_FALLTHROUGH', () => {
  let originalSwitch: string | undefined;

  afterEach(() => {
    if (originalSwitch === undefined) {
      delete process.env[SWITCH];
    } else {
      process.env[SWITCH] = originalSwitch;
    }
  });

  it('lets a live skill block after a team in a terminal phase', async () => {
    originalSwitch = process.env[SWITCH];
    process.env[SWITCH] = '1';
    const sessionId = 'inactive-team-terminal-skill';
    const tempDir = makeTempProject();

    try {
      writeTeamPipelineState(tempDir, sessionId, 'completed');
      writeLiveSkill(tempDir, sessionId, 'tdd');

      const result = await checkPersistentModes(sessionId, tempDir);
      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('skill-active');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps the terminal team result ahead of the skill with the switch unset, as on dev', async () => {
    originalSwitch = process.env[SWITCH];
    delete process.env[SWITCH];
    const sessionId = 'inactive-team-terminal-skill-unset';
    const tempDir = makeTempProject();

    try {
      writeTeamPipelineState(tempDir, sessionId, 'completed');
      writeLiveSkill(tempDir, sessionId, 'tdd');

      const result = await checkPersistentModes(sessionId, tempDir);
      expect(result.shouldBlock).toBe(false);
      expect(result.mode).toBe('team');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('lets an active team block after an expired autoresearch run with the switch set', async () => {
    originalSwitch = process.env[SWITCH];
    process.env[SWITCH] = '1';
    const sessionId = 'inactive-expired-autoresearch-team';
    const tempDir = makeTempProject();

    try {
      writeExpiredAutoresearch(tempDir, sessionId);
      writeTeamPipelineState(tempDir, sessionId, 'team-exec');

      const result = await checkPersistentModes(sessionId, tempDir);
      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('team');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

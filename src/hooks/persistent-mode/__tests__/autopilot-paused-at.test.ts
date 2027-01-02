import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { checkPersistentModes } from '../index.js';
import type { StopContext } from '../../todo-continuation/index.js';

// The autopilot skill writes paused_at before a pause; a parseable string pauses the run. The Stop
// hook's checkAutopilot must release it without blocking and without writing state, as the scripts do.
describe('autopilot paused_at in checkAutopilot', () => {
  it('a parseable paused_at releases without blocking and leaves the state untouched', async () => {
    const { initAutopilot, readAutopilotState, writeAutopilotState } = await import('../../autopilot/state.js');
    const { checkAutopilot } = await import('../../autopilot/enforcement.js');
    const tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'autopilot-paused-at-')));
    const sessionId = 'session-paused-at';
    try {
      execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
      expect(initAutopilot(tempDir, 'Build the parser', sessionId)).not.toBeNull();
      const state = readAutopilotState(tempDir, sessionId)!;
      expect(writeAutopilotState(tempDir, { ...state, paused_at: new Date().toISOString() }, sessionId)).toBe(true);
      const before = JSON.stringify(readAutopilotState(tempDir, sessionId));

      const result = await checkAutopilot(sessionId, tempDir);

      expect(result).toBeNull();
      expect(JSON.stringify(readAutopilotState(tempDir, sessionId))).toBe(before);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('paused_at null still blocks', async () => {
    const { initAutopilot, readAutopilotState, writeAutopilotState } = await import('../../autopilot/state.js');
    const { checkAutopilot } = await import('../../autopilot/enforcement.js');
    const tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'autopilot-paused-at-null-')));
    const sessionId = 'session-paused-at-null';
    try {
      execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
      expect(initAutopilot(tempDir, 'Build the parser', sessionId)).not.toBeNull();
      const state = readAutopilotState(tempDir, sessionId)!;
      expect(writeAutopilotState(tempDir, { ...state, paused_at: null }, sessionId)).toBe(true);

      const result = await checkAutopilot(sessionId, tempDir);

      expect(result?.shouldBlock).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

/** A git project for one Stop hook run, with its real path so the state directory resolves the same way. */
function makeProject(): string {
  const tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'autopilot-paused-hook-')));
  execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
  return tempDir;
}

/** Initializes an autopilot run in the session and sets its paused_at (null resumes it). */
async function writeAutopilotRun(tempDir: string, sessionId: string, pausedAt: string | null): Promise<void> {
  const { initAutopilot, readAutopilotState, writeAutopilotState } = await import('../../autopilot/state.js');
  expect(initAutopilot(tempDir, 'Build the parser', sessionId)).not.toBeNull();
  const state = readAutopilotState(tempDir, sessionId)!;
  expect(writeAutopilotState(tempDir, { ...state, paused_at: pausedAt }, sessionId)).toBe(true);
}

/** Writes an active Ralph loop in the session. */
function writeActiveRalph(tempDir: string, sessionId: string, startedAt: string = new Date().toISOString()): void {
  const now = new Date().toISOString();
  const stateDir = join(tempDir, '.omc', 'state', 'sessions', sessionId);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, 'ralph-state.json'),
    JSON.stringify({
      active: true,
      iteration: 1,
      max_iterations: 10,
      started_at: startedAt,
      last_checked_at: now,
      prompt: 'Build the parser',
      session_id: sessionId,
      project_path: tempDir,
    }, null, 2),
  );
}

/** The workflow ledger of an autopilot run that leads a Ralph loop: ralph is a child of autopilot, both are live. */
function writeChainLedger(tempDir: string, sessionId: string): void {
  const slot = (skillName: string, startedAgoMs: number, parentSkill?: string) => ({
    skill_name: skillName,
    started_at: new Date(Date.now() - startedAgoMs).toISOString(),
    completed_at: null,
    session_id: sessionId,
    mode_state_path: `${skillName}-state.json`,
    initialized_mode: skillName,
    initialized_state_path: join(tempDir, '.omc', 'state', 'skill-active-state.json'),
    initialized_session_state_path: join(tempDir, '.omc', 'state', 'sessions', sessionId, 'skill-active-state.json'),
    ...(parentSkill ? { parent_skill: parentSkill } : {}),
  });
  const payload = JSON.stringify({
    version: 2,
    active_skills: {
      autopilot: slot('autopilot', 60_000),
      ralph: slot('ralph', 30_000, 'autopilot'),
    },
  }, null, 2);
  const sessionDir = join(tempDir, '.omc', 'state', 'sessions', sessionId);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(tempDir, '.omc', 'state', 'skill-active-state.json'), payload);
  writeFileSync(join(sessionDir, 'skill-active-state.json'), payload);
}

describe('autopilot paused_at in the Stop hook', () => {
  it('releases a paused run through checkPersistentModes, also on a re-entry of the stop, and leaves the state untouched', async () => {
    const { readAutopilotState } = await import('../../autopilot/state.js');
    const tempDir = makeProject();
    const sessionId = 'session-paused-hook';
    try {
      await writeAutopilotRun(tempDir, sessionId, new Date().toISOString());
      const before = JSON.stringify(readAutopilotState(tempDir, sessionId));

      const stop: StopContext = { stop_reason: 'end_turn', stop_hook_active: true };
      const result = await checkPersistentModes(sessionId, tempDir, stop);

      expect(result.shouldBlock).toBe(false);
      expect(JSON.stringify(readAutopilotState(tempDir, sessionId))).toBe(before);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('a paused autopilot that leads a Ralph loop releases the Stop, so the loop does not resume the run', async () => {
    const tempDir = makeProject();
    const sessionId = 'session-paused-chain';
    try {
      await writeAutopilotRun(tempDir, sessionId, new Date().toISOString());
      writeChainLedger(tempDir, sessionId);
      // The loop started a minute before the pause, so it is the loop the pause releases (no clock race with paused_at).
      writeActiveRalph(tempDir, sessionId, new Date(Date.now() - 60_000).toISOString());

      const result = await checkPersistentModes(sessionId, tempDir);

      expect(result.shouldBlock).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('releases a paused autopilot that leads a Ralph loop on a re-entered Stop, without changing the run', async () => {
    const { readAutopilotState } = await import('../../autopilot/state.js');
    const tempDir = makeProject();
    const sessionId = 'session-paused-chain-reentry';
    try {
      await writeAutopilotRun(tempDir, sessionId, new Date().toISOString());
      writeChainLedger(tempDir, sessionId);
      writeActiveRalph(tempDir, sessionId, new Date(Date.now() - 60_000).toISOString());
      const before = JSON.stringify(readAutopilotState(tempDir, sessionId));

      const stop: StopContext = { stop_reason: 'end_turn', stop_hook_active: true };
      const result = await checkPersistentModes(sessionId, tempDir, stop);

      expect(result.shouldBlock).toBe(false);
      expect(JSON.stringify(readAutopilotState(tempDir, sessionId))).toBe(before);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps blocking a Ralph loop that leads an autopilot run which is not paused', async () => {
    const tempDir = makeProject();
    const sessionId = 'session-running-chain';
    try {
      await writeAutopilotRun(tempDir, sessionId, null);
      writeChainLedger(tempDir, sessionId);
      writeActiveRalph(tempDir, sessionId);

      const result = await checkPersistentModes(sessionId, tempDir);

      expect(result.shouldBlock).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps blocking a Ralph loop started after the autopilot paused, so a new /ralph runs under a paused autopilot', async () => {
    const tempDir = makeProject();
    const sessionId = 'session-paused-chain-new-ralph';
    try {
      // Paused 45 s ago: the autopilot slot (60 s ago) predates the pause, the loop's slot and state (30 s ago) follow it.
      await writeAutopilotRun(tempDir, sessionId, new Date(Date.now() - 45_000).toISOString());
      writeChainLedger(tempDir, sessionId);
      writeActiveRalph(tempDir, sessionId, new Date(Date.now() - 30_000).toISOString());

      const result = await checkPersistentModes(sessionId, tempDir);

      expect(result.shouldBlock).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('paused_at null still blocks through checkPersistentModes', async () => {
    const tempDir = makeProject();
    const sessionId = 'session-paused-hook-null';
    try {
      await writeAutopilotRun(tempDir, sessionId, null);

      const result = await checkPersistentModes(sessionId, tempDir);

      expect(result.shouldBlock).toBe(true);
      expect(result.mode).toBe('autopilot');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

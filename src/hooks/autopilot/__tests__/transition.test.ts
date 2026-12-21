import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  initAutopilot,
  transitionPhase,
  readAutopilotState,
  writeAutopilotState,
  transitionRalphToUltraQA,
  transitionUltraQAToValidation,
  getTransitionPrompt
} from '../state.js';
import { getExpectedSignalForPhase } from '../enforcement.js';

describe('Phase Transitions', () => {
  let testDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'transition-test-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = testDir;
    process.env.USERPROFILE = testDir;
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  describe('transitionRalphToUltraQA', () => {
    it('should fail if not in execution phase', () => {
      initAutopilot(testDir, 'test', 'session-1');
      // Still in expansion phase
      const result = transitionRalphToUltraQA(testDir, 'session-1');
      expect(result.success).toBe(false);
      expect(result.error).toContain('Not in execution phase');
    });

    it('should transition from execution to qa', () => {
      initAutopilot(testDir, 'test', 'session-1');
      transitionPhase(testDir, 'execution', 'session-1');

      const result = transitionRalphToUltraQA(testDir, 'session-1');
      expect(result.success).toBe(true);

      const state = readAutopilotState(testDir, 'session-1');
      expect(state?.phase).toBe('qa');
    });

    it('should not persist ralph completion when the run is paused', () => {
      initAutopilot(testDir, 'test', 'session-1');
      transitionPhase(testDir, 'execution', 'session-1');
      const paused = readAutopilotState(testDir, 'session-1')!;
      writeAutopilotState(testDir, { ...paused, active: false }, 'session-1');

      const result = transitionRalphToUltraQA(testDir, 'session-1');
      expect(result.success).toBe(false);
      expect(readAutopilotState(testDir, 'session-1')?.execution.ralph_completed_at).toBeUndefined();
    });
  });

  describe('transitionUltraQAToValidation', () => {
    it('should fail if not in qa phase', () => {
      initAutopilot(testDir, 'test');
      const result = transitionUltraQAToValidation(testDir);
      expect(result.success).toBe(false);
    });

    it('should transition from qa to validation', () => {
      initAutopilot(testDir, 'test');
      transitionPhase(testDir, 'qa');

      const result = transitionUltraQAToValidation(testDir);
      expect(result.success).toBe(true);

      const state = readAutopilotState(testDir);
      expect(state?.phase).toBe('validation');
    });

    it('should not persist qa completion when the run is paused', () => {
      initAutopilot(testDir, 'test');
      transitionPhase(testDir, 'qa');
      const paused = readAutopilotState(testDir)!;
      writeAutopilotState(testDir, { ...paused, active: false });

      const result = transitionUltraQAToValidation(testDir);
      expect(result.success).toBe(false);
      expect(readAutopilotState(testDir)?.qa.qa_completed_at).toBeUndefined();
    });
  });

  describe('minimal state', () => {
    it('should transition a state that has no phase_durations', () => {
      initAutopilot(testDir, 'test');
      const state = readAutopilotState(testDir)!;
      writeAutopilotState(testDir, { ...state, phase_durations: undefined } as unknown as typeof state);
      expect(readAutopilotState(testDir)).not.toHaveProperty('phase_durations');

      const next = transitionPhase(testDir, 'planning');
      expect(next?.phase).toBe('planning');
    });
  });

  describe('getTransitionPrompt', () => {
    it('should return prompt for execution to qa', () => {
      const prompt = getTransitionPrompt('execution', 'qa');
      expect(prompt).toContain('Execution → QA');
      expect(prompt).toContain('Ralph');
    });

    it('should return prompt for qa to validation', () => {
      const prompt = getTransitionPrompt('qa', 'validation');
      expect(prompt).toContain('QA → Validation');
    });

    it('should instruct the validation completion signal', () => {
      const prompt = getTransitionPrompt('qa', 'validation');
      expect(prompt).toContain('Signal: VALIDATION_COMPLETE');
      expect(prompt).not.toContain('AUTOPILOT_COMPLETE');
    });

    it('should instruct the signal the validation phase waits for', () => {
      expect(getTransitionPrompt('qa', 'validation')).toContain(`Signal: ${getExpectedSignalForPhase('validation')}`);
    });
  });
});

import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { inferPhase, toPhaseableTaskMetadata, type PhaseableTask } from '../phase-controller.js';

const SWITCH = 'OMC_TEAM_PHASE_STRICT_FAILURES';

function task(status: string, metadata?: PhaseableTask['metadata']): PhaseableTask {
  return { status, metadata };
}

let savedSwitch: string | undefined;

beforeEach(() => {
  savedSwitch = process.env[SWITCH];
  delete process.env[SWITCH];
});

afterEach(() => {
  if (savedSwitch === undefined) delete process.env[SWITCH];
  else process.env[SWITCH] = savedSwitch;
});

describe('inferPhase with OMC_TEAM_PHASE_STRICT_FAILURES unset', () => {
  it('empty task list → initializing', () => {
    expect(inferPhase([])).toBe('initializing');
  });

  it('all pending → planning', () => {
    expect(inferPhase([task('pending'), task('pending')])).toBe('planning');
  });

  it('any in_progress → executing', () => {
    expect(inferPhase([task('in_progress'), task('pending')])).toBe('executing');
  });

  it('mixed completed + pending (no in_progress) → executing', () => {
    expect(inferPhase([task('completed'), task('pending')])).toBe('executing');
  });

  it('all permanentlyFailed with default metadata → fixing (unchanged default)', () => {
    expect(inferPhase([
      task('completed', { permanentlyFailed: true }),
      task('completed', { permanentlyFailed: true }),
    ])).toBe('fixing');
  });

  it('all genuinely completed → completed', () => {
    expect(inferPhase([task('completed'), task('completed')])).toBe('completed');
  });

  it('failed with retries remaining → fixing', () => {
    expect(inferPhase([
      task('completed'),
      task('failed', { retryCount: 0, maxRetries: 3 }),
    ])).toBe('fixing');
  });

  it('all failed with retries exhausted → failed', () => {
    expect(inferPhase([
      task('failed', { retryCount: 3, maxRetries: 3 }),
    ])).toBe('failed');
  });

  it('single in_progress → executing', () => {
    expect(inferPhase([task('in_progress')])).toBe('executing');
  });

  it('one completed + one failed with retries exhausted → executing (unchanged default)', () => {
    expect(inferPhase([
      task('completed'),
      task('failed', { retryCount: 3, maxRetries: 3 }),
    ])).toBe('executing');
  });

  it('one completed + one permanentlyFailed without retry metadata → fixing (unchanged default)', () => {
    expect(inferPhase([
      task('completed'),
      task('completed', { permanentlyFailed: true }),
    ])).toBe('fixing');
  });

  it('one completed + one permanentlyFailed with retries exhausted → executing (unchanged default)', () => {
    expect(inferPhase([
      task('completed'),
      task('completed', { permanentlyFailed: true, retryCount: 3, maxRetries: 3 }),
    ])).toBe('executing');
  });

  it('only the value 1 enables the strict rules', () => {
    process.env[SWITCH] = '0';
    expect(inferPhase([
      task('completed'),
      task('failed', { retryCount: 3, maxRetries: 3 }),
    ])).toBe('executing');
  });
});

describe('inferPhase with OMC_TEAM_PHASE_STRICT_FAILURES=1', () => {
  beforeEach(() => {
    process.env[SWITCH] = '1';
  });

  it('all permanentlyFailed with default metadata → failed', () => {
    expect(inferPhase([
      task('completed', { permanentlyFailed: true }),
      task('completed', { permanentlyFailed: true }),
    ])).toBe('failed');
  });

  it('permanentlyFailed task without retry metadata → failed, not fixing', () => {
    expect(inferPhase([
      task('completed'),
      task('completed', { permanentlyFailed: true }),
    ])).toBe('failed');
  });

  it('permanentlyFailed task with a pending task still queued → executing', () => {
    expect(inferPhase([
      task('completed', { permanentlyFailed: true }),
      task('pending'),
    ])).toBe('executing');
  });

  it('failed with retries remaining → fixing', () => {
    expect(inferPhase([
      task('completed'),
      task('failed', { retryCount: 0, maxRetries: 3 }),
    ])).toBe('fixing');
  });

  it('one completed + one failed with retries exhausted → failed (not stuck executing)', () => {
    expect(inferPhase([
      task('completed'),
      task('failed', { retryCount: 3, maxRetries: 3 }),
    ])).toBe('failed');
  });

  it('one completed + one permanentlyFailed with retries exhausted → failed (not stuck executing)', () => {
    expect(inferPhase([
      task('completed'),
      task('completed', { permanentlyFailed: true, retryCount: 3, maxRetries: 3 }),
    ])).toBe('failed');
  });
});

describe('toPhaseableTaskMetadata', () => {
  it('undefined metadata → maxRetries 0 and no other fields', () => {
    expect(toPhaseableTaskMetadata(undefined)).toEqual({ maxRetries: 0 });
  });

  it('copies well-typed fields unchanged', () => {
    expect(toPhaseableTaskMetadata({ permanentlyFailed: true, retryCount: 1, maxRetries: 5 }))
      .toEqual({ permanentlyFailed: true, retryCount: 1, maxRetries: 5 });
  });

  it('drops fields of the wrong type and defaults maxRetries to 0', () => {
    expect(toPhaseableTaskMetadata({
      permanentlyFailed: 'yes',
      retryCount: '2',
      maxRetries: Number.NaN,
    })).toEqual({ maxRetries: 0 });
  });

  it('a failed task built from empty metadata has no retries left', () => {
    expect(inferPhase([task('failed', toPhaseableTaskMetadata(undefined))])).toBe('failed');
  });
});

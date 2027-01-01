import { describe, expect, it } from 'vitest';
import { buildBoulderContinuation } from '../index.js';

describe('buildBoulderContinuation', () => {
  it('asks for learnings through notepad_write_working instead of <remember> tags', () => {
    const text = buildBoulderContinuation(2, 5);

    expect(text).toContain('notepad_write_working');
    expect(text).not.toContain('<remember>');
    expect(text).not.toContain('notepads');
    expect(text).not.toContain('{PLAN_NAME}');
  });

  it('appends the progress status line', () => {
    expect(buildBoulderContinuation(2, 5)).toContain('[Status: 3/5 completed, 2 remaining]');
  });
});

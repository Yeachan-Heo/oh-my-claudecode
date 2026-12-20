import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildClaudeGoalInstruction, createUltragoalPlan, startNextUltragoal } from '../artifacts.js';

describe('buildClaudeGoalInstruction with replan hints', () => {
  it('appends the advisory block after the handoff and leaves startNextUltragoal unchanged', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'omc-ultragoal-hints-'));
    const originalHome = process.env.HOME;
    process.env.HOME = cwd;
    try {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [{ title: 'First', objective: 'Complete first milestone.' }],
      });
      const started = await startNextUltragoal(cwd, { now: new Date('2026-12-01T10:00:00Z') });
      const block = '[REPLAN HINTS] Advisory only.\n- prefer (medium): Prefer validated outcome evidence. [decision:abc123]';

      const plain = buildClaudeGoalInstruction(started.goal!, started.plan);
      const withHints = buildClaudeGoalInstruction(started.goal!, started.plan, block);

      expect(withHints).toBe(`${plain}\n\n${block}`);
      expect(plain).not.toContain('[REPLAN HINTS]');
      expect(started.goal?.id).toBe('G001-first');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

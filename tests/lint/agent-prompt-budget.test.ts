import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Byte budget for every bundled agent prompt. Each limit is the file size when the budget was set, so an agent
// prompt can shrink but not grow. Lower a limit in the same change that shrinks its file.
const ROOT = join(__dirname, '..', '..');
const AGENTS_DIR = join(ROOT, 'agents');

const BUDGET_BYTES: Readonly<Record<string, number>> = {
  'analyst.md': 8052,
  'architect.md': 12378,
  'code-reviewer.md': 18532,
  'code-simplifier.md': 6665,
  'critic.md': 24284,
  'debugger.md': 13630,
  'designer.md': 11389,
  'document-specialist.md': 9506,
  'executor.md': 12297,
  'explore.md': 10027,
  'git-master.md': 8637,
  'planner.md': 11245,
  'qa-tester.md': 8169,
  'scientist.md': 9252,
  'security-reviewer.md': 11913,
  'test-engineer.md': 8400,
  'tracer.md': 13611,
  'verifier.md': 9136,
  'writer.md': 6186,
};

describe('agent prompt byte budget', () => {
  const files = readdirSync(AGENTS_DIR).filter((name) => name.endsWith('.md')).sort();

  it('budgets exactly the 19 agent prompt files, so a new agent cannot skip the budget', () => {
    expect(files).toEqual(Object.keys(BUDGET_BYTES).sort());
    expect(files).toHaveLength(19);
  });

  for (const [name, limit] of Object.entries(BUDGET_BYTES)) {
    it(`${name} stays within ${limit} bytes`, () => {
      const size = statSync(join(AGENTS_DIR, name)).size;
      expect(size).toBeLessThanOrEqual(limit);
    });
  }
});

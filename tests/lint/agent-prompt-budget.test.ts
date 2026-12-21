import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Byte budget for every bundled agent prompt. Each limit is the file size at the last change that shrank it, so an agent
// prompt can shrink but not grow. Lower a limit in the same change that shrinks its file. A limit that rises is an exception
// and says why in a comment next to its entry.
const ROOT = join(__dirname, '..', '..');
const AGENTS_DIR = join(ROOT, 'agents');

const BUDGET_BYTES: Readonly<Record<string, number>> = {
  'analyst.md': 7730,
  'architect.md': 12093,
  // Held at 17793, the size of this file before the review rounds change. The dev limit of 17665 needs a cut of default prompt
  // text that is outside this change; the limit does not rise beyond the pre-change size.
  'code-reviewer.md': 17793,
  'code-simplifier.md': 6665,
  'critic.md': 23361,
  'debugger.md': 13060,
  'designer.md': 11036,
  'document-specialist.md': 9157,
  'executor.md': 11898,
  'explore.md': 9724,
  'git-master.md': 8320,
  'planner.md': 10856,
  'qa-tester.md': 7741,
  'scientist.md': 8902,
  'security-reviewer.md': 11500,
  'test-engineer.md': 8071,
  'tracer.md': 13130,
  'verifier.md': 9024,
  'writer.md': 5844,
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

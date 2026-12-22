import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildClaudeGoalInstruction, createUltragoalPlan, startNextUltragoal } from '../artifacts.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

describe('ultragoal plan paths shown from a git subdirectory', () => {
  let repo: string;
  let subdir: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'omc-ultragoal-subdir-'));
    subdir = join(repo, 'src', 'feature');
    await mkdir(subdir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
    clearWorktreeCache();
  });

  afterEach(async () => {
    clearWorktreeCache();
    await rm(repo, { recursive: true, force: true });
  });

  it('names the plan file relative to cwd, unchanged at the git root', async () => {
    await createUltragoalPlan(repo, { brief: '- Build the CLI\n- Add tests', now: new Date('2026-05-04T10:00:00Z') });
    const started = await startNextUltragoal(repo);
    const goal = started.goal!;

    expect(buildClaudeGoalInstruction(goal, started.plan, repo)).toContain('Plan: .omc/ultragoal/goals.json');
    expect(buildClaudeGoalInstruction(goal, started.plan, subdir)).toContain('Plan: ../../.omc/ultragoal/goals.json');
    expect(buildClaudeGoalInstruction(goal, started.plan, subdir)).toContain('Ledger: ../../.omc/ultragoal/ledger.jsonl');
  });
});

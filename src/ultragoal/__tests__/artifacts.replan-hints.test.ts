import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { ultragoalCommand } from '../../cli/commands/ultragoal.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { buildClaudeGoalInstruction, createUltragoalPlan, startNextUltragoal, ultragoalDecisionsPath } from '../artifacts.js';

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
      const withHints = buildClaudeGoalInstruction(started.goal!, started.plan, undefined, block);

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

describe('omc ultragoal next with replan hints', () => {
  it('appends the plan hint to the handoff, and hands off without the block when the hint store is damaged', async () => {
    const cwd = await mkdtemp(join(homedir(), 'omc-ultragoal-next-hints-'));
    const original = process.cwd();
    const out: string[] = [];
    const stderr: string[] = [];
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe', windowsHide: true });
    vi.stubEnv('OMC_REPLAN_HINTS', '1');
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      out.push(args.map(String).join(' '));
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    process.chdir(cwd);
    try {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--plan-id', 'alpha']);
      const decisions = ultragoalDecisionsPath(cwd, 'alpha');
      await mkdir(dirname(decisions), { recursive: true });
      await writeFile(decisions, `${JSON.stringify({
        decision_kind: 'human_reward',
        goal_id: 'G001-first',
        decision: 'rated',
        reward: 5,
        reason_summary: 'Planned slice shipped with evidence.',
        preview_id: 'plan1',
        ts: new Date().toISOString(),
      })}\n`);

      await ultragoalCommand(['next', '--plan-id', 'alpha']);
      expect(out.join('\n')).toContain('[REPLAN HINTS]');
      expect(out.join('\n')).toContain('Planned slice shipped with evidence.');

      out.length = 0;
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'Second::second', '--plan-id', 'beta']);
      await mkdir(join(getOmcRoot(cwd), 'state'), { recursive: true });
      await writeFile(join(getOmcRoot(cwd), 'state', 'replan-hints.json'), '{"hints": [');
      await ultragoalCommand(['next', '--plan-id', 'beta']);
      expect(out.join('\n')).not.toContain('[REPLAN HINTS]');
      expect(out.join('\n').trim()).not.toBe('');
      expect(stderr.join('')).toContain('replan hints skipped');
    } finally {
      process.chdir(original);
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

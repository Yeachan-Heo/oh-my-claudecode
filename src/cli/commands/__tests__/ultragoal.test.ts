import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { currentHorizon } from '../../../../scripts/lib/quota-horizon.mjs';
import { ultragoalCommand } from '../ultragoal.js';

async function withTempCwd<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'omc-ultragoal-cli-'));
  const original = process.cwd();
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  process.chdir(cwd);
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  try {
    return await run(cwd);
  } finally {
    process.chdir(original);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    await rm(cwd, { recursive: true, force: true });
  }
}

const DONE_LINE = 'ultragoal: DONE (all stories resolved)';

async function writeCleanQualityGate(cwd: string): Promise<void> {
  await writeFile(join(cwd, 'quality.json'), JSON.stringify({
    aiSlopCleaner: { status: 'passed', evidence: 'cleaner ran' },
    verification: { status: 'passed', commands: ['npm test'], evidence: 'tests passed' },
    codeReview: { recommendation: 'APPROVE', architectStatus: 'CLEAR', evidence: 'review clean' },
  }));
}

function captureConsole() {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  });
  const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  });
  return {
    out,
    err,
    restore: () => {
      log.mockRestore();
      error.mockRestore();
    },
  };
}

describe('omc ultragoal CLI', () => {
  let captured: ReturnType<typeof captureConsole>;

  beforeEach(() => {
    captured = captureConsole();
    process.exitCode = 0;
  });

  afterEach(() => {
    captured.restore();
    process.exitCode = 0;
  });

  it('prints help when invoked with no subcommand', async () => {
    await ultragoalCommand([]);
    const joined = captured.out.join('\n');
    expect(joined).toMatch(/omc ultragoal/);
    expect(joined).toMatch(/Artifacts[^\n]*[\s\S]*\.omc\/ultragoal\/brief\.md/);
    expect(joined).toMatch(/Claude \/goal integration/);
    expect(joined).toMatch(/Plugin-only installs.*oh-my-claudecode\.js/);
    expect(joined).toContain('code-reviewer and architect agents');
    expect(joined).not.toContain('$code-review');
    expect(joined).not.toMatch(/\bomx\b/);
  });

  it('create-goals from positional brief writes .omc/ultragoal artifacts', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '- First story\n- Second story']);
      expect(process.exitCode).toBe(0);

      const goals = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { goals: Array<{ id: string }>; claudeGoalMode: string };
      expect(goals.claudeGoalMode).toBe('aggregate');
      expect(goals.goals.map((g) => g.id)).toEqual(['G001-first-story', 'G002-second-story']);

      const brief = await readFile(join(cwd, '.omc/ultragoal/brief.md'), 'utf-8');
      expect(brief).toMatch(/First story/);
      expect(brief).toMatch(/Second story/);

      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect(ledger).toMatch(/"event":"plan_created"/);
    });
  });

  it('complete-goals emits Claude /goal handoff text for the active story', async () => {
    await withTempCwd(async () => {
      await ultragoalCommand([
        'create-goals',
        '--brief', 'brief',
        '--goal', 'First::Complete first milestone.',
        '--goal', 'Second::Complete second milestone.',
        '--claude-goal-mode', 'aggregate',
      ]);
      captured.out.length = 0;

      await ultragoalCommand(['complete-goals']);
      const joined = captured.out.join('\n');
      expect(joined).toMatch(/Ultragoal aggregate-goal handoff/);
      expect(joined).toMatch(/invoke \/goal/);
      expect(joined).toMatch(/--claude-goal-json/);
      expect(joined).toMatch(/does not satisfy the PreToolUse \/goal guard/);
      expect(joined).toMatch(/Complete first milestone/);
      expect(joined).not.toMatch(/\bomx\b/);
      expect(joined).not.toMatch(/get_goal|create_goal|update_goal/);
    });
  });

  it('complete-goals positional id starts exactly the named pending goal', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second', '--goal', 'Third::third']);
      captured.out.length = 0;
      await ultragoalCommand(['complete-goals', 'G003-third', '--json']);
      const result = JSON.parse(captured.out.join('')) as { goal: { id: string } };
      expect(result.goal.id).toBe('G003-third');
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { activeGoalId?: string; goals: Array<{ id: string; status: string; attempt: number }> };
      expect(plan.activeGoalId).toBe('G003-third');
      expect(plan.goals.find((goal) => goal.id === 'G001-first')?.status).toBe('pending');
      expect(plan.goals.find((goal) => goal.id === 'G003-third')?.attempt).toBe(1);
    });
  });

  it('rejects an unknown positional id without mutating artifacts', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second']);
      const before = await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8');
      await ultragoalCommand(['complete-goals', 'G999-missing']);
      expect(process.exitCode).toBe(1);
      expect(captured.err.join('\n')).toMatch(/Unknown ultragoal id: G999-missing/);
      expect(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')).toBe(before);
    });
  });

  it('checkpoint accepts a Claude /goal snapshot via inline JSON', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand([
        'create-goals',
        '--brief', 'brief',
        '--goal', 'First::Complete first milestone.',
        '--goal', 'Second::Complete second milestone.',
      ]);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { claudeObjective: string };

      await ultragoalCommand(['complete-goals']);
      captured.out.length = 0;

      const snapshot = JSON.stringify({ goal: { objective: plan.claudeObjective, status: 'active' } });
      await ultragoalCommand([
        'checkpoint',
        '--goal-id', 'G001-first',
        '--status', 'complete',
        '--evidence', 'unit tests passed',
        '--claude-goal-json', snapshot,
      ]);
      expect(process.exitCode).toBe(0);

      const updated = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { goals: Array<{ id: string; status: string }> };
      expect(updated.goals.find((g) => g.id === 'G001-first')?.status).toBe('complete');
      expect(updated.goals.find((g) => g.id === 'G002-second')?.status).toBe('pending');
    });
  });

  it('checkpoint accepts a Claude /goal snapshot file path', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand([
        'create-goals',
        '--brief', 'brief',
        '--goal', 'First::Complete first milestone.',
      ]);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { claudeObjective: string };
      await ultragoalCommand(['complete-goals']);

      const snapshotPath = join(cwd, 'goal-snapshot.json');
      await writeFile(snapshotPath, JSON.stringify({ goal: { objective: plan.claudeObjective, status: 'complete' } }));
      const qualityGate = {
        aiSlopCleaner: { status: 'passed', evidence: 'cleaner ran' },
        verification: { status: 'passed', commands: ['npm test'], evidence: 'tests passed' },
        codeReview: { recommendation: 'APPROVE', architectStatus: 'CLEAR', evidence: 'review clean' },
      };
      const qualityPath = join(cwd, 'quality.json');
      await writeFile(qualityPath, JSON.stringify(qualityGate));

      captured.out.length = 0;
      await ultragoalCommand([
        'checkpoint',
        '--goal-id', 'G001-first',
        '--status', 'complete',
        '--evidence', 'final gates passed',
        '--claude-goal-json', 'goal-snapshot.json',
        '--quality-gate-json', 'quality.json',
      ]);
      expect(process.exitCode).toBe(0);

      const updated = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { goals: Array<{ status: string }> };
      expect(updated.goals[0]?.status).toBe('complete');
    });
  });

  it('prints the DONE line in status only after the final story checkpoint', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand([
        'create-goals',
        '--brief', 'brief',
        '--goal', 'First::Complete first milestone.',
        '--goal', 'Second::Complete second milestone.',
      ]);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { claudeObjective: string };
      const snapshot = JSON.stringify({ goal: { objective: plan.claudeObjective, status: 'active' } });
      await writeCleanQualityGate(cwd);

      await ultragoalCommand(['complete-goals']);
      captured.out.length = 0;
      await ultragoalCommand(['checkpoint', '--goal-id', 'G001-first', '--status', 'complete', '--evidence', 'first done', '--claude-goal-json', snapshot]);
      expect(captured.out.join('\n')).not.toContain(DONE_LINE);

      await ultragoalCommand(['complete-goals']);
      captured.out.length = 0;
      await ultragoalCommand(['checkpoint', '--goal-id', 'G002-second', '--status', 'complete', '--evidence', 'final done', '--claude-goal-json', snapshot, '--quality-gate-json', 'quality.json']);
      expect(process.exitCode).toBe(0);
      expect(captured.out).toContain(DONE_LINE);

      captured.out.length = 0;
      await ultragoalCommand(['status']);
      expect(captured.out).toContain(DONE_LINE);
    });
  });

  it('prints the DONE line when a review-blocked story is followed by a completed repair story', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::Complete first milestone.']);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { claudeObjective: string };
      const snapshot = JSON.stringify({ goal: { objective: plan.claudeObjective, status: 'active' } });
      await writeCleanQualityGate(cwd);

      await ultragoalCommand(['complete-goals']);
      await ultragoalCommand([
        'record-review-blockers',
        '--goal-id', 'G001-first',
        '--title', 'Resolve final code-review blockers',
        '--objective', 'Fix the review findings and rerun the final gates.',
        '--evidence', 'review found a blocking issue',
        '--claude-goal-json', snapshot,
      ]);
      expect(process.exitCode).toBe(0);

      await ultragoalCommand(['complete-goals']);
      captured.out.length = 0;
      await ultragoalCommand(['checkpoint', '--goal-id', 'G002-resolve-final-code-review-blockers', '--status', 'complete', '--evidence', 'repair done', '--claude-goal-json', snapshot, '--quality-gate-json', 'quality.json']);
      expect(process.exitCode).toBe(0);
      expect(captured.out).toContain(DONE_LINE);
    });
  });

  it('reports unknown subcommands as a CLI error', async () => {
    await withTempCwd(async () => {
      await ultragoalCommand(['frobnicate']);
      expect(process.exitCode).toBe(1);
      expect(captured.err.join('\n')).toMatch(/\[ultragoal\] Unknown ultragoal command: frobnicate/);
    });
  });
});

describe('omc ultragoal start-next --basis (OMC_QUOTA_HORIZON=1)', () => {
  const KEYS = ['OMC_QUOTA_HORIZON', 'CLAUDE_SESSION_ID'] as const;
  let saved: Record<string, string | undefined>;
  let captured: ReturnType<typeof captureConsole>;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    process.env.OMC_QUOTA_HORIZON = '1';
    process.env.CLAUDE_SESSION_ID = 's1';
    captured = captureConsole();
    process.exitCode = 0;
  });

  afterEach(() => {
    captured.restore();
    process.exitCode = 0;
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  async function writeHudCache(cwd: string): Promise<void> {
    const dir = join(cwd, '.omc', 'state', 'sessions', 's1');
    await mkdir(dir, { recursive: true });
    const resetsAt = Math.floor((Date.now() + 42 * 60_000) / 1000);
    await writeFile(join(dir, 'hud-stdin-cache.json'), JSON.stringify({
      session_id: 's1',
      rate_limits: { five_hour: { used_percentage: 78, resets_at: resetsAt }, seven_day: { used_percentage: 30 } },
    }));
  }

  it('refuses a stale basis with stale_basis, exits 1 and writes the current packet to horizon-recovery.json', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second']);
      await writeHudCache(cwd);
      await ultragoalCommand(['start-next', 'G002-second', '--basis', 'zly']);
      expect(process.exitCode).toBe(1);
      expect(captured.err.join('\n')).toMatch(/stale_basis/);
      const recovery = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/horizon-recovery.json'), 'utf-8')) as { givenBasis: string; packet: string };
      expect(recovery.givenBasis).toBe('zly');
      expect(recovery.packet).toMatch(/\[QUOTA HORIZON\]/);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { goals: Array<{ id: string; status: string }> };
      expect(plan.goals.find((goal) => goal.id === 'G002-second')?.status).toBe('pending');
    });
  });

  it('starts the named goal when the basis is the current one', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second']);
      await writeHudCache(cwd);
      const basis = currentHorizon({ omcRoot: join(cwd, '.omc') })?.basis;
      expect(basis).toMatch(/^[0-9a-f]{12}$/);
      await ultragoalCommand(['start-next', 'G002-second', '--basis', basis as string]);
      expect(process.exitCode).toBe(0);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { goals: Array<{ id: string; status: string }> };
      expect(plan.goals.find((goal) => goal.id === 'G002-second')?.status).toBe('in_progress');
    });
  });

  it('ignores --basis without the switch, as before', async () => {
    delete process.env.OMC_QUOTA_HORIZON;
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second']);
      await writeHudCache(cwd);
      await ultragoalCommand(['start-next', 'G002-second', '--basis', 'zly']);
      expect(process.exitCode).toBe(0);
      expect(existsSync(join(cwd, '.omc/ultragoal/horizon-recovery.json'))).toBe(false);
    });
  });
});

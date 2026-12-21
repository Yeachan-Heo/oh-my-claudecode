import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { currentHorizon } from '../../../../scripts/lib/quota-horizon.mjs';
import { ultragoalCommand } from '../ultragoal.js';
import { readModeState, writeModeState } from '../../../lib/mode-state-io.js';
import { recordSessionPlanId } from '../../../ultragoal/artifacts.js';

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

const SESSION_ENV_KEYS = ['OMC_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID'] as const;

// Runs with only the given session variables set: the Bash tool of a Claude Code session sets CLAUDE_CODE_SESSION_ID, not OMC_SESSION_ID.
async function withSessionEnv<T>(env: Partial<Record<(typeof SESSION_ENV_KEYS)[number], string>>, run: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(SESSION_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of SESSION_ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  try {
    return await run();
  } finally {
    for (const key of SESSION_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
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

  it('create-goals with --plan-id records the plan as plan_id in the active ultragoal state of the session', async () => {
    await withTempCwd(async (cwd) => {
      const sessionId = 'ultragoal-plan-record';
      writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing' }, cwd, sessionId);
      const previous = process.env.OMC_SESSION_ID;
      process.env.OMC_SESSION_ID = sessionId;
      try {
        await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--plan-id', 'alpha']);
        expect(process.exitCode).toBe(0);
        expect(readModeState('ultragoal', cwd, sessionId)).toMatchObject({ active: true, plan_id: 'alpha' });
      } finally {
        if (previous === undefined) delete process.env.OMC_SESSION_ID;
        else process.env.OMC_SESSION_ID = previous;
      }
    });
  });

  it('create-goals --plan-id records plan_id under the Bash host session id when OMC_SESSION_ID is unset', async () => {
    await withTempCwd(async (cwd) => {
      const sessionId = 'ultragoal-host-record';
      writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing' }, cwd, sessionId);
      await withSessionEnv({ CLAUDE_CODE_SESSION_ID: sessionId }, () =>
        ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--plan-id', 'alpha']));
      expect(process.exitCode).toBe(0);
      expect(readModeState('ultragoal', cwd, sessionId)).toMatchObject({ active: true, plan_id: 'alpha' });
    });
  });

  it('does not record plan_id under a host session id that fails session validation', async () => {
    await withTempCwd(async (cwd) => {
      const sessionId = 'ultragoal-host-invalid';
      writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing' }, cwd, sessionId);
      await withSessionEnv({ CLAUDE_CODE_SESSION_ID: '../evil' }, () =>
        ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--plan-id', 'alpha']));
      expect(process.exitCode).toBe(0);
      expect(await readFile(join(cwd, '.omc/ultragoal/plans/alpha/goals.json'), 'utf-8')).toMatch(/"planId": "alpha"/);
      expect(readModeState('ultragoal', cwd, sessionId)?.plan_id).toBeUndefined();
    });
  });

  it('skips an invalid host session variable and records under the valid one', async () => {
    await withTempCwd(async (cwd) => {
      const sessionId = 'ultragoal-host-mixed';
      writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing' }, cwd, sessionId);
      await withSessionEnv({ CLAUDE_SESSION_ID: '../evil', CLAUDE_CODE_SESSION_ID: sessionId }, () =>
        ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--plan-id', 'alpha']));
      expect(process.exitCode).toBe(0);
      expect(readModeState('ultragoal', cwd, sessionId)).toMatchObject({ plan_id: 'alpha' });
    });
  });

  it('records plan_id under the host session when OMC_SESSION_ID names a session with no ultragoal state', async () => {
    await withTempCwd(async (cwd) => {
      const hostSession = 'ultragoal-host-fallback';
      writeModeState('ultragoal', { active: true, session_id: hostSession, current_phase: 'executing' }, cwd, hostSession);
      await withSessionEnv({ OMC_SESSION_ID: 'ultragoal-cli-no-state', CLAUDE_CODE_SESSION_ID: hostSession }, () =>
        ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--plan-id', 'alpha']));
      expect(process.exitCode).toBe(0);
      expect(readModeState('ultragoal', cwd, hostSession)).toMatchObject({ plan_id: 'alpha' });
    });
  });

  it('recordSessionPlanId records no plan whose directory does not exist', async () => {
    await withTempCwd(async (cwd) => {
      const sessionId = 'ultragoal-missing-plan';
      writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing', plan_id: 'alpha' }, cwd, sessionId);
      await withSessionEnv({ OMC_SESSION_ID: sessionId }, async () => {
        recordSessionPlanId(cwd, 'gamma');
      });
      expect(readModeState('ultragoal', cwd, sessionId)?.plan_id).toBeUndefined();
    });
  });

  it('a refused steer with --plan-id of another plan leaves the session plan_id unchanged', async () => {
    await withTempCwd(async (cwd) => {
      const sessionId = 'ultragoal-refused-steer';
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'Alpha::alpha', '--plan-id', 'alpha']);
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'Beta::beta', '--plan-id', 'beta']);
      writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing', plan_id: 'alpha' }, cwd, sessionId);
      captured.err.length = 0;
      await withSessionEnv({ OMC_SESSION_ID: sessionId }, () =>
        ultragoalCommand(['steer', '--kind', 'add_subgoal', '--title', 'Extra', '--plan-id', 'beta', '--evidence', 'the blocker needs a separate story', '--rationale', 'keeps the blocked story honest']));
      expect(process.exitCode).toBe(1);
      expect(captured.err.join('\n')).toMatch(/steer rejected/);
      expect(readModeState('ultragoal', cwd, sessionId)?.plan_id).toBe('alpha');
    });
  });

  it('leaves the state untouched when no session id is visible to the command', async () => {
    await withTempCwd(async (cwd) => {
      const sessionId = 'ultragoal-no-session';
      writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing' }, cwd, sessionId);
      await withSessionEnv({}, () =>
        ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--plan-id', 'alpha']));
      expect(readModeState('ultragoal', cwd, sessionId)?.plan_id).toBeUndefined();
    });
  });

  it('status --plan-id reads the other plan and keeps the plan_id of the session', async () => {
    await withTempCwd(async (cwd) => {
      const sessionId = 'ultragoal-status-read';
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'Alpha::alpha', '--plan-id', 'alpha']);
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'Beta::beta', '--plan-id', 'beta']);
      writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing', plan_id: 'alpha' }, cwd, sessionId);
      await withSessionEnv({ OMC_SESSION_ID: sessionId }, () => ultragoalCommand(['status', '--plan-id', 'beta']));
      expect(readModeState('ultragoal', cwd, sessionId)?.plan_id).toBe('alpha');
    });
  });

  it('a legacy create-goals clears the plan_id the session recorded earlier', async () => {
    await withTempCwd(async (cwd) => {
      const sessionId = 'ultragoal-legacy-clear';
      writeModeState('ultragoal', { active: true, session_id: sessionId, current_phase: 'executing', plan_id: 'alpha' }, cwd, sessionId);
      await withSessionEnv({ OMC_SESSION_ID: sessionId }, () =>
        ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first']));
      expect(process.exitCode).toBe(0);
      expect(readModeState('ultragoal', cwd, sessionId)?.plan_id).toBeUndefined();
    });
  });

  it('steer add_subgoal is accepted, and a steer missing its objective exits 1 with the reason', async () => {
    await withTempCwd(async () => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first']);
      await ultragoalCommand(['complete-goals']);
      captured.out.length = 0;
      const steering = ['--evidence', 'the blocker needs a separate story', '--rationale', 'keeps the blocked story honest'];
      await ultragoalCommand(['steer', '--kind', 'add_subgoal', '--title', 'Extra', '--objective', 'Do the extra work.', ...steering]);
      expect(process.exitCode).toBe(0);
      expect(captured.out.join('\n')).toMatch(/ultragoal steer accepted: add_subgoal/);
      await ultragoalCommand(['steer', '--kind', 'add_subgoal', '--title', 'Extra', ...steering]);
      expect(process.exitCode).toBe(1);
      expect(captured.err.join('\n')).toMatch(/steer rejected: .*add_subgoal requires --objective/);
    });
  });

  it('steer split_subgoal takes each --child as a title and an objective, and refuses a child without a title', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second']);
      await ultragoalCommand(['complete-goals']);
      captured.out.length = 0;
      const steering = ['--goal-id', 'G002-second', '--evidence', 'the second goal is too big', '--rationale', 'split it into two stories'];
      await ultragoalCommand(['steer', '--kind', 'split_subgoal', ...steering, '--child', 'Alpha::Do alpha.', '--child', 'Beta::Do beta.']);
      expect(process.exitCode).toBe(0);
      expect(captured.out.join('\n')).toMatch(/ultragoal steer accepted: split_subgoal/);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { goals: Array<{ title?: string }> };
      expect(plan.goals.map((goal) => goal.title)).toEqual(expect.arrayContaining(['Alpha', 'Beta']));
      await ultragoalCommand(['steer', '--kind', 'split_subgoal', ...steering, '--child', 'Lonely']);
      expect(process.exitCode).toBe(1);
      expect(captured.err.join('\n')).toMatch(/Replacement goals require a title and an objective/);
    });
  });

  it('classify-blocker human_blocked prints the BLOCKED line, and an unknown classification exits 1', async () => {
    await withTempCwd(async () => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first']);
      await ultragoalCommand(['complete-goals']);
      captured.out.length = 0;
      await ultragoalCommand(['classify-blocker', '--classification', 'human_blocked', '--evidence', 'the staging deploy key is needed and only the user holds it']);
      expect(process.exitCode).toBe(0);
      expect(captured.out.join('\n')).toContain('BLOCKED: the staging deploy key is needed and only the user holds it');
      await ultragoalCommand(['classify-blocker', '--classification', 'maybe', '--evidence', 'the staging deploy key is needed and only the user holds it']);
      expect(process.exitCode).toBe(1);
    });
  });

  it('record-user-blocker appends the ledger row and leaves the active goal in progress', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second']);
      await ultragoalCommand(['complete-goals', '--json']);
      captured.out.length = 0;

      await ultragoalCommand(['record-user-blocker', '--goal-id', 'G001-first', '--evidence', 'the staging deploy key is needed and only the user holds it', '--json']);
      expect(process.exitCode).toBe(0);
      const result = JSON.parse(captured.out.join('')) as { blockedGoal: { id: string; status: string } };
      expect(result.blockedGoal).toMatchObject({ id: 'G001-first', status: 'in_progress' });
      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect(ledger).toMatch(/"event":"goal_user_blocked"/);
    });
  });

  it('record-user-blocker refuses evidence shorter than 20 characters', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first']);
      const before = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      await ultragoalCommand(['record-user-blocker', '--goal-id', 'G001-first', '--evidence', 'x']);
      expect(process.exitCode).toBe(1);
      expect(captured.err.join('\n')).toMatch(/at least 20 characters/);
      expect(await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8')).toBe(before);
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
  // The host sets CLAUDE_CODE_SESSION_ID in Bash commands, and only that variable: the CLI must find the session with it.
  const KEYS = ['OMC_QUOTA_HORIZON', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID'] as const;
  let saved: Record<string, string | undefined>;
  let captured: ReturnType<typeof captureConsole>;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    process.env.OMC_QUOTA_HORIZON = '1';
    delete process.env.CLAUDE_SESSION_ID;
    delete process.env.CLAUDECODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = 's1';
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

  it.each([['--basis=zly'], ['--basis=']])('refuses a stale basis given as %s and does not start the goal', async (flag) => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second']);
      await writeHudCache(cwd);
      await ultragoalCommand(['start-next', 'G002-second', flag]);
      expect(process.exitCode).toBe(1);
      expect(captured.err.join('\n')).toMatch(/stale_basis/);
      expect(existsSync(join(cwd, '.omc/ultragoal/horizon-recovery.json'))).toBe(true);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { goals: Array<{ id: string; status: string }> };
      expect(plan.goals.find((goal) => goal.id === 'G002-second')?.status).toBe('pending');
    });
  });

  it('starts the named goal when the current basis is given as --basis=<value>', async () => {
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second']);
      await writeHudCache(cwd);
      const basis = currentHorizon({ omcRoot: join(cwd, '.omc') })?.basis;
      expect(basis).toMatch(/^[0-9a-f]{12}$/);
      await ultragoalCommand(['start-next', 'G002-second', `--basis=${basis}`]);
      expect(process.exitCode).toBe(0);
      expect(captured.err.join('\n')).not.toMatch(/stale_basis/);
      expect(existsSync(join(cwd, '.omc/ultragoal/horizon-recovery.json'))).toBe(false);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { goals: Array<{ id: string; status: string }> };
      expect(plan.goals.find((goal) => goal.id === 'G002-second')?.status).toBe('in_progress');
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

  it.each([['--basis=zly'], ['--basis=']])('ignores %s without the switch and starts the goal', async (flag) => {
    delete process.env.OMC_QUOTA_HORIZON;
    await withTempCwd(async (cwd) => {
      await ultragoalCommand(['create-goals', '--brief', 'brief', '--goal', 'First::first', '--goal', 'Second::second']);
      await writeHudCache(cwd);
      await ultragoalCommand(['start-next', 'G002-second', flag]);
      expect(process.exitCode).toBe(0);
      expect(captured.err.join('\n')).not.toMatch(/stale_basis/);
      expect(existsSync(join(cwd, '.omc/ultragoal/horizon-recovery.json'))).toBe(false);
      const plan = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { goals: Array<{ id: string; status: string }> };
      expect(plan.goals.find((goal) => goal.id === 'G002-second')?.status).toBe('in_progress');
    });
  });
});

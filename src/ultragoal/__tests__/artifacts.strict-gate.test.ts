import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentTreeBinding } from '../../lib/tree-binding.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { flushPendingWrites, processSubagentStart, processSubagentStop } from '../../hooks/subagent-tracker/index.js';
import {
  buildClaudeGoalInstruction,
  checkpointUltragoal,
  createUltragoalPlan,
  readUltragoalPlan,
  recordFinalReviewBlockers,
  startNextUltragoal,
} from '../artifacts.js';
import { appendReviewRecord } from '../review-records.js';

const SESSION = 'sess-strict-gate';
const ARCHITECT = 'oh-my-claudecode:architect';
const REVIEWER = 'oh-my-claudecode:code-reviewer';
const ARCHITECT_CLEAR = '## Summary\nThe boundaries hold.\n\narchitectStatus: CLEAR';
const REVIEW_APPROVE = '## Code Review Summary\nNo blocking findings in the change.\n\n### Recommendation\nAPPROVE';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

async function withEnv<T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withRepo<T>(options: { git: boolean }, run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'omc-ultragoal-strict-'));
  try {
    return await withEnv({ HOME: cwd, USERPROFILE: cwd, OMC_STATE_DIR: undefined, OMC_ULTRAGOAL_STRICT_GATE: undefined }, async () => {
      clearWorktreeCache();
      if (options.git) {
        git(cwd, 'init', '-q');
        git(cwd, 'config', 'user.email', 'owner@example.com');
        git(cwd, 'config', 'user.name', 'Owner');
        await writeFile(join(cwd, 'a.ts'), 'export const a = 1;\n');
        git(cwd, 'add', 'a.ts');
        git(cwd, 'commit', '-q', '-m', 'init');
      }
      return run(cwd);
    });
  } finally {
    clearWorktreeCache();
    await rm(cwd, { recursive: true, force: true });
  }
}

function cleanQualityGate(): object {
  return {
    aiSlopCleaner: { status: 'passed', evidence: 'ai-slop-cleaner ran on changed files' },
    verification: { status: 'passed', commands: ['npm test'], evidence: 'tests passed after cleaner' },
    codeReview: { recommendation: 'APPROVE', architectStatus: 'CLEAR', evidence: 'code-reviewer approved with CLEAR architecture' },
  };
}

/** Two stories; the first is checkpointed under an active /goal, so the second is the final run. */
async function startFinalGoal(cwd: string) {
  await createUltragoalPlan(cwd, {
    brief: 'brief',
    goals: [
      { title: 'First', objective: 'Complete first milestone.' },
      { title: 'Second', objective: 'Complete second milestone.' },
    ],
  });
  const first = await startNextUltragoal(cwd);
  await checkpointUltragoal(cwd, {
    goalId: first.goal!.id,
    status: 'complete',
    evidence: 'first audit passed',
    claudeGoal: { goal: { objective: first.plan.claudeObjective!, status: 'active' } },
  });
  const second = await startNextUltragoal(cwd);
  return { goalId: second.goal!.id, objective: second.plan.claudeObjective!, plan: second.plan, goal: second.goal! };
}

function finalCheckpoint(cwd: string, final: { goalId: string; objective: string }, extra: { strict?: boolean } = {}) {
  return checkpointUltragoal(cwd, {
    goalId: final.goalId,
    status: 'complete',
    evidence: 'final audit passed',
    claudeGoal: { goal: { objective: final.objective, status: 'complete' } },
    qualityGate: cleanQualityGate(),
    ...extra,
  });
}

/** Runs the reviewers through the SubagentStart and SubagentStop hooks, so their records come from the hook path. */
function reviewThroughHooks(cwd: string): void {
  const base = { session_id: SESSION, transcript_path: '', cwd, permission_mode: 'default' };
  for (const [agentId, agentType, text] of [
    ['ag-architect', ARCHITECT, ARCHITECT_CLEAR],
    ['ag-reviewer', REVIEWER, REVIEW_APPROVE],
  ] as const) {
    processSubagentStart({ ...base, hook_event_name: 'SubagentStart', agent_id: agentId, agent_type: agentType, prompt: 'review' });
    processSubagentStop({ ...base, hook_event_name: 'SubagentStop', agent_id: agentId, agent_type: agentType, last_assistant_message: text });
  }
  flushPendingWrites();
}

async function ledgerEvents(cwd: string): Promise<Array<Record<string, any>>> {
  const text = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function commitTracked(cwd: string, message: string): void {
  git(cwd, 'commit', '-q', '-am', message);
}

/** The critic records its verdict as `VERDICT:`; the SubagentStop record carries APPROVE from that line. */
const CRITIC = 'oh-my-claudecode:critic';
const CRITIC_APPROVE = '## Critique\nThe plan holds on every criterion.\n\n**VERDICT: APPROVE**';

function reviewCriticThroughHooks(cwd: string): void {
  const base = { session_id: SESSION, transcript_path: '', cwd, permission_mode: 'default' };
  processSubagentStart({ ...base, hook_event_name: 'SubagentStart', agent_id: 'ag-critic', agent_type: CRITIC, prompt: 'review' });
  processSubagentStop({ ...base, hook_event_name: 'SubagentStop', agent_id: 'ag-critic', agent_type: CRITIC, last_assistant_message: CRITIC_APPROVE });
  flushPendingWrites();
}

describe('ultragoal strict reviewer list and boundary review', () => {
  const THREE_GOALS = {
    brief: 'brief',
    goals: [
      { title: 'First', objective: 'Complete first milestone.' },
      { title: 'Second', objective: 'Complete second milestone.' },
      { title: 'Third', objective: 'Complete third milestone.' },
    ],
  };

  it('OMC_ULTRAGOAL_STRICT_REVIEWERS with critic refuses the strict gate without a critic record', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      reviewThroughHooks(cwd);
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1', OMC_ULTRAGOAL_STRICT_REVIEWERS: 'code-reviewer,architect,critic' }, async () => {
        await expect(finalCheckpoint(cwd, final)).rejects.toThrow(/critic \(APPROVE\)/);
      });
    });
  });

  it('OMC_ULTRAGOAL_STRICT_REVIEWERS with critic accepts the strict gate once a critic record binds to the tree', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      reviewThroughHooks(cwd);
      reviewCriticThroughHooks(cwd);
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1', OMC_ULTRAGOAL_STRICT_REVIEWERS: 'code-reviewer,architect,critic' }, () => finalCheckpoint(cwd, final));
      expect((await readUltragoalPlan(cwd)).goals.at(-1)?.status).toBe('complete');
    });
  });

  it('refuses an unknown role in OMC_ULTRAGOAL_STRICT_REVIEWERS and names the variable', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1', OMC_ULTRAGOAL_STRICT_REVIEWERS: 'code-reviewer,tester' }, async () => {
        await expect(finalCheckpoint(cwd, final)).rejects.toThrow(/OMC_ULTRAGOAL_STRICT_REVIEWERS names tester/);
      });
    });
  });

  it('boundary review refuses a middle checkpoint without a reviewer record and names the role', async () => {
    await withRepo({ git: true }, async (cwd) => {
      await createUltragoalPlan(cwd, THREE_GOALS);
      const first = await startNextUltragoal(cwd);
      const checkpoint = () => checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'complete',
        evidence: 'first audit passed',
        claudeGoal: { goal: { objective: first.plan.claudeObjective!, status: 'active' } },
      });
      await withEnv({ OMC_ULTRAGOAL_BOUNDARY_REVIEW: '1' }, async () => {
        await expect(checkpoint()).rejects.toThrow(/code-reviewer/);
      });
    });
  });

  it('boundary review accepts the middle checkpoint once the reviewers bind to the tree', async () => {
    await withRepo({ git: true }, async (cwd) => {
      await createUltragoalPlan(cwd, THREE_GOALS);
      const first = await startNextUltragoal(cwd);
      reviewThroughHooks(cwd);
      await withEnv({ OMC_ULTRAGOAL_BOUNDARY_REVIEW: '1' }, () => checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'complete',
        evidence: 'first audit passed',
        claudeGoal: { goal: { objective: first.plan.claudeObjective!, status: 'active' } },
      }));
      expect((await readUltragoalPlan(cwd)).goals[0]?.status).toBe('complete');
    });
  });

  it('a middle checkpoint passes without the switch, as before', async () => {
    await withRepo({ git: true }, async (cwd) => {
      await createUltragoalPlan(cwd, THREE_GOALS);
      const first = await startNextUltragoal(cwd);
      await withEnv({ OMC_ULTRAGOAL_BOUNDARY_REVIEW: undefined }, () => checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'complete',
        evidence: 'first audit passed',
        claudeGoal: { goal: { objective: first.plan.claudeObjective!, status: 'active' } },
      }));
      expect((await readUltragoalPlan(cwd)).goals[0]?.status).toBe('complete');
    });
  });
});

describe('ultragoal final gate bound to the commit and the tree', () => {
  it('records the bound head on a non-strict final checkpoint', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      await finalCheckpoint(cwd, final);

      const completed = (await ledgerEvents(cwd)).filter((event) => event.event === 'goal_completed').pop();
      expect(completed?.boundTo.head).toBe(git(cwd, 'rev-parse', 'HEAD'));
    });
  });

  it('refuses a strict final checkpoint without review records and names the missing role', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1' }, async () => {
        await expect(finalCheckpoint(cwd, final)).rejects.toThrow(/architect/);
        await expect(finalCheckpoint(cwd, final)).rejects.toThrow(/record-review-blockers/);
      });
    });
  });

  it('accepts the strict gate when both reviews bind to the current commit and tree', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      reviewThroughHooks(cwd);
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1' }, () => finalCheckpoint(cwd, final));

      const completed = (await ledgerEvents(cwd)).filter((event) => event.event === 'goal_completed').pop();
      expect(completed?.event).toBe('goal_completed');
      expect(completed?.boundTo.head).toBe(git(cwd, 'rev-parse', 'HEAD'));
    });
  });

  it('accepts the strict gate when the plan, hooks, and checkpoint run from a git subdirectory', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const subdir = join(cwd, 'docs');
      await mkdir(subdir, { recursive: true });
      const final = await startFinalGoal(subdir);
      reviewThroughHooks(subdir);
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1' }, () => finalCheckpoint(subdir, final));

      const completed = (await ledgerEvents(cwd)).filter((event) => event.event === 'goal_completed').pop();
      expect(completed?.event).toBe('goal_completed');
      await expect(readFile(join(subdir, '.omc/ultragoal/ledger.jsonl'))).rejects.toThrow();
    });
  });

  it('refuses the strict gate when the reviews were bound to an earlier commit', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      reviewThroughHooks(cwd);
      await writeFile(join(cwd, 'a.ts'), 'export const a = 2;\n');
      commitTracked(cwd, 'next');
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1' }, async () => {
        await expect(finalCheckpoint(cwd, final)).rejects.toThrow(/code-reviewer/);
      });
    });
  });

  it('refuses the strict gate when the tree was edited after the reviews', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      await writeFile(join(cwd, 'a.ts'), 'export const a = 2;\n');
      reviewThroughHooks(cwd);
      await writeFile(join(cwd, 'a.ts'), 'export const a = 3;\n');
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1' }, async () => {
        await expect(finalCheckpoint(cwd, final)).rejects.toThrow(/code-reviewer/);
      });
    });
  });

  it('refuses a hand-written record whose agent is not in the tracking state', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      const head = git(cwd, 'rev-parse', 'HEAD');
      const { dirtyHash } = currentTreeBinding(cwd, 1200);
      for (const [agentType, verdict] of [[ARCHITECT, 'CLEAR'], [REVIEWER, 'APPROVE']] as const) {
        appendReviewRecord(cwd, {
          ts: new Date().toISOString(),
          session_id: SESSION,
          agent_id: 'ghost-agent',
          agent_type: agentType,
          head,
          dirtyHash,
          startDirtyHash: dirtyHash,
          verdict,
          source: 'last_assistant_message',
          valid: true,
          invalidReason: null,
        });
      }
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1' }, async () => {
        await expect(finalCheckpoint(cwd, final)).rejects.toThrow(/architect/);
      });
    });
  });

  it('refuses the strict gate outside git, where no tree binding exists', async () => {
    await withRepo({ git: false }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1' }, async () => {
        await expect(finalCheckpoint(cwd, final)).rejects.toThrow(/commit first/);
      });
    });
  });

  it('accepts the strict gate through the checkpoint option as well as the environment', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      reviewThroughHooks(cwd);
      await finalCheckpoint(cwd, final, { strict: true });
      expect((await readUltragoalPlan(cwd)).goals.every((goal) => goal.status === 'complete')).toBe(true);
    });
  });

  it('binds the final review blocker events to the head', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      await recordFinalReviewBlockers(cwd, {
        goalId: final.goalId,
        title: 'Resolve final code-review blockers',
        objective: 'Fix final code-review blockers and rerun final gates.',
        evidence: 'code-review REQUEST CHANGES',
        claudeGoal: { goal: { objective: final.objective, status: 'active' } },
      });

      const events = await ledgerEvents(cwd);
      const head = git(cwd, 'rev-parse', 'HEAD');
      for (const name of ['final_review_failed', 'goal_review_blocked']) {
        expect(events.find((event) => event.event === name)?.boundTo.head).toBe(head);
      }
    });
  });

  it('tells the main agent to commit, then review, then checkpoint under the strict gate', async () => {
    await withRepo({ git: true }, async (cwd) => {
      const final = await startFinalGoal(cwd);
      await withEnv({ OMC_ULTRAGOAL_STRICT_GATE: '1' }, async () => {
        const instruction = buildClaudeGoalInstruction(final.goal, final.plan);
        expect(instruction).toContain('commit the work first');
        expect(instruction).toContain('voids its records');
        expect(instruction).toContain('verdict section of its role');
      });
    });
  });

  it('refuses an allowActiveFinalClaudeGoal final checkpoint without review records under the strict gate', async () => {
    await withRepo({ git: true }, async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'b',
        claudeGoalMode: 'per_story',
        goals: [{ title: 'Only', objective: 'Do work' }],
      });
      const started = await startNextUltragoal(cwd);
      await expect(checkpointUltragoal(cwd, {
        goalId: started.goal!.id,
        status: 'complete',
        evidence: 'final audit passed',
        claudeGoal: { goal: { objective: 'Do work', status: 'complete' } },
        qualityGate: cleanQualityGate(),
        allowActiveFinalClaudeGoal: true,
        strict: true,
      })).rejects.toThrow(/Strict final gate: no valid review record/);
    });
  });
});

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import { decideBudgetPlanOf, readBudgetPlanOf, writeBudgetPlanOf } from '../../features/usage-ledger/index.js';
import { budgetOmcRoot } from '../../lib/worktree-paths.js';

const GUARDED_MODES = ['ralph', 'autopilot', 'team', 'ultragoal'];
const USD_PATTERN = /^\d+(\.\d+)?$/;

function parseGoalShare(value: string, previous: Record<string, number>): Record<string, number> {
  const separator = value.lastIndexOf('=');
  const id = separator > 0 ? value.slice(0, separator).trim() : '';
  const share = separator > 0 ? Number(value.slice(separator + 1)) : Number.NaN;
  if (!id || !Number.isFinite(share)) throw new Error(`--goal expects <goalId>=<share>, got "${value}"`);
  return { ...previous, [id]: share };
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function fail(error: unknown): void {
  console.error(`omc budget: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}

interface ActiveRun {
  mode: string;
  session_id: string | null;
}

/** The guarded mode whose state is active now, with its session id (null for legacy, unscoped state). */
/** The active graph run: a state file under state/graph-runs with active set and a live pid (see setGraphRunState in graph.ts). */
function activeGraphRunOf(stateRoot: string): ActiveRun | null {
  const dir = join(stateRoot, 'state', 'graph-runs');
  if (!existsSync(dir)) return null;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const state = JSON.parse(readFileSync(join(dir, file), 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
      if (state.active !== true || !Number.isInteger(state.pid) || !pidAlive(state.pid as number)) continue;
      return { mode: 'graph', session_id: null };
    } catch {
      // an unreadable state file is not an active run
    }
  }
  return null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function activeRunOf(stateRoot: string): ActiveRun | null {
  const graph = activeGraphRunOf(stateRoot);
  if (graph !== null) return graph;
  const candidates: Array<{ mode: string; session: string | null; path: string }> = [];
  for (const mode of GUARDED_MODES) candidates.push({ mode, session: null, path: join(stateRoot, 'state', `${mode}-state.json`) });
  const sessionsDir = join(stateRoot, 'state', 'sessions');
  if (existsSync(sessionsDir)) {
    for (const session of readdirSync(sessionsDir)) {
      for (const mode of GUARDED_MODES) candidates.push({ mode, session, path: join(sessionsDir, session, `${mode}-state.json`) });
    }
  }
  for (const candidate of candidates) {
    try {
      const state = JSON.parse(readFileSync(candidate.path, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
      if (state.active !== true) continue;
      const session = typeof state.session_id === 'string' ? state.session_id : candidate.session;
      return { mode: candidate.mode, session_id: session };
    } catch {
      // an unreadable state file is not an active run
    }
  }
  return null;
}

/**
 * Sets the run cost limit in USD for the run that is active now. The amount goes to <state>/state/run-limit.json,
 * which the budget hooks read; the settings file is never written, so the amount lasts for this run only.
 * 0 removes the limit.
 */
export function setRunCostLimit(amount: string, stateRoot: string): Record<string, unknown> {
  const text = amount.trim();
  if (!USD_PATTERN.test(text)) throw new Error(`the run cost limit is a decimal amount in USD (5 or 0.50), got "${amount}"`);
  const usd = Number(text);
  const path = join(stateRoot, 'state', 'run-limit.json');
  if (usd === 0) {
    rmSync(path, { force: true });
    return { ok: true, path, usd: null };
  }
  const run = activeRunOf(stateRoot);
  if (run === null) throw new Error('no active unattended run here: start ralph, autopilot, team, ultragoal or graph first');
  const record = { usd, mode: run?.mode ?? null, session_id: run?.session_id ?? null, started_at: new Date().toISOString() };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
  const notes: string[] = [];
  const envUsd = process.env.OMC_RUN_BUDGET_USD;
  if (envUsd !== undefined && envUsd !== '' && Number(envUsd) !== usd) {
    notes.push(`OMC_RUN_BUDGET_USD=${envUsd} is set in the environment; the lower of it and ${usd} applies`);
  }
  const enforce = process.env.OMC_BUDGET_ENFORCE;
  if (enforce !== undefined && enforce !== 'hard') {
    notes.push(`OMC_BUDGET_ENFORCE=${enforce} is set; the limit is enforced only when it is hard`);
  }
  return { ok: true, path, ...record, notes };
}

/**
 * `omc budget`: a token plan split between ultragoal goals, and the run cost limit in USD.
 * The running goal may use its share of the total; `should-run` says whether it still may.
 * The hooks apply the same decision under OMC_BUDGET_ENFORCE=hard.
 */
export function budgetCommand(program: Command): void {
  const budget = program
    .command('budget')
    .description('Token budget plan split between ultragoal goals, and the run cost limit in USD (omc budget plan|status|should-run|usd)');

  budget
    .command('plan')
    .description('Write the plan: total tokens, optional rolling window, goal shares')
    .requiredOption('--total <tokens>', 'total token budget of the plan')
    .option('--window <window>', 'count usage over a rolling window: 24h or 7d')
    .option('--goal <goalId=share>', 'share of the total for a goal (repeatable)', parseGoalShare, {})
    .option('--paused', 'pause the plan: every goal is held until the plan is written again')
    .action(async (options: { total: string; window?: string; goal: Record<string, number>; paused?: boolean }) => {
      try {
        if (Object.keys(options.goal).length === 0 && options.paused !== true) {
          throw new Error('a plan needs at least one --goal <goalId>=<share>: without one it limits nothing (--paused is the only goal-less plan)');
        }
        const plan = await writeBudgetPlanOf(budgetOmcRoot(process.cwd()), {
          total: Number(options.total),
          window: options.window ?? null,
          goals: options.goal,
          paused: options.paused === true,
        });
        printJson({ ok: true, plan });
      } catch (error) {
        fail(error);
      }
    });

  budget
    .command('status')
    .description('Print the plan and the decision for the running goal')
    .option('--json', 'machine-readable output')
    .action(async (options: { json?: boolean }) => {
      try {
        const stateRoot = budgetOmcRoot(process.cwd());
        const plan = await readBudgetPlanOf(stateRoot);
        if (!plan) {
          if (options.json) printJson({ plan: null });
          else console.log('omc budget: no plan (run omc budget plan --total <tokens> --goal <goalId>=<share>)');
          return;
        }
        const decision = await decideBudgetPlanOf(stateRoot);
        if (options.json) {
          printJson({ plan, decision });
          return;
        }
        console.log(`plan: total ${plan.total} tokens${plan.window ? `, window ${plan.window}` : ''}${plan.paused ? ', paused' : ''}`);
        for (const [goal, share] of Object.entries(plan.goals)) console.log(`  ${goal}: ${share * 100}% (${Math.round(plan.total * share)} tokens)`);
        console.log(`decision: ${decision.decision} (${decision.reason})${decision.remaining === null ? '' : `, remaining ${decision.remaining}`}`);
      } catch (error) {
        fail(error);
      }
    });

  budget
    .command('should-run')
    .description('Decide whether the running goal may keep working')
    .option('--json', 'machine-readable output (decision, reason, remaining, goal)')
    .action(async (options: { json?: boolean }) => {
      try {
        const decision = await decideBudgetPlanOf(budgetOmcRoot(process.cwd()));
        if (options.json) printJson(decision);
        else console.log(`${decision.decision} (${decision.reason})`);
      } catch (error) {
        fail(error);
      }
    });

  budget
    .command('usd <amount>')
    .description('Set the run cost limit in USD for the active run (decimal, e.g. 5 or 0.50; 0 removes it)')
    .action((amount: string) => {
      try {
        printJson(setRunCostLimit(amount, budgetOmcRoot(process.cwd())));
      } catch (error) {
        fail(error);
      }
    });
}

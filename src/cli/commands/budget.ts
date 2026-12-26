import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import { decideBudgetPlanOf, readBudgetPlanOf, writeBudgetPlanOf } from '../../features/usage-ledger/index.js';
import { budgetOmcRoot } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';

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

/**
 * Writes the run cost limit into the env block of the Claude settings file: OMC_RUN_BUDGET_USD and
 * OMC_BUDGET_ENFORCE=hard, the switch that makes the limit apply. 0 removes the limit only.
 * The budget hook reads this block when the process env does not set the variable.
 */
function setRunCostLimit(amount: string): Record<string, unknown> {
  const usd = Number(amount);
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`the run cost limit is an amount in USD, 0 or more; got "${amount}"`);
  const path = join(getClaudeConfigDir(), 'settings.json');
  const settings: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${path} is not a JSON object`);
  const record = settings as Record<string, unknown>;
  const env = record.env && typeof record.env === 'object' && !Array.isArray(record.env) ? record.env as Record<string, unknown> : {};
  if (usd === 0) {
    delete env.OMC_RUN_BUDGET_USD;
  } else {
    env.OMC_RUN_BUDGET_USD = String(usd);
    env.OMC_BUDGET_ENFORCE = 'hard';
  }
  record.env = env;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return { ok: true, path, OMC_RUN_BUDGET_USD: env.OMC_RUN_BUDGET_USD ?? null, OMC_BUDGET_ENFORCE: env.OMC_BUDGET_ENFORCE ?? null };
}

/**
 * `omc budget`: a token plan split between ultragoal goals, and the run cost limit in USD.
 * The running goal may use its share of the total; `should-run` says whether it still may.
 * The hooks apply the same decision under OMC_BUDGET_ENFORCE=hard.
 */
export function budgetCommand(program: Command): void {
  const budget = program
    .command('budget')
    .description('Token budget plan split between ultragoal goals, and the run cost limit (omc budget plan|status|should-run|usd)');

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
    .description('Set the run cost limit in USD in the Claude settings env block (0 removes it)')
    .action((amount: string) => {
      try {
        printJson(setRunCostLimit(amount));
      } catch (error) {
        fail(error);
      }
    });
}

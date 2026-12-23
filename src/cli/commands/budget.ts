import type { Command } from 'commander';
import { decideBudgetPlanOf, readBudgetPlanOf, spendCeilingStatusOf, writeBudgetPlanOf, type SpendCeilingStatus } from '../../features/usage-ledger/index.js';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';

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

function printSpendCeiling(status: SpendCeilingStatus | null): void {
  if (!status) return;
  if (!('unit' in status)) {
    console.log(`spend ceiling: ${status.error} (${status.name}): the ceiling is not counted until it is fixed`);
    return;
  }
  const head = `spend ceiling: ${status.ceiling} ${status.unit} per ${status.window} (${status.mode})`;
  if (status.error) console.log(`${head}: ${status.error}`);
  else console.log(`${head}; observed ${status.observed}, reserved ${status.reserved}, headroom ${status.headroom}`);
}

function fail(error: unknown): void {
  console.error(`omc budget: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}

/**
 * The omc root of the project of `cwd`. A subdirectory resolves to the same root as the project root:
 * the git toplevel is the anchor, as in the budget hook (resolveOmcStateRoot in scripts/lib/state-root.mjs).
 */
function projectOmcRoot(cwd: string): string {
  const worktreeRoot = (process.env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd)) ?? cwd;
  return getOmcRoot(worktreeRoot);
}

/**
 * `omc budget`: a token plan split between ultragoal goals. The running goal
 * may use its share of the total; `should-run` says whether it still may.
 * The hooks apply the same decision under OMC_BUDGET_ENFORCE=hard.
 */
export function budgetCommand(program: Command): void {
  const budget = program
    .command('budget')
    .description('Token budget plan split between ultragoal goals (omc budget plan|status|should-run)');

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
        const plan = await writeBudgetPlanOf(projectOmcRoot(process.cwd()), {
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
    .description('Print the plan, the decision for the running goal and the spend ceiling')
    .option('--json', 'machine-readable output (plan, decision, spend_ceiling: null without OMC_SPEND_CEILING_*)')
    .action(async (options: { json?: boolean }) => {
      try {
        const stateRoot = projectOmcRoot(process.cwd());
        const spendCeiling = await spendCeilingStatusOf(stateRoot);
        const plan = await readBudgetPlanOf(stateRoot);
        if (!plan) {
          if (options.json) printJson({ plan: null, spend_ceiling: spendCeiling });
          else {
            console.log('omc budget: no plan (run omc budget plan --total <tokens> --goal <goalId>=<share>)');
            printSpendCeiling(spendCeiling);
          }
          return;
        }
        const decision = await decideBudgetPlanOf(stateRoot);
        if (options.json) {
          printJson({ plan, decision, spend_ceiling: spendCeiling });
          return;
        }
        console.log(`plan: total ${plan.total} tokens${plan.window ? `, window ${plan.window}` : ''}${plan.paused ? ', paused' : ''}`);
        for (const [goal, share] of Object.entries(plan.goals)) console.log(`  ${goal}: ${share * 100}% (${Math.round(plan.total * share)} tokens)`);
        console.log(`decision: ${decision.decision} (${decision.reason})${decision.remaining === null ? '' : `, remaining ${decision.remaining}`}`);
        printSpendCeiling(spendCeiling);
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
        const decision = await decideBudgetPlanOf(projectOmcRoot(process.cwd()));
        if (options.json) printJson(decision);
        else console.log(`${decision.decision} (${decision.reason})`);
      } catch (error) {
        fail(error);
      }
    });
}

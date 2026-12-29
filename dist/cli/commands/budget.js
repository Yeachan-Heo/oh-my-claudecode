import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { liveRunCandidates, unattendedRuns } from '../../../scripts/lib/unattended-mode.mjs';
import { decideBudgetPlanOf, readBudgetPlanOf, spendCeilingStatusOf, writeBudgetPlanOf } from '../../features/usage-ledger/index.js';
import { resolveHostBashSessionId, resolveSessionId } from '../../lib/session-id.js';
import { budgetOmcRoot } from '../../lib/worktree-paths.js';
const USD_PATTERN = /^\d+(\.\d+)?$/;
function parseGoalShare(value, previous) {
    const separator = value.lastIndexOf('=');
    const id = separator > 0 ? value.slice(0, separator).trim() : '';
    const share = separator > 0 ? Number(value.slice(separator + 1)) : Number.NaN;
    if (!id || !Number.isFinite(share))
        throw new Error(`--goal expects <goalId>=<share>, got "${value}"`);
    return { ...previous, [id]: share };
}
function printJson(value) {
    console.log(JSON.stringify(value, null, 2));
}
function printSpendCeiling(status) {
    if (!status)
        return;
    if (!('unit' in status)) {
        console.log(`spend ceiling: ${status.error} (${status.name}): the ceiling is not counted until it is fixed`);
        return;
    }
    const head = `spend ceiling: ${status.ceiling} ${status.unit} per ${status.window} (${status.mode})`;
    if (status.error)
        console.log(`${head}: ${status.error}`);
    else
        console.log(`${head}; observed ${status.observed}, reserved ${status.reserved}, headroom ${status.headroom}`);
}
function fail(error) {
    console.error(`omc budget: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
}
/** The session this shell belongs to: OMC_SESSION_ID, else the host's session variable in a Bash command; null when neither is set. */
function commandSessionId() {
    return resolveSessionId({ context: 'cli' }) ?? resolveHostBashSessionId() ?? null;
}
/**
 * The live run that `omc budget usd` sets the limit for. With a session id, that session's run, judged as the hooks
 * judge it. Without one, the only live run under the state root: several live runs are an error that lists them.
 */
function runToLimit(stateRoot, sessionId) {
    if (sessionId !== null) {
        const [run] = unattendedRuns(stateRoot, sessionId);
        if (run === undefined) {
            throw new Error(`no active unattended run in session ${sessionId}: start ralph, autopilot, team, ultragoal or graph first`);
        }
        return { mode: run.mode, session_id: sessionId };
    }
    const live = liveRunCandidates(stateRoot);
    if (live.length === 0)
        throw new Error('no active unattended run here: start ralph, autopilot, team, ultragoal or graph first');
    if (live.length > 1) {
        const list = live.map((run) => `  ${run.mode} (session ${run.session_id ?? 'unscoped'}, started ${run.startedAt ?? 'unknown'})`).join('\n');
        throw new Error(`${live.length} live unattended runs and no session id to choose one (set OMC_SESSION_ID to this session):\n${list}`);
    }
    return { mode: live[0].mode, session_id: live[0].session_id };
}
/**
 * Sets the run cost limit in USD for the run that is active now. The amount goes to <state>/state/run-limit.json,
 * which the budget hooks read; the settings file is never written, so the amount lasts for this run only.
 * 0 removes the limit.
 */
export function setRunCostLimit(amount, stateRoot, sessionId) {
    const text = amount.trim();
    if (!USD_PATTERN.test(text))
        throw new Error(`the run cost limit is a decimal amount in USD (5 or 0.50), got "${amount}"`);
    const usd = Number(text);
    const path = join(stateRoot, 'state', 'run-limit.json');
    if (usd === 0) {
        rmSync(path, { force: true });
        return { ok: true, path, usd: null };
    }
    const run = runToLimit(stateRoot, sessionId);
    const record = { usd, mode: run.mode, session_id: run.session_id, started_at: new Date().toISOString() };
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
    const notes = [];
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
export function budgetCommand(program) {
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
        .action(async (options) => {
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
        }
        catch (error) {
            fail(error);
        }
    });
    budget
        .command('status')
        .description('Print the plan, the decision for the running goal and the spend ceiling')
        .option('--json', 'machine-readable output (plan, decision, spend_ceiling: null without OMC_SPEND_CEILING_*)')
        .action(async (options) => {
        try {
            const stateRoot = budgetOmcRoot(process.cwd());
            const spendCeiling = await spendCeilingStatusOf(stateRoot);
            const plan = await readBudgetPlanOf(stateRoot);
            if (!plan) {
                if (options.json)
                    printJson({ plan: null, spend_ceiling: spendCeiling });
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
            for (const [goal, share] of Object.entries(plan.goals))
                console.log(`  ${goal}: ${share * 100}% (${Math.round(plan.total * share)} tokens)`);
            console.log(`decision: ${decision.decision} (${decision.reason})${decision.remaining === null ? '' : `, remaining ${decision.remaining}`}`);
            printSpendCeiling(spendCeiling);
        }
        catch (error) {
            fail(error);
        }
    });
    budget
        .command('should-run')
        .description('Decide whether the running goal may keep working')
        .option('--json', 'machine-readable output (decision, reason, remaining, goal)')
        .action(async (options) => {
        try {
            const decision = await decideBudgetPlanOf(budgetOmcRoot(process.cwd()));
            if (options.json)
                printJson(decision);
            else
                console.log(`${decision.decision} (${decision.reason})`);
        }
        catch (error) {
            fail(error);
        }
    });
    budget
        .command('usd <amount>')
        .description('Set the run cost limit in USD for the active run (decimal, e.g. 5 or 0.50; 0 removes it)')
        .action((amount) => {
        try {
            printJson(setRunCostLimit(amount, budgetOmcRoot(process.cwd()), commandSessionId()));
        }
        catch (error) {
            fail(error);
        }
    });
}

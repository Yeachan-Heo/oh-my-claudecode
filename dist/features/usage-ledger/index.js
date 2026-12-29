/**
 * TypeScript entry to the usage ledger and budget plan. The logic lives in
 * scripts/lib/usage-ledger.mjs and scripts/lib/budget-plan.mjs, shared with the
 * budget hooks (they run as plain node scripts from the plugin root). This
 * module loads those files from the package and types what the CLI reads.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
/** Path of a file shipped with the package (scripts/ is in the package files), found by walking up from this module. */
function packageFile(relative) {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 8; depth += 1) {
        const candidate = join(dir, relative);
        if (existsSync(candidate))
            return candidate;
        const parent = dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    throw new Error(`OMC file not found in the package: ${relative}`);
}
let ledgerModule;
let planModule;
let spendModule;
function usageLedger() {
    ledgerModule ??= import(pathToFileURL(packageFile(join('scripts', 'lib', 'usage-ledger.mjs'))).href);
    return ledgerModule;
}
function budgetPlan() {
    planModule ??= import(pathToFileURL(packageFile(join('scripts', 'lib', 'budget-plan.mjs'))).href);
    return planModule;
}
function spendLaunch() {
    spendModule ??= import(pathToFileURL(packageFile(join('scripts', 'lib', 'spend-launch.mjs'))).href);
    return spendModule;
}
/** Usage per ultragoal goal and in total for the state root (the .omc directory). */
export async function usageSummaryOf(stateRoot, options = {}) {
    const ledger = await usageLedger();
    const prices = ledger.pricesFor(options.pricingFile || undefined);
    return ledger.usageSummary({ stateRoot, prices, nowMs: options.nowMs ?? Date.now() });
}
/** Prices of a message at the list prices of OMC_PRICING_FILE, else the bundled Anthropic table. Throws on a malformed pricing file. */
export async function costOfLoaderOf() {
    const ledger = await usageLedger();
    const prices = ledger.pricesFor(process.env.OMC_PRICING_FILE || undefined);
    return (row) => ledger.costOf(row, prices);
}
export async function readBudgetPlanOf(stateRoot) {
    return (await budgetPlan()).readBudgetPlan(stateRoot);
}
export async function writeBudgetPlanOf(stateRoot, input) {
    return (await budgetPlan()).writeBudgetPlan(stateRoot, input);
}
export async function decideBudgetPlanOf(stateRoot, nowMs) {
    return (await budgetPlan()).decideBudgetPlan({ stateRoot, nowMs });
}
/** The spend ceiling of the environment over the state root, or null when no ceiling is set. */
export async function spendCeilingStatusOf(stateRoot, nowMs) {
    return (await spendLaunch()).spendStatusOf({ stateRoot, env: process.env, nowMs });
}
/**
 * Admits a team start against the spend ceiling (its workers reserve launch bounds in the agent pool under stateRoot). The
 * reservation belongs to the team's own state root (teamStateRoot), so the same team name elsewhere does not share it.
 */
export async function admitTeamStartOf(stateRoot, input) {
    return (await spendLaunch()).admitTeamStart({ stateRoot, env: process.env, ...input });
}
/**
 * Releases a team's reservations at its shutdown, or with a startId only the one of a start that failed. Only reservations of
 * teamStateRoot are released.
 */
export async function releaseTeamStartOf(stateRoot, input) {
    (await spendLaunch()).releaseTeamStart({ stateRoot, env: process.env, ...input });
}

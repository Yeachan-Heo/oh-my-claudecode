/**
 * TypeScript entry to the usage ledger and budget plan. The logic lives in
 * scripts/lib/usage-ledger.mjs and scripts/lib/budget-plan.mjs, shared with the
 * budget hooks (they run as plain node scripts from the plugin root). This
 * module loads those files from the package and types what the CLI reads.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface UsageTotals {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
  total: number;
  messages: number;
  costUsd: number | null;
  costPartial: boolean;
  durationMs: number;
}

export interface UsageSummary {
  goals: Record<string, UsageTotals>;
  total: UsageTotals;
  unattributed: number;
}

export interface BudgetDecision {
  decision: 'eligible' | 'throttled' | 'paused' | 'blocked';
  reason: string;
  remaining: number | null;
  goal: string | null;
}

export interface BudgetPlan {
  total: number;
  window: '24h' | '7d' | null;
  goals: Record<string, number>;
  createdAt: string;
  paused: boolean;
}

/** The token counts of one message, named as the usage ledger names them. */
export interface CostRow {
  model: string | null;
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
  cacheCreation5m: number;
}

/** USD of one message at list prices, or null when its model has no price. */
export type CostOf = (row: CostRow) => number | null;

interface UsageLedgerModule {
  usageSummary(options: { stateRoot: string; prices?: Record<string, unknown> | null; nowMs?: number; sinceMs?: number | null }): UsageSummary;
  pricesFor(pricingFile: string | undefined): Record<string, unknown>;
  costOf(row: CostRow, prices: Record<string, unknown>): number | null;
}

/** The spend ceiling of OMC_SPEND_CEILING_TOKENS or OMC_SPEND_CEILING_USD, as `omc budget status` shows it. */
export type SpendCeilingStatus = SpendCeilingBlock | { error: 'spend_ceiling_invalid'; name: string };

interface SpendCeilingBlock {
  unit: 'tokens' | 'usd';
  ceiling: number;
  window: '24h' | '7d';
  mode: 'soft' | 'hard';
  observed?: number;
  reserved?: number;
  headroom?: number;
  error?: string;
}

/** Result of the admission of a team start: warnings go to stderr. startId names the reservation of this one start. */
export interface TeamStartAdmission {
  ok: boolean;
  code?: string;
  reason?: string;
  warnings: string[];
  startId?: string;
}

interface SpendLaunchModule {
  spendStatusOf(options: { stateRoot: string; env?: NodeJS.ProcessEnv; nowMs?: number }): SpendCeilingStatus | null;
  admitTeamStart(options: { stateRoot: string; teamStateRoot: string; env?: NodeJS.ProcessEnv; agentTypes: string[]; teamName: string; nowMs?: number }): TeamStartAdmission;
  releaseTeamStart(options: { stateRoot: string; teamStateRoot: string; env?: NodeJS.ProcessEnv; teamName: string; startId?: string }): boolean;
}

interface BudgetPlanModule {
  readBudgetPlan(stateRoot: string): BudgetPlan | null;
  writeBudgetPlan(stateRoot: string, input: { total: number; window?: string | null; goals: Record<string, number>; paused?: boolean; nowMs?: number }): BudgetPlan;
  decideBudgetPlan(options: { stateRoot: string; nowMs?: number }): BudgetDecision;
}

/** Path of a file shipped with the package (scripts/ is in the package files), found by walking up from this module. */
function packageFile(relative: string): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(dir, relative);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`OMC file not found in the package: ${relative}`);
}

let ledgerModule: Promise<UsageLedgerModule> | undefined;
let planModule: Promise<BudgetPlanModule> | undefined;
let spendModule: Promise<SpendLaunchModule> | undefined;

function usageLedger(): Promise<UsageLedgerModule> {
  ledgerModule ??= import(pathToFileURL(packageFile(join('scripts', 'lib', 'usage-ledger.mjs'))).href) as Promise<UsageLedgerModule>;
  return ledgerModule;
}

function budgetPlan(): Promise<BudgetPlanModule> {
  planModule ??= import(pathToFileURL(packageFile(join('scripts', 'lib', 'budget-plan.mjs'))).href) as Promise<BudgetPlanModule>;
  return planModule;
}

function spendLaunch(): Promise<SpendLaunchModule> {
  spendModule ??= import(pathToFileURL(packageFile(join('scripts', 'lib', 'spend-launch.mjs'))).href) as Promise<SpendLaunchModule>;
  return spendModule;
}

/** Usage per ultragoal goal and in total for the state root (the .omc directory). */
export async function usageSummaryOf(stateRoot: string, options: { pricingFile?: string | undefined; nowMs?: number } = {}): Promise<UsageSummary> {
  const ledger = await usageLedger();
  const prices = ledger.pricesFor(options.pricingFile || undefined);
  return ledger.usageSummary({ stateRoot, prices, nowMs: options.nowMs ?? Date.now() });
}

/** Prices of a message at list prices: the bundled Anthropic table, with the models of OMC_PRICING_FILE added or replacing theirs. Throws on a malformed pricing file. */
export async function costOfLoaderOf(): Promise<CostOf> {
  const ledger = await usageLedger();
  const prices = ledger.pricesFor(process.env.OMC_PRICING_FILE || undefined);
  return (row) => ledger.costOf(row, prices);
}

export async function readBudgetPlanOf(stateRoot: string): Promise<BudgetPlan | null> {
  return (await budgetPlan()).readBudgetPlan(stateRoot);
}

export async function writeBudgetPlanOf(stateRoot: string, input: Parameters<BudgetPlanModule['writeBudgetPlan']>[1]): Promise<BudgetPlan> {
  return (await budgetPlan()).writeBudgetPlan(stateRoot, input);
}

export async function decideBudgetPlanOf(stateRoot: string, nowMs?: number): Promise<BudgetDecision> {
  return (await budgetPlan()).decideBudgetPlan({ stateRoot, nowMs });
}

/** The spend ceiling of the environment over the state root, or null when no ceiling is set. */
export async function spendCeilingStatusOf(stateRoot: string, nowMs?: number): Promise<SpendCeilingStatus | null> {
  return (await spendLaunch()).spendStatusOf({ stateRoot, env: process.env, nowMs });
}

/**
 * Admits a team start against the spend ceiling (its workers reserve launch bounds in the agent pool under stateRoot). The
 * reservation belongs to the team's own state root (teamStateRoot), so the same team name elsewhere does not share it.
 */
export async function admitTeamStartOf(
  stateRoot: string,
  input: { agentTypes: string[]; teamName: string; teamStateRoot: string },
): Promise<TeamStartAdmission> {
  return (await spendLaunch()).admitTeamStart({ stateRoot, env: process.env, ...input });
}

/**
 * Releases a team's reservations at its shutdown, or with a startId only the one of a start that failed. Only reservations of
 * teamStateRoot are released.
 */
export async function releaseTeamStartOf(stateRoot: string, input: { teamStateRoot: string; teamName: string; startId?: string }): Promise<void> {
  (await spendLaunch()).releaseTeamStart({ stateRoot, env: process.env, ...input });
}

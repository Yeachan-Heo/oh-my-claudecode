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

interface UsageLedgerModule {
  usageSummary(options: { stateRoot: string; prices?: Record<string, unknown> | null; nowMs?: number; sinceMs?: number | null }): UsageSummary;
  loadPricing(file: string): Record<string, unknown>;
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

function usageLedger(): Promise<UsageLedgerModule> {
  ledgerModule ??= import(pathToFileURL(packageFile(join('scripts', 'lib', 'usage-ledger.mjs'))).href) as Promise<UsageLedgerModule>;
  return ledgerModule;
}

function budgetPlan(): Promise<BudgetPlanModule> {
  planModule ??= import(pathToFileURL(packageFile(join('scripts', 'lib', 'budget-plan.mjs'))).href) as Promise<BudgetPlanModule>;
  return planModule;
}

/** Usage per ultragoal goal and in total for the state root (the .omc directory). */
export async function usageSummaryOf(stateRoot: string, options: { pricingFile?: string | undefined; nowMs?: number } = {}): Promise<UsageSummary> {
  const ledger = await usageLedger();
  const prices = options.pricingFile ? ledger.loadPricing(options.pricingFile) : null;
  return ledger.usageSummary({ stateRoot, prices, nowMs: options.nowMs ?? Date.now() });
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

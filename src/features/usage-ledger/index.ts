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

/** Result of the admission of a team start: warnings go to stderr. The reservation is keyed by the team name. */
export interface TeamStartAdmission {
  ok: boolean;
  code?: string;
  reason?: string;
  warnings: string[];
}

interface SpendLaunchModule {
  spendStatusOf(options: { stateRoot: string; env?: NodeJS.ProcessEnv; nowMs?: number }): SpendCeilingStatus | null;
  admitTeamStart(options: { stateRoot: string; env?: NodeJS.ProcessEnv; agentTypes: string[]; teamName: string; nowMs?: number }): TeamStartAdmission;
  commitTeamStart(options: { stateRoot: string; env?: NodeJS.ProcessEnv; teamName: string; nowMs?: number }): boolean;
  releaseTeamStart(options: { stateRoot: string; env?: NodeJS.ProcessEnv; teamName: string }): boolean;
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

/** The spend ceiling of the environment over the state root, or null when no ceiling is set. */
export async function spendCeilingStatusOf(stateRoot: string, nowMs?: number): Promise<SpendCeilingStatus | null> {
  return (await spendLaunch()).spendStatusOf({ stateRoot, env: process.env, nowMs });
}

/** Admits a team start against the spend ceiling (its workers reserve launch bounds in the agent pool). */
export async function admitTeamStartOf(stateRoot: string, input: { agentTypes: string[]; teamName: string }): Promise<TeamStartAdmission> {
  return (await spendLaunch()).admitTeamStart({ stateRoot, env: process.env, ...input });
}

/** Makes a team's reservation alive once its start succeeded: it counts until the team is shut down. */
export async function commitTeamStartOf(stateRoot: string, teamName: string): Promise<void> {
  (await spendLaunch()).commitTeamStart({ stateRoot, env: process.env, teamName });
}

/** Releases a team's reservation at its shutdown, or when its start failed. */
export async function releaseTeamStartOf(stateRoot: string, teamName: string): Promise<void> {
  (await spendLaunch()).releaseTeamStart({ stateRoot, env: process.env, teamName });
}

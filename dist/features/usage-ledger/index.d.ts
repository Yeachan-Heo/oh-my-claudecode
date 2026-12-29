/**
 * TypeScript entry to the usage ledger and budget plan. The logic lives in
 * scripts/lib/usage-ledger.mjs and scripts/lib/budget-plan.mjs, shared with the
 * budget hooks (they run as plain node scripts from the plugin root). This
 * module loads those files from the package and types what the CLI reads.
 */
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
/** The spend ceiling of OMC_SPEND_CEILING_TOKENS or OMC_SPEND_CEILING_USD, as `omc budget status` shows it. */
export type SpendCeilingStatus = SpendCeilingBlock | {
    error: 'spend_ceiling_invalid';
    name: string;
};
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
interface BudgetPlanModule {
    readBudgetPlan(stateRoot: string): BudgetPlan | null;
    writeBudgetPlan(stateRoot: string, input: {
        total: number;
        window?: string | null;
        goals: Record<string, number>;
        paused?: boolean;
        nowMs?: number;
    }): BudgetPlan;
    decideBudgetPlan(options: {
        stateRoot: string;
        nowMs?: number;
    }): BudgetDecision;
}
/** Usage per ultragoal goal and in total for the state root (the .omc directory). */
export declare function usageSummaryOf(stateRoot: string, options?: {
    pricingFile?: string | undefined;
    nowMs?: number;
}): Promise<UsageSummary>;
/** Prices of a message at the list prices of OMC_PRICING_FILE, else the bundled Anthropic table. Throws on a malformed pricing file. */
export declare function costOfLoaderOf(): Promise<CostOf>;
export declare function readBudgetPlanOf(stateRoot: string): Promise<BudgetPlan | null>;
export declare function writeBudgetPlanOf(stateRoot: string, input: Parameters<BudgetPlanModule['writeBudgetPlan']>[1]): Promise<BudgetPlan>;
export declare function decideBudgetPlanOf(stateRoot: string, nowMs?: number): Promise<BudgetDecision>;
/** The spend ceiling of the environment over the state root, or null when no ceiling is set. */
export declare function spendCeilingStatusOf(stateRoot: string, nowMs?: number): Promise<SpendCeilingStatus | null>;
/**
 * Admits a team start against the spend ceiling (its workers reserve launch bounds in the agent pool under stateRoot). The
 * reservation belongs to the team's own state root (teamStateRoot), so the same team name elsewhere does not share it.
 */
export declare function admitTeamStartOf(stateRoot: string, input: {
    agentTypes: string[];
    teamName: string;
    teamStateRoot: string;
}): Promise<TeamStartAdmission>;
/**
 * Releases a team's reservations at its shutdown, or with a startId only the one of a start that failed. Only reservations of
 * teamStateRoot are released.
 */
export declare function releaseTeamStartOf(stateRoot: string, input: {
    teamStateRoot: string;
    teamName: string;
    startId?: string;
}): Promise<void>;
export {};

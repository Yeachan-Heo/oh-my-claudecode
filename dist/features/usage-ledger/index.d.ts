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
export declare function readBudgetPlanOf(stateRoot: string): Promise<BudgetPlan | null>;
export declare function writeBudgetPlanOf(stateRoot: string, input: Parameters<BudgetPlanModule['writeBudgetPlan']>[1]): Promise<BudgetPlan>;
export declare function decideBudgetPlanOf(stateRoot: string, nowMs?: number): Promise<BudgetDecision>;
export {};

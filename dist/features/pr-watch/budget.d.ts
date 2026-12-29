/**
 * Rate budget of the watch. `gh pr view` spends GraphQL points and the comment reads spend REST points, so the watch
 * checks both pools once per cycle and skips the cycle while either is under the reserve.
 */
export interface RateRemaining {
    readonly core: number;
    readonly graphql: number;
}
export type BudgetEvent = 'watch_budget_low' | 'watch_budget_recovered';
export interface BudgetDecision {
    readonly skip: boolean;
    readonly event?: BudgetEvent;
}
export interface BudgetGate {
    observe(remaining: RateRemaining): BudgetDecision;
}
/** The REST core and GraphQL remaining counts from `gh api rate_limit`. */
export declare function parseRateLimit(json: string): RateRemaining;
/**
 * Skips while either pool is under the reserve. Each edge (into low, back out of it) is reported once,
 * so a long low period writes one line, not one per cycle.
 */
export declare function createBudgetGate(reserve: number): BudgetGate;

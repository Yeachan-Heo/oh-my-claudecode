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
export function parseRateLimit(json: string): RateRemaining {
  const parsed = JSON.parse(json) as { resources?: { core?: { remaining?: unknown }; graphql?: { remaining?: unknown } } };
  const core = parsed.resources?.core?.remaining;
  const graphql = parsed.resources?.graphql?.remaining;
  if (typeof core !== 'number' || typeof graphql !== 'number') {
    throw new Error('gh api rate_limit has no core or graphql remaining count');
  }
  return { core, graphql };
}

/**
 * Skips while either pool is under the reserve. Each edge (into low, back out of it) is reported once,
 * so a long low period writes one line, not one per cycle.
 */
export function createBudgetGate(reserve: number): BudgetGate {
  let low = false;
  return {
    observe(remaining: RateRemaining): BudgetDecision {
      const isLow = remaining.core < reserve || remaining.graphql < reserve;
      if (isLow && !low) {
        low = true;
        return { skip: true, event: 'watch_budget_low' };
      }
      if (isLow) return { skip: true };
      if (low) {
        low = false;
        return { skip: false, event: 'watch_budget_recovered' };
      }
      return { skip: false };
    },
  };
}

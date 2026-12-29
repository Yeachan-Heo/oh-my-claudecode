/**
 * Rate budget of the watch. `gh pr view` spends GraphQL points and the comment reads spend REST points, so the watch
 * checks both pools once per cycle and skips the cycle while either is under the reserve.
 */
/** The REST core and GraphQL remaining counts from `gh api rate_limit`. */
export function parseRateLimit(json) {
    const parsed = JSON.parse(json);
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
export function createBudgetGate(reserve) {
    let low = false;
    return {
        observe(remaining) {
            const isLow = remaining.core < reserve || remaining.graphql < reserve;
            if (isLow && !low) {
                low = true;
                return { skip: true, event: 'watch_budget_low' };
            }
            if (isLow)
                return { skip: true };
            if (low) {
                low = false;
                return { skip: false, event: 'watch_budget_recovered' };
            }
            return { skip: false };
        },
    };
}

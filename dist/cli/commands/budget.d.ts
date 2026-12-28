import type { Command } from 'commander';
/**
 * Sets the run cost limit in USD for the run that is active now. The amount goes to <state>/state/run-limit.json,
 * which the budget hooks read; the settings file is never written, so the amount lasts for this run only.
 * 0 removes the limit.
 */
export declare function setRunCostLimit(amount: string, stateRoot: string, sessionId: string | null): Record<string, unknown>;
/**
 * `omc budget`: a token plan split between ultragoal goals, and the run cost limit in USD.
 * The running goal may use its share of the total; `should-run` says whether it still may.
 * The hooks apply the same decision under OMC_BUDGET_ENFORCE=hard.
 */
export declare function budgetCommand(program: Command): void;

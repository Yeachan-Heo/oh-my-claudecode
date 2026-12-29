/**
 * omc team CLI subcommand
 *
 * Full team lifecycle for `omc team`:
 *   omc team [N:agent-type] "task"          Start team (spawns tmux worker panes)
 *   omc team status <team-name>             Monitor team status
 *   omc team shutdown <team-name> [--force] Shutdown team
 *   omc team api <operation> --input '...'  Worker CLI API
 */
import { type TeamTaskDelegationPlan } from '../../team/types.js';
export type DecompositionStrategy = 'numbered' | 'bulleted' | 'conjunction' | 'atomic';
export interface DecompositionPlan {
    strategy: DecompositionStrategy;
    subtasks: Array<{
        subject: string;
        description: string;
    }>;
}
/**
 * Resolve the effective worker count fanout limit for decomposed tasks.
 * Caps worker count to the number of discovered subtasks when decomposition produces fewer items.
 */
export declare function resolveTeamFanoutLimit(requestedWorkerCount: number, _explicitAgentType: string | undefined, explicitWorkerCount: number | undefined, plan: DecompositionPlan, noDecompose?: boolean): number;
/**
 * Decompose a task string into a structured plan.
 *
 * Detects:
 * - Numbered list: "1. fix auth\n2. fix login"
 * - Bulleted list: "- fix auth\n- fix login"
 * - Conjunction: "fix auth and fix login and fix logout"
 * - Atomic: single task, no decomposition
 */
export declare function splitTaskString(task: string): DecompositionPlan;
export declare function resolveAvailableTeamName(baseName: string, cwd: string): string;
export interface ParsedWorkerSpec {
    agentType: string;
    role?: string;
}
export interface ParsedTeamArgs {
    workerCount: number;
    agentTypes: string[];
    workerSpecs: ParsedWorkerSpec[];
    role?: string;
    task: string;
    teamName: string;
    json: boolean;
    newWindow: boolean;
    autoMerge: boolean;
    explicitWorkerSpec: boolean;
    noDecompose: boolean;
    /** Print the startup preview without starting workers or writing team state. */
    dryRun: boolean;
}
export declare function assertTeamSpawnAllowed(cwd: string, env?: NodeJS.ProcessEnv): Promise<void>;
/**
 * The worker ceiling for `omc team`: `team.ops.maxAgents` when it is an integer from 1 to MAX_WORKER_COUNT. Any other value
 * keeps MAX_WORKER_COUNT and returns a warning for stderr, so a bad setting never blocks a start.
 */
export declare function resolveTeamWorkerLimit(maxAgents: unknown): {
    limit: number;
    warning?: string;
};
/** @internal Exported for testing */
export declare function parseTeamArgs(tokens: string[], defaultAgentType?: string, maxWorkers?: number): ParsedTeamArgs;
export interface TeamLaunchTask {
    subject: string;
    description: string;
    owner?: string;
    role?: string;
    delegation?: TeamTaskDelegationPlan;
}
export declare function buildTeamLaunchTasks(parsed: ParsedTeamArgs, decomposition: DecompositionPlan, effectiveWorkerCount: number): TeamLaunchTask[];
/**
 * Main team subcommand handler.
 * Routes:
 *   omc team [N:agent-type] "task"          -> Start team
 *   omc team status <team-name>             -> Monitor
 *   omc team shutdown <team-name> [--force] -> Shutdown
 *   omc team api <operation> [--input] ...  -> Worker CLI API
 */
export declare function teamCommand(args: string[]): Promise<void>;
